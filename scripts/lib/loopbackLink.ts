/**
 * scripts/lib/loopbackLink.ts
 *
 * Two endpoints of one simulated BLE link at a fixed ATT MTU. The point is to
 * run the production transfer protocol over a link that misbehaves the way a
 * radio does: frames that do not fit the MTU are refused, one frame in flight
 * can vanish, and one can arrive twice.
 */

import { ReliableTransfer } from '../../mobile/src/bleTransfer';
import type { MobileLinkCharacteristics, MobilePeer, MobileTransport } from '../../mobile/src/transport';

export const ATT_MTU = 185;

export interface TransferStats {
  messageId: number;
  chunks: number;
  frames: number;
  bytes: number;
  dropped: number;
  duplicated: number;
  elapsedMs: number;
}

export class LoopbackLink implements MobileTransport {
  readonly name = `loopback-att-mtu-${ATT_MTU}`;
  peer!: LoopbackLink;
  framesSent = 0;
  bytesSent = 0;
  dropped = 0;
  duplicated = 0;
  private handler: ((peerId: string, frame: Uint8Array) => void) | null = null;
  private peerHandler: ((peer: MobilePeer, connected: boolean) => void) | null = null;

  /** dropFrame / duplicateFrame are 1-based frame indexes on the sending side. */
  constructor(
    private readonly dropFrame = 0,
    private readonly duplicateFrame = 0,
    private readonly mtu = ATT_MTU,
  ) {}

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
    if (frame.length + 3 > this.mtu) {
      throw new Error(`frame of ${frame.length} bytes does not fit an ATT MTU of ${this.mtu}`);
    }
    this.framesSent++;
    this.bytesSent += frame.length;
    if (this.framesSent === this.dropFrame) {
      this.dropped++;
      return;
    }
    const copy = Uint8Array.from(frame);
    this.peer.deliver(copy);
    if (this.framesSent === this.duplicateFrame) {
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
    return { maxTransmissionUnit: this.mtu, reliability: 0.9 };
  }
}

/** Sends one message over a fresh link pair and returns what the peer got. */
export async function carry(
  envelope: Uint8Array,
  options: { dropFrame?: number; duplicateFrame?: number; chunkSize?: number } = {},
): Promise<{ received: Uint8Array; stats: TransferStats }> {
  const sender = new LoopbackLink(options.dropFrame ?? 0, options.duplicateFrame ?? 0);
  const receiver = new LoopbackLink(0, 0);
  sender.peer = receiver;
  receiver.peer = sender;

  const senderTransfer = new ReliableTransfer(sender);
  const receiverTransfer = new ReliableTransfer(receiver);

  // ACKs are emitted inside accept() through the receiver's own transport, so
  // the receiver only watches accept() for a completed message and the sender
  // only feeds ACK frames in.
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
  const chunkSize = options.chunkSize ?? 172;
  return {
    received: got,
    stats: {
      messageId,
      chunks: Math.ceil(envelope.length / chunkSize),
      frames: sender.framesSent,
      bytes: sender.bytesSent,
      dropped: sender.dropped,
      duplicated: sender.duplicated,
      elapsedMs,
    },
  };
}
