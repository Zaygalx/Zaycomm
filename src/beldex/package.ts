// src/beldex/package.ts
// Zaycomm transaction packaging: the envelope that travels over BLE.
//
// The phone only ever carries this envelope. It holds a signed transaction set
// produced by the laptop wallet; it holds no key material of any kind.
//
// Layout: magic(4) | version(1) | sha256(payload)(32) | payload
// The payload is a CBOR tuple so the digest covers exactly the bytes that were
// signed into the envelope, with no field ordering surprises.

import { Encoder, Decoder } from 'cbor-x';
import { sha256 } from '@noble/hashes/sha2.js';
import { concatBytes } from '../util';
import type { Destination } from './clients';

const cbor = new Encoder({ useRecords: false });
const decoder = new Decoder({ useRecords: false });

export const PACKAGE_MAGIC = new TextEncoder().encode('ZTBX');
export const PACKAGE_VERSION = 1;
export const DIGEST_BYTES = 32;
/** A signed Beldex transaction set is well under this; the cap bounds attacker input. */
export const MAX_PACKAGE_BYTES = 64 * 1024;

export interface SignedPackage {
  /** Signed transaction set exactly as beldex-wallet-rpc returned it (hex). */
  signedTxSet?: string;
  /**
   * Raw transaction blob for daemon-side relay, when the wallet exported one.
   * A device without a wallet can only submit raw hex, so packages built for
   * that route must carry it.
   */
  rawTxHex?: string;
  txHashes: string[];
  amount: bigint;
  fee: bigint;
  destinations: Destination[];
  /** Daemon height when the transaction was built, to detect stale packages. */
  builtAtHeight: number;
  createdAt: number;
}

export class PackageError extends Error {
  readonly reason: string;

  constructor(reason: string, message: string) {
    super(message);
    this.name = 'PackageError';
    this.reason = reason;
  }
}

type PayloadTuple = [
  string | null,
  string | null,
  string[],
  string,
  string,
  Array<[string, string]>,
  number,
  number,
];

function isHex(value: string): boolean {
  return value.length > 0 && value.length % 2 === 0 && /^[0-9a-fA-F]+$/.test(value);
}

function assertAtomic(value: bigint, field: string): void {
  if (typeof value !== 'bigint' || value <= 0n) {
    throw new PackageError('invalid_amount', `${field} must be a positive atomic amount`);
  }
}

export function sealPackage(pkg: SignedPackage): Uint8Array {
  if (pkg.signedTxSet === undefined && pkg.rawTxHex === undefined) {
    throw new PackageError('invalid_txset', 'package carries neither a signed set nor a raw transaction');
  }
  if (pkg.signedTxSet !== undefined && !isHex(pkg.signedTxSet)) {
    throw new PackageError('invalid_txset', 'signedTxSet is not hex');
  }
  if (pkg.txHashes.length === 0) throw new PackageError('invalid_txset', 'no transaction hash recorded');
  if (pkg.destinations.length === 0) throw new PackageError('invalid_txset', 'no destination recorded');
  assertAtomic(pkg.fee, 'fee');
  assertAtomic(pkg.amount, 'amount');

  let sum = 0n;
  const destinations: Array<[string, string]> = [];
  for (const destination of pkg.destinations) {
    if (!destination.address || destination.address.length > 128) {
      throw new PackageError('invalid_destination', 'destination address is empty or too long');
    }
    assertAtomic(destination.amount, 'destination amount');
    sum += destination.amount;
    destinations.push([destination.address, destination.amount.toString()]);
  }
  if (sum !== pkg.amount) {
    throw new PackageError('invalid_amount', `destinations sum to ${sum}, header says ${pkg.amount}`);
  }

  if (pkg.rawTxHex !== undefined && !isHex(pkg.rawTxHex)) {
    throw new PackageError('invalid_txset', 'rawTxHex is not hex');
  }

  const payload = new Uint8Array(
    cbor.encode([
      pkg.signedTxSet ?? null,
      pkg.rawTxHex ?? null,
      pkg.txHashes,
      pkg.amount.toString(),
      pkg.fee.toString(),
      destinations,
      pkg.builtAtHeight,
      pkg.createdAt,
    ] satisfies PayloadTuple),
  );
  const envelope = concatBytes(PACKAGE_MAGIC, Uint8Array.of(PACKAGE_VERSION), sha256(payload), payload);
  if (envelope.length > MAX_PACKAGE_BYTES) {
    throw new PackageError('too_large', `package is ${envelope.length} bytes, limit ${MAX_PACKAGE_BYTES}`);
  }
  return envelope;
}

/**
 * Verifies and decodes a package. The digest check runs before CBOR decoding so
 * a corrupted or mutated envelope never reaches the decoder.
 */
export function openPackage(bytes: Uint8Array): SignedPackage {
  if (bytes.length < PACKAGE_MAGIC.length + 1 + DIGEST_BYTES) {
    throw new PackageError('truncated', 'package is shorter than its header');
  }
  if (bytes.length > MAX_PACKAGE_BYTES) {
    throw new PackageError('too_large', `package is ${bytes.length} bytes, limit ${MAX_PACKAGE_BYTES}`);
  }
  for (let i = 0; i < PACKAGE_MAGIC.length; i++) {
    if (bytes[i] !== PACKAGE_MAGIC[i]) throw new PackageError('bad_magic', 'not a Zaycomm transaction package');
  }
  const version = bytes[PACKAGE_MAGIC.length];
  if (version !== PACKAGE_VERSION) {
    throw new PackageError('bad_version', `unsupported package version ${version}`);
  }
  const digestStart = PACKAGE_MAGIC.length + 1;
  const payloadStart = digestStart + DIGEST_BYTES;
  const digest = bytes.subarray(digestStart, payloadStart);
  const payload = bytes.subarray(payloadStart);
  const actual = sha256(payload);
  if (digest.length !== actual.length || digest.some((byte, index) => byte !== actual[index])) {
    throw new PackageError('integrity', 'package digest does not match its payload');
  }

  let decoded: unknown;
  try {
    decoded = decoder.decode(payload);
  } catch {
    throw new PackageError('malformed', 'payload is not a valid CBOR tuple');
  }
  if (!Array.isArray(decoded) || decoded.length !== 8) {
    throw new PackageError('malformed', 'payload is not the expected 8-field tuple');
  }
  const [signedTxSet, rawTxHex, txHashes, amount, fee, destinations, builtAtHeight, createdAt] =
    decoded as PayloadTuple;
  if (signedTxSet !== null && (typeof signedTxSet !== 'string' || !isHex(signedTxSet))) {
    throw new PackageError('invalid_txset', 'signedTxSet is not hex');
  }
  if (signedTxSet === null && rawTxHex === null) {
    throw new PackageError('invalid_txset', 'package carries neither a signed set nor a raw transaction');
  }
  if (rawTxHex !== null && (typeof rawTxHex !== 'string' || !isHex(rawTxHex))) {
    throw new PackageError('invalid_txset', 'rawTxHex is not hex');
  }
  if (!Array.isArray(txHashes) || txHashes.length === 0 || !txHashes.every((h) => typeof h === 'string' && h.length > 0)) {
    throw new PackageError('invalid_txset', 'transaction hash list is empty');
  }
  if (!Array.isArray(destinations) || destinations.length === 0) {
    throw new PackageError('invalid_destination', 'destination list is empty');
  }
  const parsedDestinations: Destination[] = destinations.map((entry) => {
    if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string') {
      throw new PackageError('invalid_destination', 'destination entry is malformed');
    }
    const [address, value] = entry as [string, string];
    if (!/^\d+$/.test(value)) throw new PackageError('invalid_amount', 'destination amount is not atomic');
    return { address, amount: BigInt(value) };
  });

  return {
    signedTxSet: signedTxSet ?? undefined,
    rawTxHex: rawTxHex ?? undefined,
    txHashes,
    amount: BigInt(amount),
    fee: BigInt(fee),
    destinations: parsedDestinations,
    builtAtHeight,
    createdAt,
  };
}
