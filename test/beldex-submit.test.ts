// test/beldex-submit.test.ts
// Submitter behaviour: approval gate, duplicate detection, fee and staleness
// checks, invalid transaction replies, retry safety.

import { describe, it, expect } from 'vitest';
import { submitPackage, SubmitError } from '../src/beldex/submit';
import { recordApproval, type SpendApproval } from '../src/beldex/approval';
import { MemoryLedger } from '../src/beldex/ledger';
import { RpcError, RpcTransportError } from '../src/beldex/rpc';
import type { ChainInfo, ChainTransaction, DaemonRpc } from '../src/beldex/clients';
import type { SignedPackage } from '../src/beldex/package';

const ADDRESS = 'bdx7testaddress';
const TXID = 'f'.repeat(64);

const pkg: SignedPackage = {
  signedTxSet: undefined,
  rawTxHex: 'deadbeef',
  txHashes: [TXID],
  amount: 1_000_000n,
  fee: 400_000n,
  destinations: [{ address: ADDRESS, amount: 1_000_000n }],
  builtAtHeight: 1_000,
  createdAt: 1_700_000_000_000,
};

function approval(overrides: Partial<SpendApproval> = {}): SpendApproval {
  return {
    ...recordApproval({ destinations: pkg.destinations, amount: pkg.amount, fee: pkg.fee }, 'operator'),
    ...overrides,
  };
}

interface Fake {
  daemon: DaemonRpc;
  broadcasts: number;
  calls: string[];
}

function fakeDaemon(config: {
  info?: Partial<ChainInfo>;
  estimate?: bigint;
  known?: ChainTransaction[];
  broadcast?: (attempt: number) => { status: string; reason?: string };
  onBroadcast?: (attempt: number) => ChainTransaction[] | void;
} = {}): Fake {
  const state = { broadcasts: 0, calls: [] as string[], known: config.known ?? [] };
  const daemon = {
    info: async (): Promise<ChainInfo> => ({
      height: 1_100,
      targetHeight: 1_100,
      synced: true,
      testnet: true,
      ...config.info,
    }),
    feeEstimate: async () => config.estimate ?? 400_000n,
    transactions: async (hashes: string[]): Promise<ChainTransaction[]> => {
      state.calls.push('transactions');
      return hashes.map(
        (hash) => state.known.find((entry) => entry.txHash === hash) ?? { txHash: hash, height: 0, inPool: false, known: false },
      );
    },
    broadcast: async () => {
      state.calls.push('broadcast');
      state.broadcasts += 1;
      const updated = config.onBroadcast?.(state.broadcasts);
      if (updated) state.known = updated;
      return config.broadcast?.(state.broadcasts) ?? { status: 'OK' };
    },
  } as unknown as DaemonRpc;
  return {
    daemon,
    get broadcasts() {
      return state.broadcasts;
    },
    get calls() {
      return state.calls;
    },
  } as Fake;
}

describe('submitPackage', () => {
  it('broadcasts an approved package and records the hash', async () => {
    const fake = fakeDaemon();
    const ledger = new MemoryLedger();
    const outcome = await submitPackage(pkg, fake.daemon, { approval: approval(), relay: 'daemon', ledger });

    expect(outcome.status).toBe('broadcast');
    expect(outcome.txHashes).toEqual([TXID]);
    expect(fake.broadcasts).toBe(1);
    expect(ledger.entries).toHaveLength(1);
    expect(ledger.entries[0]).toMatchObject({ status: 'broadcast', txHashes: [TXID], relay: 'daemon' });
  });

  it('refuses without an approval and never calls the daemon', async () => {
    const fake = fakeDaemon();
    await expect(
      submitPackage(pkg, fake.daemon, { approval: undefined as unknown as SpendApproval, relay: 'daemon', ledger: new MemoryLedger() }),
    ).rejects.toThrow(/no spend approval/);
    expect(fake.calls).toEqual([]);
  });

  it('refuses when the approved destination differs from the package', async () => {
    const fake = fakeDaemon();
    const wrong = approval({ destinations: [{ address: 'bdx7other', amount: 1_000_000n }] });
    await expect(submitPackage(pkg, fake.daemon, { approval: wrong, relay: 'daemon', ledger: new MemoryLedger() })).rejects.toThrow(
      /destinations do not match/,
    );
    expect(fake.broadcasts).toBe(0);
  });

  it('refuses when the approved fee differs from the package', async () => {
    const fake = fakeDaemon();
    await expect(
      submitPackage(pkg, fake.daemon, { approval: approval({ fee: 1n }), relay: 'daemon', ledger: new MemoryLedger() }),
    ).rejects.toThrow(/approved fee/);
    expect(fake.broadcasts).toBe(0);
  });

  it('refuses a mainnet daemon unless explicitly allowed', async () => {
    const fake = fakeDaemon({ info: { testnet: false } });
    await expect(
      submitPackage(pkg, fake.daemon, { approval: approval(), relay: 'daemon', ledger: new MemoryLedger() }),
    ).rejects.toThrow(/only spends testnet/);
    expect(fake.broadcasts).toBe(0);
  });

  it('rejects a fee below the daemon estimate floor', async () => {
    const fake = fakeDaemon({ estimate: 10_000_000n });
    const error = await submitPackage(pkg, fake.daemon, { approval: approval(), relay: 'daemon', ledger: new MemoryLedger() }).catch(
      (e) => e as SubmitError,
    );
    expect(error.reason).toBe('fee_too_low');
    expect(fake.broadcasts).toBe(0);
  });

  it('rejects a package that sat on the shelf too long', async () => {
    const fake = fakeDaemon({ info: { height: 5_000, targetHeight: 5_000 } });
    const error = await submitPackage(pkg, fake.daemon, { approval: approval(), relay: 'daemon', ledger: new MemoryLedger() }).catch(
      (e) => e as SubmitError,
    );
    expect(error.reason).toBe('stale');
    expect(fake.broadcasts).toBe(0);
  });

  it('treats a hash the chain already knows as a duplicate without broadcasting', async () => {
    const fake = fakeDaemon({ known: [{ txHash: TXID, height: 1_050, inPool: false, known: true }] });
    const ledger = new MemoryLedger();
    const outcome = await submitPackage(pkg, fake.daemon, { approval: approval(), relay: 'daemon', ledger });

    expect(outcome.status).toBe('already-known');
    expect(fake.broadcasts).toBe(0);
    expect(ledger.entries[0].status).toBe('already-known');
  });

  it('treats an "already exists" daemon reply as a duplicate', async () => {
    const fake = fakeDaemon({ broadcast: () => ({ status: 'Failed', reason: 'tx already exists in pool' }) });
    const outcome = await submitPackage(pkg, fake.daemon, { approval: approval(), relay: 'daemon', ledger: new MemoryLedger() });
    expect(outcome.status).toBe('already-known');
    expect(fake.broadcasts).toBe(1);
  });

  it('records a rejected broadcast when the daemon will not parse the transaction', async () => {
    const fake = fakeDaemon({ broadcast: () => ({ status: 'Failed', reason: 'Failed to parse transaction' }) });
    const ledger = new MemoryLedger();
    const error = await submitPackage(pkg, fake.daemon, { approval: approval(), relay: 'daemon', ledger }).catch((e) => e as SubmitError);

    expect(error).toBeInstanceOf(SubmitError);
    expect(error.reason).toBe('rejected');
    expect(ledger.entries[0]).toMatchObject({ status: 'rejected', reason: 'Failed to parse transaction' });
  });

  it('surfaces a JSON-RPC error and does not retry it', async () => {
    const daemon = {
      info: async () => ({ height: 1_100, targetHeight: 1_100, synced: true, testnet: true }),
      feeEstimate: async () => 0n,
      transactions: async (hashes: string[]) => hashes.map((hash) => ({ txHash: hash, height: 0, inPool: false, known: false })),
      broadcast: async () => {
        throw new RpcError('send_raw_transaction', -7, 'invalid transaction');
      },
    } as unknown as DaemonRpc;
    const error = await submitPackage(pkg, daemon, { approval: approval(), relay: 'daemon', ledger: new MemoryLedger() }).catch(
      (e) => e as SubmitError,
    );
    expect(error.reason).toBe('rpc_error');
  });

  it('retries a timeout, then confirms the hash appeared instead of re-broadcasting', async () => {
    let attempt = 0;
    const daemon = {
      info: async () => ({ height: 1_100, targetHeight: 1_100, synced: true, testnet: true }),
      feeEstimate: async () => 0n,
      transactions: async (hashes: string[]) => {
        attempt += 1;
        // First check: unknown. Second check (after the timeout): in the pool.
        const known = attempt > 1;
        return hashes.map((hash) => ({ txHash: hash, height: 0, inPool: known, known }));
      },
      broadcast: async () => {
        throw new RpcTransportError('timeout', 'send_raw_transaction timed out');
      },
    } as unknown as DaemonRpc;

    const ledger = new MemoryLedger();
    const outcome = await submitPackage(pkg, daemon, { approval: approval(), relay: 'daemon', ledger });
    expect(outcome.status).toBe('already-known');
    expect(attempt).toBe(2);
    expect(ledger.entries[0].status).toBe('already-known');
  });

  it('reports a timeout when no attempt got a definitive answer', async () => {
    const daemon = {
      info: async () => ({ height: 1_100, targetHeight: 1_100, synced: true, testnet: true }),
      feeEstimate: async () => 0n,
      transactions: async (hashes: string[]) => hashes.map((hash) => ({ txHash: hash, height: 0, inPool: false, known: false })),
      broadcast: async () => {
        throw new RpcTransportError('timeout', 'send_raw_transaction timed out');
      },
    } as unknown as DaemonRpc;

    const error = await submitPackage(pkg, daemon, {
      approval: approval(),
      relay: 'daemon',
      ledger: new MemoryLedger(),
      maxAttempts: 2,
    }).catch((e) => e as SubmitError);
    expect(error.reason).toBe('timed_out');
  });

  it('requires raw hex for the daemon relay', async () => {
    const fake = fakeDaemon();
    const error = await submitPackage(
      { ...pkg, rawTxHex: undefined, signedTxSet: 'deadbeef' },
      fake.daemon,
      { approval: approval(), relay: 'daemon', ledger: new MemoryLedger() },
    ).catch((e) => e as SubmitError);
    expect(error.reason).toBe('missing_raw_tx');
  });
});
