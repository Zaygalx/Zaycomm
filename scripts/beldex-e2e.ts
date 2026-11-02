/**
 * scripts/beldex-e2e.ts
 *
 * The whole pipeline against a live wallet and a live daemon: build a transfer
 * the wallet signs, seal it, carry it over a lossy 185 byte link, verify it on
 * the far side, re-derive the approval, relay it to beldexd and wait for a
 * confirmation.
 *
 * This run spends real testnet coins from the local chain, at a destination
 * given on the command line (default: the other wallet on this host).
 *
 *   npx tsx scripts/beldex-e2e.ts --to <address> [--amount 1] \
 *     [--wallet http://127.0.0.1:29083/json_rpc] [--daemon http://127.0.0.1:28081/json_rpc]
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

import { buildSignedTransfer } from '../src/beldex/build';
import { sealPackage, openPackage } from '../src/beldex/package';
import { recordApproval } from '../src/beldex/approval';
import { submitPackage } from '../src/beldex/submit';
import { MemoryLedger } from '../src/beldex/ledger';
import { waitForConfirmations } from '../src/beldex/monitor';
import { DaemonRpc, WalletRpc } from '../src/beldex/clients';
import { JsonRpcClient } from '../src/beldex/rpc';
import { carry } from './lib/loopbackLink';

const EVIDENCE = '/root/beldex-proposal/evidence';
const LINE = '─'.repeat(72);
const ATOMIC = 1_000_000_000n;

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
  return `${atomic / ATOMIC}.${(atomic % ATOMIC).toString().padStart(9, '0')} BDX`;
}
function arg(name: string, fallback: string): string {
  const index = process.argv.indexOf(name);
  return index === -1 ? fallback : process.argv[index + 1];
}

async function main(): Promise<void> {
  const walletUrl = arg('--wallet', 'http://127.0.0.1:29083/json_rpc');
  const daemonUrl = arg('--daemon', 'http://127.0.0.1:28081/json_rpc');
  const destination = arg('--to', readFileSync('/root/beldex-test/poc.address.txt', 'utf8').trim());
  const amount = BigInt(arg('--amount', '1')) * ATOMIC;

  const wallet = new WalletRpc(new JsonRpcClient({ url: walletUrl }));
  const daemon = new DaemonRpc(new JsonRpcClient({ url: daemonUrl }));

  say('Zaycomm / Beldex end to end run on a live local chain');
  say(`started     ${new Date().toISOString()}`);
  say(`wallet rpc  ${walletUrl}`);
  say(`daemon      ${daemonUrl}`);
  say('radio       loopback link at ATT MTU 185, one frame dropped, one duplicated');

  step(1, 'Read the chain and the wallet');
  const chain = await daemon.info();
  const before = await wallet.balance();
  say(`chain       height ${chain.height}, testnet ${chain.testnet}, synced ${chain.synced}`);
  say(`balance     ${bdx(before.unlocked)} spendable of ${bdx(before.total)}`);

  step(2, 'Build: the wallet signs a transfer to');
  say(`            ${destination}`);
  say(`            ${bdx(amount)}`);
  const pkg = await buildSignedTransfer(wallet, daemon, [{ address: destination, amount }]);
  say(`tx hash     ${pkg.txHashes[0]}`);
  say(`amount      ${bdx(pkg.amount)}`);
  say(`fee         ${bdx(pkg.fee)} (${((Number(pkg.fee) / Number(pkg.amount)) * 100).toFixed(1)}% of the amount)`);
  say(`blob        ${(pkg.rawTxHex ?? '').length / 2} bytes`);
  say(`built at    height ${pkg.builtAtHeight}`);
  if (pkg.amount + pkg.fee > before.unlocked) {
    throw new Error(`insufficient spendable funds: need ${bdx(pkg.amount + pkg.fee)}`);
  }

  step(3, 'Seal and carry it to the other side');
  const envelope = sealPackage(pkg);
  say(`envelope    ${envelope.length} bytes, sha256 ${sha256(envelope)}`);
  const { received, stats } = await carry(envelope, { dropFrame: 3, duplicateFrame: 2 });
  say(`chunks      ${stats.chunks}, frames ${stats.frames}, ${stats.bytes} bytes on the wire`);
  say(`injected    ${stats.dropped} dropped, ${stats.duplicated} duplicate, ${stats.elapsedMs} ms`);
  say(`received    ${received.length} bytes, sha256 ${sha256(received)}`);
  if (sha256(received) !== sha256(envelope)) throw new Error('bytes changed on the wire');

  step(4, 'Open and check on the receiving side');
  const opened = openPackage(received);
  say(`digest      matches the envelope contents`);
  say(`tx hash     ${opened.txHashes[0]}`);
  say(`amount      ${bdx(opened.amount)}`);
  say(`fee         ${bdx(opened.fee)}`);
  say(`destination ${opened.destinations[0].address}`);
  if (opened.txHashes[0] !== pkg.txHashes[0] || opened.rawTxHex !== pkg.rawTxHex) {
    throw new Error('receiver decoded a different transaction');
  }

  step(5, 'Approve exactly what was decoded');
  const approval = recordApproval(
    { destinations: opened.destinations, amount: opened.amount, fee: opened.fee },
    'operator@prototype',
  );
  say(`approved    ${bdx(approval.amount)} + ${bdx(approval.fee)} fee by ${approval.approvedBy}`);

  step(6, 'Submit, then watch for a confirmation');
  const ledger = new MemoryLedger();
  const outcome = await submitPackage(opened, daemon, { approval, relay: 'daemon', ledger, maxAttempts: 2 });
  say(`status      ${outcome.status}`);
  if (outcome.reason) say(`reason      ${outcome.reason}`);
  const monitor = await waitForConfirmations(daemon, opened.txHashes[0], {
    confirmations: 1,
    intervalMs: 2000,
    timeoutMs: 180_000,
  });
  if (monitor.state === 'confirmed') {
    say(`confirmed   ${monitor.confirmations} confirmation(s) in block ${monitor.height}`);
  } else {
    say(`monitor     ${monitor.state} after ${'confirmations' in monitor ? monitor.confirmations : 0} confirmation(s)`);
  }
  const after = await wallet.balance();
  say(`balance     ${bdx(after.unlocked)} spendable of ${bdx(after.total)}`);

  say();
  say(LINE);
  say(`evidence    ${EVIDENCE}/05-e2e-run.log`);
  writeFileSync(`${EVIDENCE}/05-e2e-run.log`, log.join('\n') + '\n');
  writeFileSync(
    `${EVIDENCE}/05-e2e-run.json`,
    JSON.stringify(
      {
        when: new Date().toISOString(),
        chain,
        destination,
        txHash: opened.txHashes[0],
        amount: opened.amount.toString(),
        fee: opened.fee.toString(),
        blobBytes: (opened.rawTxHex ?? '').length / 2,
        envelope: { bytes: envelope.length, sha256: sha256(envelope) },
        transfer: stats,
        approval: { approvedBy: approval.approvedBy, approvedAt: approval.approvedAt },
        outcome,
        monitor,
        balance: { before, after },
      },
      (key, value) => (typeof value === 'bigint' ? value.toString() : value),
      2,
    ) + '\n',
  );
}

main().catch((error) => {
  say(`FAILED ${(error as Error).message}`);
  writeFileSync(`${EVIDENCE}/05-e2e-run.log`, log.join('\n') + '\n');
  process.exitCode = 1;
});
