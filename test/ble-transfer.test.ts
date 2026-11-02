// test/ble-transfer.test.ts
//
// Reliable BLE framing: per-chunk ACK, retransmission, duplicate suppression,
// interrupted-transfer recovery and timeout handling. These run against an
// in-process link that can drop frames, so the transfer protocol is exercised
// without hardware. Device behaviour itself is covered separately (see
// ble-contract.test.ts and the device evidence section of
// /root/beldex-proposal/IMPLEMENTATION_LOG.md).

import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_TRANSFER_OPTIONS,
  ReliableTransfer,
  TRANSFER_HEADER_BYTES,
  TransferError,
  chunkTransfer,
} from '../mobile/src/bleTransfer';
import type { MobileLinkCharacteristics, MobilePeer, MobileTransport } from '../mobile/src/transport';

/** Two endpoints wired together, with a switch for dropping frames. */
class Link {
  readonly a: Endpoint;
  readonly b: Endpoint;
  drop = { aToB: 0, bToA: 0 };
  /** Deliver inside send() instead of out of band, as a fast link can. */
  inline = false;

  constructor(mtu = 244) {
    this.a = new Endpoint(this, 'b', mtu);
    this.b = new Endpoint(this, 'a', mtu);
  }

  deliver(from: Endpoint, peerId: string, frame: Uint8Array): void {
    const toB = from === this.a;
    const counter = toB ? this.drop.aToB : this.drop.bToA;
    if (counter > 0) {
      if (toB) this.drop.aToB--;
      else this.drop.bToA--;
      return;
    }
    const target = toB ? this.b : this.a;
    if (this.inline) {
      target.deliverFromPeer(peerId, frame);
      return;
    }
    // Deliver out of band so ACKs cannot race the sender's waiter.
    queueMicrotask(() => target.deliverFromPeer(peerId, frame));
  }
}

class Endpoint implements MobileTransport {
  readonly name = 'loopback';
  private receiver: ((peerId: string, frame: Uint8Array) => void) | null = null;
  readonly sent: Uint8Array[] = [];

  constructor(private readonly link: Link, private readonly remoteId: string, private readonly mtu: number) {}

  async start(): Promise<void> {}
  async stop(): Promise<void> {}
  async discover(): Promise<MobilePeer[]> { return []; }
  async connect(): Promise<void> {}
  async disconnect(): Promise<void> {}

  async send(_peerId: string, frame: Uint8Array): Promise<void> {
    if (frame.byteLength > this.mtu) {
      throw new Error(`BLE frame exceeds transport MTU: ${frame.byteLength} > ${this.mtu}`);
    }
    this.sent.push(frame.slice());
    this.link.deliver(this, this.remoteId, frame);
  }

  onReceive(callback: (peerId: string, frame: Uint8Array) => void): void {
    this.receiver = callback;
  }

  onPeerChanged(): void {}

  getLinkCharacteristics(): MobileLinkCharacteristics | null {
    return { maxTransmissionUnit: this.mtu, reliability: 0.9 };
  }

  deliverFromPeer(peerId: string, frame: Uint8Array): void {
    this.receiver?.(peerId, frame);
  }
}

function pair(options: Partial<typeof DEFAULT_TRANSFER_OPTIONS> = {}): {
  link: Link;
  a: ReliableTransfer;
  b: ReliableTransfer;
  inbox: Uint8Array[];
} {
  const link = new Link();
  const a = new ReliableTransfer(link.a, options);
  const b = new ReliableTransfer(link.b, options);
  const inbox: Uint8Array[] = [];
  // Endpoint ids are local: the frame that arrives at A came from B, and the
  // ACK that arrives at B came from A. The transfer layer keys pending ACKs by
  // the remote peer id, exactly as the real transport reports it.
  link.a.onReceive((_peerId, frame) => a.accept('b', frame));
  link.b.onReceive((_peerId, frame) => {
    const message = b.accept('a', frame);
    if (message) inbox.push(message);
  });
  return { link, a, b, inbox };
}

function pattern(length: number, seed = 13): Uint8Array {
  return Uint8Array.from({ length }, (_, i) => (i * 7 + seed) % 256);
}

const FAST = { chunkSize: 64, ackTimeoutMs: 20, maxAttempts: 4, messageTimeoutMs: 2000 };

describe('chunkTransfer', () => {
  it('splits a message into frames with a stable message id and chunk count', () => {
    const frames = chunkTransfer(pattern(200), 7, 64);
    expect(frames).toHaveLength(4);
    frames.forEach((frame, index) => {
      const view = new DataView(frame.buffer);
      expect(frame[0]).toBe(0);
      expect(view.getUint16(2, false)).toBe(7);
      expect(view.getUint16(4, false)).toBe(index);
      expect(view.getUint16(6, false)).toBe(4);
      expect(frame.length).toBeLessThanOrEqual(64 + TRANSFER_HEADER_BYTES);
    });
  });

  it('marks the last chunk', () => {
    const frames = chunkTransfer(pattern(100), 1, 64);
    expect(frames[0][1]).toBe(0);
    expect(frames[1][1]).toBe(1);
  });

  it('refuses an empty message', () => {
    expect(() => chunkTransfer(new Uint8Array(0), 1, 64)).toThrow(/empty/);
  });
});

describe('ReliableTransfer', () => {
  it('delivers a multi-chunk message byte for byte', async () => {
    const { a, inbox } = pair(FAST);
    const message = pattern(600);
    await a.send('b', message);
    await vi.waitFor(() => expect(inbox).toHaveLength(1));
    expect(inbox[0]).toEqual(message);
  });

  it('waits for a per-chunk acknowledgement before sending the next chunk', async () => {
    const { link, a } = pair(FAST);
    const message = pattern(200);
    await a.send('b', message);
    // 4 data frames from A, and one ACK per data frame from B.
    expect(link.a.sent).toHaveLength(4);
  });

  it('retransmits a chunk whose ACK or frame was dropped', async () => {
    const { link, a, inbox } = pair(FAST);
    link.drop.aToB = 1;
    const message = pattern(300);
    await a.send('b', message);
    await vi.waitFor(() => expect(inbox).toHaveLength(1));
    expect(inbox[0]).toEqual(message);
    // The first copy of chunk 0 was lost, so it was sent twice.
    expect(link.a.sent.length).toBeGreaterThan(5);
  });

  it('keeps an ACK that arrives before the sender starts waiting', async () => {
    // A link fast enough to answer inside send() used to lose its ACK: the
    // frame went out, the ACK came back, and only then did the sender start
    // waiting, so every chunk timed out and was retransmitted.
    const { link, a, inbox } = pair(FAST);
    link.inline = true;
    const message = pattern(300);
    await a.send('b', message);
    await vi.waitFor(() => expect(inbox).toHaveLength(1));
    expect(inbox[0]).toEqual(message);
    // One data frame per chunk, no retransmissions.
    expect(link.a.sent).toHaveLength(5);
  });

  it('gives up with a typed error when a chunk is never acknowledged', async () => {
    const { link, a } = pair({ ...FAST, maxAttempts: 2 });
    link.drop.aToB = 1000;
    await expect(a.send('b', pattern(150))).rejects.toMatchObject({ code: 'TRANSFER_UNACKED' });
    expect(link.a.sent).toHaveLength(2);
  });

  it('does not deliver a retransmitted chunk twice', async () => {
    const { link, b } = pair(FAST);
    const message = pattern(120);
    const frames = chunkTransfer(message, 42, 64);
    const delivered: Uint8Array[] = [];
    for (const frame of frames) {
      // Duplicate every frame, as a peer would after losing an ACK.
      for (let copy = 0; copy < 2; copy++) {
        const done = b.accept('a', frame);
        if (done) delivered.push(done);
      }
    }
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toEqual(message);
    await Promise.resolve();
    // Replaying a completed message after a lost ACK must not re-deliver it.
    for (const frame of frames) {
      const done = b.accept('a', frame);
      if (done) delivered.push(done);
    }
    expect(delivered).toHaveLength(1);
    expect(link.b.sent.length).toBeGreaterThan(0);
  });

  it('keeps concurrent peers separate', async () => {
    const { b } = pair(FAST);
    const fromA = chunkTransfer(pattern(100, 1), 1, 64);
    const fromC = chunkTransfer(pattern(100, 99), 1, 64);
    const delivered: Uint8Array[] = [];
    for (let i = 0; i < fromA.length; i++) {
      const one = b.accept('a', fromA[i]);
      if (one) delivered.push(one);
      const two = b.accept('c', fromC[i]);
      if (two) delivered.push(two);
    }
    expect(delivered).toHaveLength(2);
    expect(delivered[0]).toEqual(pattern(100, 1));
    expect(delivered[1]).toEqual(pattern(100, 99));
  });

  it('drops interrupted partial state on reset and recovers with a new id', async () => {
    const { link, a, b, inbox } = pair(FAST);
    const message = pattern(300);
    const frames = chunkTransfer(message, 500, 64);
    b.accept('a', frames[0]);
    b.reset('a');
    // The sender's remaining chunks cannot complete the old message.
    for (const frame of frames.slice(1)) b.accept('a', frame);
    expect(inbox).toHaveLength(0);

    // A fresh transfer after the disconnect still completes.
    link.drop.aToB = 0;
    await a.send('b', message);
    await vi.waitFor(() => expect(inbox).toHaveLength(1));
    expect(inbox[0]).toEqual(message);
  });

  it('reports a transport refusal instead of retrying a frame that cannot fit', async () => {
    const { a } = pair({ ...FAST, chunkSize: 64 });
    await expect(a.send('b', pattern(10))).resolves.toBeTypeOf('number');
    const tiny = new ReliableTransfer(new Endpoint(new Link(20), 'b', 20), FAST);
    await expect(tiny.send('b', pattern(200))).rejects.toBeInstanceOf(TransferError);
  });

  it('sweeps partial messages that exceed the message deadline', () => {
    const { b } = pair(FAST);
    const frames = chunkTransfer(pattern(200), 3, 64);
    b.accept('a', frames[0]);
    b.sweepExpired(Date.now() + DEFAULT_TRANSFER_OPTIONS.messageTimeoutMs + 1);
    // The orphaned chunk was dropped, so the rest cannot complete a message.
    const inbox: Uint8Array[] = [];
    for (const frame of frames.slice(1)) {
      const done = b.accept('a', frame);
      if (done) inbox.push(done);
    }
    expect(inbox).toHaveLength(0);
  });
});
