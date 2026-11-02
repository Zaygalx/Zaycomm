// src/beldex/clients.ts
// Typed views over the two JSON-RPC services the pipeline uses:
// beldex-wallet-rpc (keys and signing) and beldexd (chain state).
//
// Only the methods this project calls are modelled. Amounts are atomic units
// and are normalised to bigint immediately; the wire is JSON, so a value that
// JSON.parse cannot represent exactly is rejected rather than silently rounded.

import { JsonRpcClient, type RpcEndpoint } from './rpc';

export type Atomic = bigint;

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

export function atomic(value: number | string, field: string): Atomic {
  if (typeof value === 'number') {
    if (!Number.isInteger(value) || !Number.isSafeInteger(value)) {
      throw new Error(`${field} exceeds the exact integer range JSON can carry (${value})`);
    }
    return BigInt(value);
  }
  if (!/^\d+$/.test(value)) throw new Error(`${field} is not an atomic amount: ${value}`);
  const parsed = BigInt(value);
  if (parsed > MAX_SAFE) {
    throw new Error(`${field} exceeds the exact integer range JSON can carry (${value})`);
  }
  return parsed;
}

/**
 * A ceiling for a plausible per-byte rate: one whole BDX per byte is already far
 * beyond anything a wallet will charge, so a reported rate above it cannot be a
 * literal atomic amount.
 */
const MAX_PLAUSIBLE_PER_BYTE = 1_000_000_000n;

/**
 * beldex v7.0.4 reports fee_per_byte in two magnitudes. On a funded testnet chain
 * it answers 40000000, which is 0.04 BDX per byte and is exactly what the wallet
 * charged for a 2433 byte transaction (97.32 BDX). On a fresh chain it answered
 * 56000000000000000, the same 0.04-0.06 BDX per byte scaled by 1e9. Rather than
 * pin one scale and misread the other by nine orders of magnitude, the value is
 * brought under a ceiling that no real fee rate can cross. Both observations
 * then agree, and a fee floor derived from them stays non-zero.
 */
function normaliseRate(reported: Atomic): Atomic {
  let rate = reported;
  while (rate > MAX_PLAUSIBLE_PER_BYTE) rate /= 1_000_000_000n;
  return rate;
}

/**
 * fee_per_byte arrives above Number.MAX_SAFE_INTEGER, so atomic() would refuse
 * it. A double that is already a whole number still converts exactly.
 */
function feePerByte(value: number | string): Atomic {
  if (typeof value === 'string') {
    if (!/^\d+$/.test(value)) throw new Error(`fee_per_byte is not an atomic amount: ${value}`);
    return BigInt(value);
  }
  if (!Number.isFinite(value) || value < 0 || !Number.isInteger(value)) {
    throw new Error(`fee_per_byte is not a whole atomic amount: ${value}`);
  }
  return BigInt(value);
}

export interface Destination {
  address: string;
  amount: Atomic;
}

export interface TransferResult {
  txHash: string;
  txKey?: string;
  amount: Atomic;
  fee: Atomic;
  /** Unsigned transaction set when `do_not_relay` was requested. */
  unsignedTxSet?: string;
  /** Signed blob when the wallet was allowed to sign it. */
  txBlob?: string;
}

export interface SignedTxSet {
  signedTxSet: string;
  txHashes: string[];
  /** True when the wallet returned broadcastable hex instead of a txset. */
  isRaw: boolean;
}

export interface TransferDescription {
  txHashes: string[];
  amount: Atomic;
  fee: Atomic;
  destinations: Destination[];
  /** True when the set exists only locally and cannot be on chain yet. */
  unsigned: boolean;
}

export class WalletRpc {
  constructor(readonly rpc: JsonRpcClient) {}

  static from(endpoint: RpcEndpoint, fetchImpl?: typeof fetch): WalletRpc {
    return new WalletRpc(new JsonRpcClient(endpoint, fetchImpl));
  }

  async version(): Promise<{ major: number; minor: number; patch: number }> {
    return this.rpc.call('get_version');
  }

  async address(accountIndex = 0): Promise<string> {
    const result = await this.rpc.call<{ address: string }>('get_address', { account_index: accountIndex });
    return result.address;
  }

  async balance(accountIndex = 0): Promise<{ unlocked: Atomic; total: Atomic }> {
    const result = await this.rpc.call<{ unlocked_balance: number; balance: number }>('get_balance', {
      account_index: accountIndex,
    });
    return {
      unlocked: atomic(result.unlocked_balance, 'unlocked_balance'),
      total: atomic(result.balance, 'balance'),
    };
  }

  /**
   * Builds a transaction. With `doNotRelay` the wallet returns an unsigned set
   * and the daemon never sees it: that is the offline-construction half of the
   * cold-signing flow.
   */
  async transfer(
    destinations: Destination[],
    options: { accountIndex?: number; doNotRelay?: boolean; priority?: number; getTxKey?: boolean } = {},
  ): Promise<TransferResult> {
    const payload: Record<string, unknown> = {
      destinations: destinations.map((d) => ({ address: d.address, amount: Number(d.amount) })),
      account_index: options.accountIndex ?? 0,
      do_not_relay: options.doNotRelay ?? true,
      get_tx_key: options.getTxKey ?? false,
    };
    // The daemon rejects priority 0 as "Invalid priority" in v7.0.4, so an
    // unspecified priority is left out rather than sent as zero.
    if (options.priority !== undefined) payload.priority = options.priority;
    const result = await this.rpc.call<{
      tx_hash?: string;
      tx_key?: string;
      amount: number;
      fee: number;
      unsigned_txset?: string;
      tx_blob?: string;
    }>('transfer', payload);
    return {
      txHash: result.tx_hash ?? '',
      txKey: result.tx_key,
      amount: atomic(result.amount, 'amount'),
      fee: atomic(result.fee, 'fee'),
      unsignedTxSet: result.unsigned_txset,
      txBlob: result.tx_blob,
    };
  }

  /**
   * Signs on the wallet that holds the spend key. Requires `--offline`.
   *
   * `exportRaw` asks beldex-wallet-rpc for broadcastable hex instead of a
   * wallet transaction set; the two are alternatives, not a pair. Which one a
   * given build returns is reported in `isRaw` rather than assumed.
   */
  async signTransfer(unsignedTxSet: string, options: { exportRaw?: boolean } = {}): Promise<SignedTxSet> {
    const result = await this.rpc.call<{ signed_txset: string; tx_hash_list: string[] }>('sign_transfer', {
      unsigned_txset: unsignedTxSet,
      export_raw: options.exportRaw ?? false,
    });
    return {
      signedTxSet: result.signed_txset,
      txHashes: result.tx_hash_list ?? [],
      isRaw: options.exportRaw ?? false,
    };
  }

  /** Hands a signed set to the wallet for relay. */
  async submitTransfer(signedTxSet: string): Promise<{ txHashes: string[] }> {
    const result = await this.rpc.call<{ tx_hash_list: string[] }>('submit_transfer', { tx_data_hex: signedTxSet });
    return { txHashes: result.tx_hash_list };
  }

  async describeTransfer(unsignedTxSet: string): Promise<TransferDescription> {
    const result = await this.rpc.call<{
      desc: Array<{
        tx_hash?: string;
        amount_in?: number;
        amount_out?: number;
        fee?: number;
        recipients?: Array<{ address: string; amount: number }>;
      }>;
    }>('describe_transfer', { unsigned_txset: unsignedTxSet });

    const entries = result.desc ?? [];
    const destinations: Destination[] = [];
    let amount = 0n;
    let fee = 0n;
    const txHashes: string[] = [];
    for (const entry of entries) {
      if (entry.tx_hash) txHashes.push(entry.tx_hash);
      fee += atomic(entry.fee ?? 0, 'fee');
      for (const recipient of entry.recipients ?? []) {
        const value = atomic(recipient.amount, 'recipient amount');
        destinations.push({ address: recipient.address, amount: value });
        amount += value;
      }
    }
    return { txHashes, amount, fee, destinations, unsigned: true };
  }

  async transferByTxid(txid: string): Promise<{
    state: string;
    height: number;
    confirmations: number;
    amount: Atomic;
    fee: Atomic;
  } | null> {
    try {
      const result = await this.rpc.call<{
        transfer: { state?: string; height?: number; confirmations?: number; amount?: number; fee?: number };
      }>('get_transfer_by_txid', { txid });
      const transfer = result.transfer ?? {};
      return {
        state: transfer.state ?? 'unknown',
        height: transfer.height ?? 0,
        confirmations: transfer.confirmations ?? 0,
        amount: atomic(transfer.amount ?? 0, 'amount'),
        fee: atomic(transfer.fee ?? 0, 'fee'),
      };
    } catch (error) {
      // Verified against beldex-wallet-rpc v7.0.4 (testnet): an unknown txid
      // returns code -8 "Transaction not found.", not -1. Keep -1 for older
      // builds and for the message-only case, but treat both as "not seen".
      const code = (error as { code?: number }).code;
      const message = String((error as { message?: string }).message ?? '');
      if (code === -8 || code === -1 || /transaction not found/i.test(message)) return null;
      throw error;
    }
  }
}

export interface ChainInfo {
  height: number;
  targetHeight: number;
  synced: boolean;
  testnet: boolean;
}

export interface ChainTransaction {
  txHash: string;
  height: number;
  inPool: boolean;
  /** Absent when the daemon does not know the transaction at all. */
  known: boolean;
}

export class DaemonRpc {
  constructor(readonly rpc: JsonRpcClient) {}

  static from(endpoint: RpcEndpoint, fetchImpl?: typeof fetch): DaemonRpc {
    return new DaemonRpc(new JsonRpcClient(endpoint, fetchImpl));
  }

  async info(): Promise<ChainInfo> {
    // v7.0.4 answers get_info with mainnet/nettype, not a testnet boolean.
    const result = await this.rpc.call<{
      height: number;
      target_height?: number;
      synchronized?: boolean;
      mainnet?: boolean;
      testnet?: boolean;
      nettype?: string;
      status?: string;
    }>('get_info');
    const testnet =
      typeof result.testnet === 'boolean'
        ? result.testnet
        : result.nettype !== undefined
          ? result.nettype === 'testnet'
          : result.mainnet === false;
    return {
      height: result.height,
      targetHeight: result.target_height ?? result.height,
      synced: result.synchronized ?? result.status === 'OK',
      testnet,
    };
  }

  /**
   * The daemon's per-byte rate, normalised by magnitude (see normaliseRate) so
   * that both magnitudes v7.0.4 is known to answer are read as the same rate.
   */
  async feeQuote(graceBlocks = 10): Promise<{ perByte: Atomic; quantizationMask: number }> {
    const result = await this.rpc.call<{
      fee_per_byte?: number | string;
      quantization_mask?: number;
      fee?: number | string;
      estimated_base_fee?: number | string;
    }>('get_fee_estimate', { grace_blocks: graceBlocks });
    const raw = result.fee_per_byte ?? result.fee ?? result.estimated_base_fee ?? 0;
    return {
      perByte: normaliseRate(feePerByte(raw)),
      quantizationMask: result.quantization_mask ?? 1,
    };
  }

  /**
   * Total fee estimate for a transaction of `txBytes` bytes, rounded down to the
   * daemon's quantization quantum. Without a byte count this returns the
   * per-byte rate, because the daemon never quotes a total.
   */
  async feeEstimate(graceBlocks = 10, txBytes?: number): Promise<Atomic> {
    const quote = await this.feeQuote(graceBlocks);
    if (txBytes === undefined) return quote.perByte;
    const quantum = BigInt(Math.max(1, Math.trunc(quote.quantizationMask)));
    const total = quote.perByte * BigInt(Math.max(0, Math.trunc(txBytes)));
    return (total / quantum) * quantum;
  }

  /**
   * Reports chain and pool state for a set of txids. `get_transactions` omits
   * unknown hashes from `txs` and lists them under `missed_tx`, but in-pool
   * transactions come back with height 0, so the pool is queried separately.
   */
  async transactions(txHashes: string[]): Promise<ChainTransaction[]> {
    if (txHashes.length === 0) return [];
    const [onChain, pool] = await Promise.all([
      this.rpc.call<{ txs: Array<{ tx_hash: string; block_height?: number }> }>('get_transactions', {
        txs_hashes: txHashes,
        decode_as_json: false,
      }),
      this.rpc.call<{ tx_hashes: string[] }>('get_transaction_pool_hashes'),
    ]);
    const poolHashes = new Set(pool.tx_hashes ?? []);
    const known = new Map<string, number>();
    for (const tx of onChain.txs ?? []) known.set(tx.tx_hash.toLowerCase(), tx.block_height ?? 0);

    return txHashes.map((hash) => {
      const key = hash.toLowerCase();
      const height = known.get(key);
      const inPool = poolHashes.has(key);
      return {
        txHash: hash,
        height: height ?? 0,
        inPool,
        known: height !== undefined || inPool,
      };
    });
  }

  async broadcast(txAsHex: string): Promise<{ status: string; reason?: string }> {
    return this.rpc.call('send_raw_transaction', { tx_as_hex: txAsHex });
  }
}
