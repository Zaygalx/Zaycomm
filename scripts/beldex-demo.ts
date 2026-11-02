/**
 * scripts/beldex-demo.ts
 *
 * One full pass of the Zaycomm / Beldex transaction pipeline with every stage
 * running for real on this host:
 *
 *   1. load a transaction that the laptop wallet actually signed (evidence/tx1.json)
 *   2. seal it into a ZTBX envelope
 *   3. carry the envelope through the real chunked transfer protocol over a
 *      185 byte link, with a dropped chunk and a duplicated chunk injected
 *   4. open and verify it on the receiving side
 *   5. re-derive the spend approval from what the receiver decoded, not from
 *      what the sender claims
 *   6. attempt submission to the local beldexd and record its answer
 *
 * The radio is loopback: no BLE hardware is involved, and the script says so in
 * its output. Everything else (envelope, chunking, ACK, dedupe, approval,
 * guarded submission) is the production code path.
 *
 *   npx tsx scripts/beldex-demo.ts [--daemon http://127.0.0.1:28081/json_rpc]
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

import { sealPackage, openPackage, type SignedPackage } from '../src/beldex/package';
import { recordApproval } from '../src/beldex/approval';
import { submitPackage } from '../src/beldex/submit';
import { MemoryLedger } from '../src/beldex/ledger';
import { DaemonRpc } from '../src/beldex/clients';
import { JsonRpcClient } from '../src/beldex/rpc';
import { ReliableTransfer } from '../mobile/src/bleTransfer';
import type { MobileLinkCharacteristics, MobilePeer, MobileTransport } from '../mobile/src/transport';

const EVIDENCE = '/root/beldex-proposal/evidence';
const ATT_MTU = 185;
const LINE = '─'.repeat(72);

const log: string[] = [];
function say(text = ''): void {
  log.push(text);
  console.log(text);
}
function step(n: number, title: string): void {
  say();
  say(LINE);
  say(`${n}. ${title}`);
  say(LINE);
}
function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}
function bdx(atomic: bigint): string {
  const whole = atomic / 1_000_000_000n;
  const frac = (atomic % 1_000_000_000n).toString().padStart(9, '0');
  return `${whole}.${frac} BDX`;
}

/** Two endpoints of one simulated 185 byte BLE link, sharing a lossy channel. */
class LoopbackLink implements MobileTransport {
  readonly name = `loopback-att-mtu-${ATT_MTU}`;
  peer!: LoopbackLink;
  framesSent = 0;
  bytesSent = 0;
  dropped = 0;
  duplicated = 0;
  private handler: ((peerId: string, frame: Uint8Array) => void) | null = null;
  private peerHandler: ((peer: MobilePeer, connected: boolean) => void) | null = null;

  constructor(private readonly chaos = false) {}

  async start(): Promise<void> {}
  async stop(): Promise<void> {}
  async discover(): Promise<MobilePeer[]> {
    return [{ id: 'remote', address: 'loopback:remote' }];
  }
  async connect(): Promise<void> {
    this.peerHandler?.({ id: 'remote', address: 'loopback:remote' }, true);
  }
  async disconnect(): Promise<void> {}

  async send(peerId: string, frame: Uint8Array): Promise<void> {
    if (frame.length + 3 > ATT_MTU) {
      throw new Error(`frame of ${frame.length} bytes does not fit an ATT MTU of ${ATT_MTU}`);
    }
    this.framesSent++;
    this.bytesSent += frame.length;
    // Loss and duplication happen between radios, so they are applied here,
    // after the frame has left but before the peer has it.
    if (this.chaos && this.framesSent === 3) {
      this.dropped++;
      return;
    }
    const copy = Uint8Array.from(frame);
    this.peer.deliver(copy);
    if (this.chaos && this.framesSent === 2) {
      this.duplicated++;
      this.peer.deliver(Uint8Array.from(copy));
    }
  }

  deliver(frame: Uint8Array): void {
    this.handler?.('remote', frame);
  }
  onReceive(callback: (peerId: string, frame: Uint8Array) => void): void {
    this.handler = callback;
  }
  onPeerChanged(callback: (peer: MobilePeer, connected: boolean) => void): void {
    this.peerHandler = callback;
  }
  getLinkCharacteristics(): MobileLinkCharacteristics {
    return { maxTransmissionUnit: ATT_MTU, reliability: 0.9 };
  }
}

interface TransferStats {
  messageId: number;
  chunks: number;
  frames: number;
  bytes: number;
  dropped: number;
  duplicated: number;
  elapsedMs: number;
}

async function carry(envelope: Uint8Array): Promise<{ received: Uint8Array; stats: TransferStats }> {
  const sender = new LoopbackLink(true);
  const receiver = new LoopbackLink(false);
  sender.peer = receiver;
  receiver.peer = sender;

  const senderTransfer = new ReliableTransfer(sender);
  const receiverTransfer = new ReliableTransfer(receiver);

  // ACKs are emitted inside accept() through the receiver's own transport, so
  // the receiver only has to watch accept() for a completed message and the
  // sender only has to feed ACK frames in.
  let received: Uint8Array | null = null;
  sender.onReceive((peerId, frame) => {
    senderTransfer.accept(peerId, frame);
  });
  receiver.onReceive((peerId, frame) => {
    const message = receiverTransfer.accept(peerId, frame);
    if (message !== null) received = message;
  });

  await sender.start();
  await receiver.start();
  await sender.connect();

  const started = Date.now();
  const messageId = await senderTransfer.send('remote', envelope);
  const elapsedMs = Date.now() - started;

  const got = received as Uint8Array | null;
  if (got === null) throw new Error('receiver did not reassemble a message');
  return {
    received: got,
    stats: {
      messageId,
      chunks: Math.ceil(envelope.length / 172),
      frames: sender.framesSent,
      bytes: sender.bytesSent,
      dropped: sender.dropped,
      duplicated: sender.duplicated,
      elapsedMs,
    },
  };
}

async function main(): Promise<void> {
  const daemonArg = process.argv.indexOf('--daemon');
  const daemonUrl = daemonArg === -1 ? 'http://127.0.0.1:28081/json_rpc' : process.argv[daemonArg + 1];

  const transfer = JSON.parse(readFileSync(`${EVIDENCE}/tx1.json`, 'utf8')).result as {
    amount: number;
    fee: number;
    tx_hash: string;
    tx_blob: string;
  };
  const address = readFileSync('/root/beldex-test/poc.address.txt', 'utf8').trim();
  const daemon = new DaemonRpc(new JsonRpcClient({ url: daemonUrl }));

  say('Zaycomm / Beldex pipeline run');
  say(`started    ${new Date().toISOString()}`);
  say(`daemon     ${daemonUrl}`);
  say('radio      loopback link at ATT MTU 185 (no BLE hardware in this run)');

  const chain = await daemon.info();
  say(`chain      height ${chain.height}, testnet ${chain.testnet}, synced ${chain.synced}`);

  step(1, 'The signed transaction (built by the laptop wallet)');
  const pkg: SignedPackage = {
    rawTxHex: transfer.tx_blob,
    txHashes: [transfer.tx_hash],
    amount: BigInt(transfer.amount),
    fee: BigInt(transfer.fee),
    destinations: [{ address, amount: BigInt(transfer.amount) }],
    // The artifact does not record the height it was built at, so the envelope
    // is stamped with the current height: this run relays it now.
    builtAtHeight: chain.height,
    createdAt: Date.now(),
  };
  say(`tx hash    ${pkg.txHashes[0]}`);
  say(`amount     ${bdx(pkg.amount)} (${pkg.amount} atomic)`);
  say(`fee        ${bdx(pkg.fee)} (${pkg.fee} atomic)`);
  say(`blob       ${transfer.tx_blob.length / 2} bytes`);
  say(`destination ${address}`);
  say('note       the artifact does not carry the destination address; the build');
  say('           wallet\'s own address is used and the transfer is a self-transfer');

  step(2, 'Seal into an envelope');
  const envelope = sealPackage(pkg);
  say(`envelope   ${envelope.length} bytes`);
  say(`sha256     ${sha256(envelope)}`);
  say(`tx hash in envelope ${pkg.txHashes[0].slice(0, 16)}…`);

  step(3, 'Carry it over the link (one chunk dropped, one duplicated)');
  const { received, stats } = await carry(envelope);
  say(`message id ${stats.messageId}`);
  say(`chunks     ${stats.chunks} (payload 172 bytes + 8 byte header per frame)`);
  say(`frames     ${stats.frames} sent, ${stats.bytes} bytes on the wire`);
  say(`injected   ${stats.dropped} dropped chunk, ${stats.duplicated} duplicate chunk`);
  say(`elapsed    ${stats.elapsedMs} ms`);
  say(`received   ${received.length} bytes, sha256 ${sha256(received)}`);
  if (sha256(received) !== sha256(envelope)) throw new Error('receiver got different bytes');

  step(4, 'Open and verify on the receiving side');
  const opened = openPackage(received);
  say(`digest ok  envelope content matches its own digest`);
  say(`tx hash    ${opened.txHashes[0]}`);
  say(`amount     ${bdx(opened.amount)}`);
  say(`fee        ${bdx(opened.fee)}`);
  say(`blob       ${(opened.rawTxHex ?? '').length / 2} bytes`);
  const sameBlob = opened.rawTxHex === pkg.rawTxHex;
  const sameHash = opened.txHashes[0] === pkg.txHashes[0];
  say(`matches    blob ${sameBlob ? 'identical' : 'DIFFERENT'}, hash ${sameHash ? 'identical' : 'DIFFERENT'}`);
  if (!sameBlob || !sameHash) throw new Error('receiver decoded a different transaction');

  step(5, 'Approve what the receiver decoded');
  const approval = recordApproval(
    { destinations: opened.destinations, amount: opened.amount, fee: opened.fee },
    'operator@prototype',
  );
  say(`approved   by ${approval.approvedBy}`);
  say(`amount     ${bdx(approval.amount)}`);
  say(`fee        ${bdx(approval.fee)}`);
  say(`at         ${new Date(approval.approvedAt).toISOString()}`);
  say(
    `fingerprint ${sha256(
      new TextEncoder().encode(
        JSON.stringify({
          destinations: approval.destinations.map((d) => [d.address, d.amount.toString()]),
          amount: approval.amount.toString(),
          fee: approval.fee.toString(),
        }),
      ),
    )}`,
  );

  step(6, 'Submit to the daemon');
  const ledger = new MemoryLedger();
  let outcome: { status: string; reason?: string; attempts?: number } | null = null;
  let refusal: string | null = null;
  try {
    outcome = await submitPackage(opened, daemon, {
      approval,
      relay: 'daemon',
      ledger,
      maxAttempts: 2,
    });
    say(`status     ${outcome.status}`);
    if (outcome.reason) say(`reason     ${outcome.reason}`);
  } catch (error) {
    // A definitive rejection is thrown, never retried: the daemon has already
    // judged these bytes and resending them cannot change its mind.
    refusal = (error as Error).message;
    say('status     rejected by the daemon');
    say(`reason     ${refusal}`);
  }
  const entries = ledger.entries;
  for (const entry of entries) say(`ledger     ${entry.status}${entry.reason ? ` — ${entry.reason}` : ''}`);

  say();
  say(LINE);
  say(`evidence   ${EVIDENCE}/04-pipeline-run.log`);
  writeFileSync(`${EVIDENCE}/04-pipeline-run.log`, log.join('\n') + '\n');
  writeFileSync(
    `${EVIDENCE}/04-pipeline-run.json`,
    JSON.stringify(
      {
        when: new Date().toISOString(),
        daemon: daemonUrl,
        chain,
        envelope: { bytes: envelope.length, sha256: sha256(envelope) },
        transfer: stats,
        decoded: {
          txHash: opened.txHashes[0],
          amount: opened.amount.toString(),
          fee: opened.fee.toString(),
          blobBytes: (opened.rawTxHex ?? '').length / 2,
        },
        approval: {
          approvedBy: approval.approvedBy,
          approvedAt: approval.approvedAt,
          amount: approval.amount.toString(),
          fee: approval.fee.toString(),
          destinations: approval.destinations,
        },
        outcome,
        refusal,
        ledger: entries,
      },
      (key, value) => (typeof value === 'bigint' ? value.toString() : value),
      2,
    ) + '\n',
  );
}

main().catch((error) => {
  say(`FAILED ${(error as Error).message}`);
  writeFileSync(`${EVIDENCE}/04-pipeline-run.log`, log.join('\n') + '\n');
  process.exitCode = 1;
});
