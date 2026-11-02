// mobile/src/bleTransfer.ts
//
// Reliable framing for the Android BLE link.
//
// The native module (ZaycommBleModule.kt) writes one frame per ATT write with
// response, so the radio layer already acknowledges each write. That is not the
// same as delivery: a write can be acknowledged by the local controller and the
// message still be lost when the link drops mid-transfer, and a 600 byte
// handshake never fits one ATT write in the first place.
//
// This module therefore owns the application-level transfer protocol:
//   - fragmentation with an 8 byte header (type, flags, message id, chunk index,
//     chunk count)
//   - a per-chunk ACK from the receiver
//   - retransmission with a bounded attempt count and per-chunk timeout
//   - duplicate detection: a chunk is stored once, a completed message is
//     delivered once, and a repeated message id is acknowledged but not
//     re-delivered
//   - interrupted-transfer recovery: partial state is dropped on reset (called
//     on disconnect) and a fresh message id is used afterwards
//
// No identity, session or crypto logic lives here.

import type { MobileTransport } from './transport';

export const TRANSFER_HEADER_BYTES = 8;
export const TRANSFER_DATA = 0;
export const TRANSFER_ACK = 1;
/** Header (8) + payload must fit one ATT write, which is mtu - 3. */
export const MIN_CHUNK_SIZE = 8;

export interface TransferOptions {
  /** Payload bytes per chunk, excluding the 8 byte header. */
  chunkSize: number;
  /** How long to wait for the receiver's ACK of one chunk. */
  ackTimeoutMs: number;
  /** Total attempts per chunk, including the first. */
  maxAttempts: number;
  /** Overall deadline for one message. */
  messageTimeoutMs: number;
}

export const DEFAULT_TRANSFER_OPTIONS: TransferOptions = {
  chunkSize: 172,
  ackTimeoutMs: 1500,
  maxAttempts: 4,
  messageTimeoutMs: 10_000,
};

export class TransferError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'TransferError';
  }
}

interface PendingMessage {
  count: number;
  parts: (Uint8Array | null)[];
  lastActivity: number;
}

interface PendingAck {
  resolve(): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

/** Splits one message into transfer frames at the given ATT payload size. */
export function chunkTransfer(message: Uint8Array, messageId: number, chunkSize: number): Uint8Array[] {
  if (message.length === 0) throw new TransferError('TRANSFER_EMPTY', 'Refusing to send an empty message');
  if (chunkSize < MIN_CHUNK_SIZE) {
    throw new TransferError('TRANSFER_CHUNK', `Chunk size ${chunkSize} is below ${MIN_CHUNK_SIZE}`);
  }
  const count = Math.ceil(message.length / chunkSize);
  if (count > 0xffff) throw new TransferError('TRANSFER_CHUNKS', `Message needs ${count} chunks`);

  const frames: Uint8Array[] = [];
  for (let index = 0; index < count; index++) {
    const slice = message.subarray(index * chunkSize, Math.min(message.length, (index + 1) * chunkSize));
    const frame = new Uint8Array(TRANSFER_HEADER_BYTES + slice.length);
    frame[0] = TRANSFER_DATA;
    frame[1] = index === count - 1 ? 1 : 0;
    const view = new DataView(frame.buffer);
    view.setUint16(2, messageId & 0xffff, false);
    view.setUint16(4, index, false);
    view.setUint16(6, count, false);
    frame.set(slice, TRANSFER_HEADER_BYTES);
    frames.push(frame);
  }
  return frames;
}

function ackFrame(messageId: number, index: number, count: number): Uint8Array {
  const frame = new Uint8Array(TRANSFER_HEADER_BYTES);
  frame[0] = TRANSFER_ACK;
  const view = new DataView(frame.buffer);
  view.setUint16(2, messageId & 0xffff, false);
  view.setUint16(4, index, false);
  view.setUint16(6, count, false);
  return frame;
}

/**
 * Reliable chunk transport over a MobileTransport.
 *
 * Both directions use the same instance: send() drives the ACK wait loop while
 * accept() (fed by the receive callback) both reassembles incoming messages and
 * resolves outstanding ACK waits.
 */
export class ReliableTransfer {
  private readonly options: TransferOptions;
  private readonly pending = new Map<string, PendingMessage>();
  private readonly acks = new Map<string, PendingAck>();
  /** ACKs that arrived before the sender began waiting for them. */
  private readonly earlyAcks = new Set<string>();
  private readonly completed = new Map<string, Set<number>>();
  private readonly nextMessageId = new Map<string, number>();

  constructor(private readonly transport: MobileTransport, options: Partial<TransferOptions> = {}) {
    this.options = { ...DEFAULT_TRANSFER_OPTIONS, ...options };
  }

  /** Largest frame this link can carry, header included. */
  get frameBudget(): number {
    return this.options.chunkSize + TRANSFER_HEADER_BYTES;
  }

  private nextId(peerId: string): number {
    const current = this.nextMessageId.get(peerId) ?? Math.floor(Math.random() * 0xffff);
    const next = (current + 1) & 0xffff;
    this.nextMessageId.set(peerId, next);
    return next;
  }

  /**
   * Sends one message, chunk by chunk, waiting for an ACK per chunk. Rejects
   * with a TransferError if the link refuses a frame, the retransmit budget is
   * exhausted, or the message deadline passes.
   */
  async send(peerId: string, message: Uint8Array): Promise<number> {
    const messageId = this.nextId(peerId);
    const frames = chunkTransfer(message, messageId, this.options.chunkSize);
    const deadline = Date.now() + this.options.messageTimeoutMs;

    for (let index = 0; index < frames.length; index++) {
      const key = `${peerId}:${messageId}:${index}`;
      let lastError: Error | null = null;

      for (let attempt = 1; attempt <= this.options.maxAttempts; attempt++) {
        if (Date.now() > deadline) {
          throw new TransferError('TRANSFER_DEADLINE', `Message ${messageId} exceeded ${this.options.messageTimeoutMs}ms`);
        }
        try {
          await this.transport.send(peerId, frames[index]);
        } catch (error) {
          // A transport refusal (frame too large, link down) is final: retrying
          // the same frame cannot succeed.
          throw new TransferError('TRANSFER_SEND', (error as Error).message);
        }
        // A fast link can ACK before send() resolves. That ACK is recorded in
        // earlyAcks, and waiting here would miss it and retransmit a chunk the
        // peer already has.
        if (this.earlyAcks.delete(key)) {
          lastError = null;
          break;
        }
        try {
          await this.waitForAck(key, this.options.ackTimeoutMs);
          lastError = null;
          break;
        } catch (error) {
          lastError = error as Error;
        }
      }

      if (lastError) {
        throw new TransferError(
          'TRANSFER_UNACKED',
          `Chunk ${index} of message ${messageId} was not acknowledged after ${this.options.maxAttempts} attempts`
        );
      }
    }

    return messageId;
  }

  private waitForAck(key: string, timeoutMs: number): Promise<void> {
    const existing = this.acks.get(key);
    if (existing) {
      clearTimeout(existing.timer);
      existing.reject(new TransferError('TRANSFER_SUPERSEDED', 'ACK wait superseded'));
    }
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.acks.delete(key);
        reject(new TransferError('TRANSFER_ACK_TIMEOUT', `No ACK within ${timeoutMs}ms`));
      }, timeoutMs);
      this.acks.set(key, { resolve, reject, timer });
    });
  }

  /**
   * Feeds one raw transport frame. Returns a complete message when this frame
   * finished one, otherwise null. ACK frames resolve the sender's wait.
   *
   * Duplicate chunks are stored once. A message id that already completed is
   * acknowledged again but never re-delivered, so a retransmit after a lost ACK
   * cannot duplicate a handshake or a signed transaction blob.
   */
  accept(peerId: string, frame: Uint8Array): Uint8Array | null {
    if (frame.length < TRANSFER_HEADER_BYTES) return null;
    const view = new DataView(frame.buffer, frame.byteOffset, TRANSFER_HEADER_BYTES);
    const type = frame[0];
    const messageId = view.getUint16(2, false);
    const index = view.getUint16(4, false);
    const count = view.getUint16(6, false);

    if (type === TRANSFER_ACK) {
      const key = `${peerId}:${messageId}:${index}`;
      const pending = this.acks.get(key);
      if (pending) {
        clearTimeout(pending.timer);
        this.acks.delete(key);
        pending.resolve();
      } else if (this.earlyAcks.size < 256) {
        this.earlyAcks.add(key);
      }
      return null;
    }
    if (type !== TRANSFER_DATA) return null;
    if (count === 0 || index >= count) return null;

    const done = this.completed.get(peerId);
    if (done?.has(messageId)) {
      // Retransmit after a lost ACK: confirm again, do not re-deliver.
      void this.acknowledge(peerId, messageId, index, count);
      return null;
    }

    const key = `${peerId}:${messageId}`;
    let entry = this.pending.get(key);
    if (!entry || entry.count !== count) {
      entry = { count, parts: new Array(count).fill(null), lastActivity: Date.now() };
      this.pending.set(key, entry);
    }
    // Duplicate chunk: keep the first copy and re-ACK.
    if (entry.parts[index] === null) {
      entry.parts[index] = frame.slice(TRANSFER_HEADER_BYTES);
    }
    entry.lastActivity = Date.now();
    void this.acknowledge(peerId, messageId, index, count);

    if (entry.parts.some((part) => part === null)) {
      this.sweepExpired();
      return null;
    }

    this.pending.delete(key);
    const total = entry.parts.reduce((sum, part) => sum + (part as Uint8Array).length, 0);
    const message = new Uint8Array(total);
    let offset = 0;
    for (const part of entry.parts as Uint8Array[]) {
      message.set(part, offset);
      offset += part.length;
    }

    const history = this.completed.get(peerId) ?? new Set<number>();
    history.add(messageId);
    // Keep a short history so a late duplicate is still recognised.
    if (history.size > 64) {
      const oldest = history.values().next().value;
      if (oldest !== undefined) history.delete(oldest);
    }
    this.completed.set(peerId, history);
    return message;
  }

  private async acknowledge(peerId: string, messageId: number, index: number, count: number): Promise<void> {
    try {
      await this.transport.send(peerId, ackFrame(messageId, index, count));
    } catch {
      // The sender will retransmit if the ACK never arrives.
    }
  }

  /** Drops partial messages older than the message deadline. */
  sweepExpired(now: number = Date.now()): void {
    for (const [key, entry] of this.pending) {
      if (now - entry.lastActivity > this.options.messageTimeoutMs) this.pending.delete(key);
    }
  }

  /** Clears partial state and outstanding ACK waits for a peer (or all peers). */
  reset(peerId?: string): void {
    for (const [key, entry] of this.pending) {
      if (!peerId || key.startsWith(`${peerId}:`)) {
        void entry;
        this.pending.delete(key);
      }
    }
    for (const [key, ack] of this.acks) {
      if (!peerId || key.startsWith(`${peerId}:`)) {
        clearTimeout(ack.timer);
        ack.reject(new TransferError('TRANSFER_RESET', 'Transfer state reset'));
        this.acks.delete(key);
      }
    }
  }
}
