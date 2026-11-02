// src/beldex/build.ts
// Transaction construction. This is the only component that talks to a wallet
// with a network view of the chain, and it asks that wallet not to relay.

import type { DaemonRpc, Destination, WalletRpc } from './clients';

export interface UnsignedTransfer {
  /** Unsigned transaction set, hex, still local to the laptop. */
  txSetHex: string;
  amount: bigint;
  fee: bigint;
  destinations: Destination[];
  /** Chain height the wallet built against; used later to spot stale packages. */
  builtAtHeight: number;
  createdAt: number;
}

export class BuildError extends Error {
  readonly reason: string;

  constructor(reason: string, message: string) {
    super(message);
    this.name = 'BuildError';
    this.reason = reason;
  }
}

/**
 * Builds an unsigned transaction. `describe_transfer` is the authority on fee
 * and recipients: the values shown to the approver come from the wallet's own
 * decoding of what it just built, not from the request.
 */
export async function buildUnsignedTransfer(
  wallet: WalletRpc,
  daemon: DaemonRpc,
  destinations: Destination[],
  options: { accountIndex?: number; priority?: number; now?: () => number } = {},
): Promise<UnsignedTransfer> {
  if (destinations.length === 0) throw new BuildError('no_destinations', 'at least one destination is required');

  const chain = await daemon.info();
  if (!chain.synced) {
    throw new BuildError('chain_unsynced', `daemon is not synced (height ${chain.height}, target ${chain.targetHeight})`);
  }

  const transfer = await wallet.transfer(destinations, {
    accountIndex: options.accountIndex,
    doNotRelay: true,
    priority: options.priority,
  });
  if (!transfer.unsignedTxSet) {
    throw new BuildError('not_unsigned', 'wallet returned no unsigned transaction set; check that it is not relaying');
  }

  const described = await wallet.describeTransfer(transfer.unsignedTxSet);
  if (described.destinations.length === 0) {
    throw new BuildError('not_describable', 'wallet could not describe the transaction it just built');
  }

  return {
    txSetHex: transfer.unsignedTxSet,
    amount: described.amount,
    fee: described.fee,
    destinations: described.destinations,
    builtAtHeight: chain.height,
    createdAt: (options.now ?? Date.now)(),
  };
}
