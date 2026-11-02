// src/beldex/monitor.ts
// Confirmation monitoring. Polls the daemon for a recorded hash and reports
// confirmations from the block height, never from pool membership.

import type { DaemonRpc } from './clients';

export interface MonitorOptions {
  /** Confirmations required before the transfer is treated as settled. */
  confirmations?: number;
  intervalMs?: number;
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export type MonitorResult =
  | { state: 'confirmed'; height: number; confirmations: number }
  | { state: 'pending'; confirmations: number }
  | { state: 'unknown' };

export class MonitorTimeout extends Error {
  readonly txid: string;
  readonly confirmations: number;

  constructor(txid: string, confirmations: number) {
    super(`transaction ${txid} reached ${confirmations} confirmations before the monitor timed out`);
    this.name = 'MonitorTimeout';
    this.txid = txid;
    this.confirmations = confirmations;
  }
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function checkConfirmations(
  daemon: DaemonRpc,
  txid: string,
  required = 1,
): Promise<MonitorResult> {
  const [state] = await daemon.transactions([txid]);
  if (!state || !state.known) return { state: 'unknown' };
  if (state.inPool || state.height <= 0) return { state: 'pending', confirmations: 0 };

  const chain = await daemon.info();
  // A transaction in the tip block has one confirmation.
  const confirmations = Math.max(1, chain.height - state.height + 1);
  if (confirmations >= required) return { state: 'confirmed', height: state.height, confirmations };
  return { state: 'pending', confirmations };
}

export async function waitForConfirmations(
  daemon: DaemonRpc,
  txid: string,
  options: MonitorOptions = {},
): Promise<MonitorResult> {
  const required = options.confirmations ?? 1;
  const interval = options.intervalMs ?? 10_000;
  const timeout = options.timeoutMs ?? 30 * 60_000;
  const sleep = options.sleep ?? defaultSleep;

  const deadline = Date.now() + timeout;
  let last: MonitorResult = { state: 'unknown' };
  do {
    last = await checkConfirmations(daemon, txid, required);
    if (last.state === 'confirmed') return last;
    if (Date.now() + interval > deadline) break;
    await sleep(interval);
  } while (Date.now() < deadline);

  if (last.state === 'pending' && last.confirmations > 0) {
    throw new MonitorTimeout(txid, last.confirmations);
  }
  return last;
}
