// src/beldex/submit.ts
// Submitting a signed package.
//
// Two relay routes exist because two different machines can submit:
//   daemon: broadcast raw hex through a beldexd any device can reach
//   wallet: hand the transaction set back to the laptop's wallet
//
// Rules this file enforces: approval must match the package, testnet only
// unless explicitly overridden, never trust a "success" reply as confirmation,
// and never retry a transaction whose hash the chain already knows.

import type { DaemonRpc, WalletRpc } from './clients';
import { RpcError, isRetryable } from './rpc';
import type { SignedPackage } from './package';
import { assertApproved, type SpendApproval } from './approval';
import type { Ledger } from './ledger';

export type Relay = 'daemon' | 'wallet';

export interface SubmitOptions {
  approval: SpendApproval;
  relay: Relay;
  ledger: Ledger;
  /** Mainnet is refused unless this is set true. */
  allowMainnet?: boolean;
  /** How far behind the build height a package may be before it counts as stale. */
  maxAgeBlocks?: number;
  /** Tolerated shortfall against the daemon's own fee estimate, in basis points. */
  feeToleranceBps?: number;
  maxAttempts?: number;
  now?: () => number;
}

export type SubmitStatus = 'broadcast' | 'already-known' | 'rejected';

export interface SubmitOutcome {
  status: SubmitStatus;
  txHashes: string[];
  /** Daemon's own words when it refused. */
  reason?: string;
  attempts: number;
}

export class SubmitError extends Error {
  readonly reason: string;
  readonly cause?: unknown;

  constructor(reason: string, message: string, cause?: unknown) {
    super(message);
    this.name = 'SubmitError';
    this.reason = reason;
    this.cause = cause;
  }
}

const DEFAULT_MAX_AGE_BLOCKS = 720;
const DEFAULT_FEE_TOLERANCE_BPS = 2_000;
const DEFAULT_MAX_ATTEMPTS = 3;

function isDuplicateReply(reason: string): boolean {
  return /already (in the pool|exists)|duplicate|tx already exists/i.test(reason);
}

export async function submitPackage(
  pkg: SignedPackage,
  daemon: DaemonRpc,
  options: SubmitOptions,
  wallet?: WalletRpc,
): Promise<SubmitOutcome> {
  // Approval first: nothing touches the network until the numbers match.
  assertApproved(
    { destinations: pkg.destinations, amount: pkg.amount, fee: pkg.fee },
    options.approval,
  );

  const now = options.now ?? Date.now;
  const maxAgeBlocks = options.maxAgeBlocks ?? DEFAULT_MAX_AGE_BLOCKS;
  const tolerance = options.feeToleranceBps ?? DEFAULT_FEE_TOLERANCE_BPS;
  const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;

  const record = async (status: SubmitStatus, reason?: string): Promise<void> => {
    await options.ledger.append({
      at: now(),
      status,
      txHashes: pkg.txHashes,
      amount: pkg.amount.toString(),
      fee: pkg.fee.toString(),
      destinations: pkg.destinations.map((destination) => ({
        address: destination.address,
        amount: destination.amount.toString(),
      })),
      approvedBy: options.approval.approvedBy,
      approvedAt: options.approval.approvedAt,
      relay: options.relay,
      ...(reason === undefined ? {} : { reason }),
    });
  };

  const chain = await daemon.info();
  if (chain.testnet === false && options.allowMainnet !== true) {
    throw new SubmitError('mainnet_refused', 'daemon reports mainnet; this pipeline only spends testnet funds');
  }
  if (!chain.synced) {
    throw new SubmitError('chain_unsynced', `daemon is not synced (height ${chain.height}, target ${chain.targetHeight})`);
  }
  if (chain.height - pkg.builtAtHeight > maxAgeBlocks) {
    throw new SubmitError(
      'stale',
      `package was built at height ${pkg.builtAtHeight}, chain is at ${chain.height} (limit ${maxAgeBlocks} blocks)`,
    );
  }

  // Fee assumption: the daemon's estimate is the only external opinion we have
  // before spending, so a fee far below it is treated as a bug, not a bargain.
  // The daemon quotes a per-byte rate, so the estimate only means something
  // once it is scaled to the bytes being relayed. A wallet-relayed package
  // without raw hex has no byte count here; the wallet computed its own fee and
  // that is checked against the approval instead.
  if (pkg.fee <= 0n) {
    throw new SubmitError('fee_too_low', 'package carries a zero fee');
  }
  const txBytes = pkg.rawTxHex === undefined ? undefined : Math.ceil(pkg.rawTxHex.length / 2);
  if (txBytes !== undefined) {
    const estimate = await daemon.feeEstimate(10, txBytes);
    const floor = (estimate * BigInt(10_000 - tolerance)) / 10_000n;
    if (pkg.fee < floor) {
      throw new SubmitError(
        'fee_too_low',
        `fee ${pkg.fee} is below the daemon estimate floor ${floor} for ${txBytes} bytes (estimate ${estimate})`,
      );
    }
  }

  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    // Re-check the chain before every attempt: a retry after a timeout may be
    // repeating a broadcast that already landed.
    const states = await daemon.transactions(pkg.txHashes);
    const known = states.filter((state) => state.known);
    if (known.length > 0) {
      const reason = `already known to the daemon: ${known.map((state) => state.txHash).join(',')}`;
      await record('already-known', reason);
      return { status: 'already-known', txHashes: pkg.txHashes, reason, attempts: attempt };
    }

    try {
      if (options.relay === 'daemon') {
        if (!pkg.rawTxHex) {
          throw new SubmitError('missing_raw_tx', 'daemon relay needs rawTxHex; rebuild the package with exportRaw');
        }
        const reply = await daemon.broadcast(pkg.rawTxHex);
        if (reply.status !== 'OK') {
          const reason = reply.reason ?? 'daemon returned a non-OK status';
          if (isDuplicateReply(reason)) {
            await record('already-known', reason);
            return { status: 'already-known', txHashes: pkg.txHashes, reason, attempts: attempt };
          }
          await record('rejected', reason);
          throw new SubmitError('rejected', reason);
        }
      } else {
        if (!wallet || !pkg.signedTxSet) {
          throw new SubmitError('missing_signed_set', 'wallet relay needs a wallet and a signed transaction set');
        }
        const reply = await wallet.submitTransfer(pkg.signedTxSet);
        const missing = pkg.txHashes.filter((hash) => !reply.txHashes.includes(hash));
        if (missing.length > 0) {
          const reason = `wallet submitted without returning expected hashes: ${missing.join(',')}`;
          await record('rejected', reason);
          throw new SubmitError('hash_mismatch', reason);
        }
      }

      // A successful RPC response is not a confirmation; the caller must still
      // watch the chain. The ledger records the hash so that watch can resume.
      await record('broadcast');
      return { status: 'broadcast', txHashes: pkg.txHashes, attempts: attempt };
    } catch (error) {
      if (error instanceof SubmitError) throw error;
      if (error instanceof RpcError) {
        const reason = error.message;
        if (isDuplicateReply(reason)) {
          await record('already-known', reason);
          return { status: 'already-known', txHashes: pkg.txHashes, reason, attempts: attempt };
        }
        await record('rejected', reason);
        throw new SubmitError('rpc_error', reason, error);
      }
      if (!isRetryable(error)) throw error;
      lastError = error;
    }
  }

  throw new SubmitError(
    'timed_out',
    `no definitive daemon answer after ${maxAttempts} attempts; re-run before rebuilding the transaction`,
    lastError,
  );
}
