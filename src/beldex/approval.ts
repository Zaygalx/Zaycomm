// src/beldex/approval.ts
// The spend approval gate.
//
// The pipeline never broadcasts on its own authority. A submission carries an
// approval record, and the values in that record must match the package being
// submitted exactly. Anything else is refused before the daemon is contacted.

import type { Destination } from './clients';

export interface SpendApproval {
  destinations: Destination[];
  amount: bigint;
  fee: bigint;
  /** Who approved: free text, recorded in the ledger. */
  approvedBy: string;
  approvedAt: number;
}

export interface SpendRequest {
  destinations: Destination[];
  amount: bigint;
  fee: bigint;
}

export class ApprovalError extends Error {
  readonly reason: 'missing' | 'destination_mismatch' | 'amount_mismatch' | 'fee_mismatch';

  constructor(reason: ApprovalError['reason'], message: string) {
    super(message);
    this.name = 'ApprovalError';
    this.reason = reason;
  }
}

function normalise(destinations: Destination[]): string {
  return destinations
    .map((destination) => `${destination.address}:${destination.amount.toString()}`)
    .sort()
    .join('|');
}

export function assertApproved(request: SpendRequest, approval: SpendApproval | undefined): SpendApproval {
  if (!approval) {
    throw new ApprovalError('missing', 'no spend approval supplied; refusing to broadcast');
  }
  if (normalise(request.destinations) !== normalise(approval.destinations)) {
    throw new ApprovalError('destination_mismatch', 'approved destinations do not match the transaction');
  }
  if (request.amount !== approval.amount) {
    throw new ApprovalError('amount_mismatch', `approved amount ${approval.amount} != transaction amount ${request.amount}`);
  }
  if (request.fee !== approval.fee) {
    throw new ApprovalError('fee_mismatch', `approved fee ${approval.fee} != transaction fee ${request.fee}`);
  }
  return approval;
}

/** Builds the record an operator signs off on, so the numbers shown are the numbers checked. */
export function recordApproval(request: SpendRequest, approvedBy: string, now = Date.now()): SpendApproval {
  return {
    destinations: request.destinations.map((destination) => ({ ...destination })),
    amount: request.amount,
    fee: request.fee,
    approvedBy,
    approvedAt: now,
  };
}
