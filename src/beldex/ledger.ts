// src/beldex/ledger.ts
// Transaction hash recording. Every submission attempt that reaches a daemon
// leaves a line here, which is what makes "did we already broadcast this?"
// answerable without a wallet.

import { appendFile } from 'node:fs/promises';

export interface LedgerEntry {
  at: number;
  status: 'broadcast' | 'already-known' | 'rejected';
  txHashes: string[];
  amount: string;
  fee: string;
  destinations: Array<{ address: string; amount: string }>;
  approvedBy: string;
  approvedAt: number;
  relay: 'daemon' | 'wallet';
  reason?: string;
}

export interface Ledger {
  append(entry: LedgerEntry): Promise<void>;
}

export class FileLedger implements Ledger {
  constructor(private readonly path: string) {}

  async append(entry: LedgerEntry): Promise<void> {
    await appendFile(this.path, `${JSON.stringify(entry)}\n`, 'utf8');
  }
}

export class MemoryLedger implements Ledger {
  readonly entries: LedgerEntry[] = [];

  async append(entry: LedgerEntry): Promise<void> {
    this.entries.push(entry);
  }
}
