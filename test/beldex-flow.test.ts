// test/beldex-flow.test.ts
// The component seams: construction, offline signing, envelope, monitoring.

import { describe, it, expect } from 'vitest';
import { buildUnsignedTransfer, buildSignedTransfer, BuildError } from '../src/beldex/build';
import { signOffline, signAndSeal, SignError, assertLocalWallet } from '../src/beldex/sign';
import { openPackage } from '../src/beldex/package';
import { checkConfirmations, waitForConfirmations, MonitorTimeout } from '../src/beldex/monitor';
import { DaemonRpc, WalletRpc, type ChainTransaction } from '../src/beldex/clients';
import { RpcError } from '../src/beldex/rpc';
import type { Destination } from '../src/beldex/clients';

const ADDRESS = 'bdx7testaddress';
const destinations: Destination[] = [{ address: ADDRESS, amount: 2_000_000n }];

function fakeWallet(overrides: Partial<Record<'transfer' | 'describe' | 'sign', unknown>> = {}): WalletRpc {
  return {
    rpc: { url: 'http://127.0.0.1:29083/json_rpc', call: async () => undefined },
    transfer: async () =>
      overrides.transfer ?? {
        txHash: '',
        amount: 2_000_000n,
        fee: 300_000n,
        unsignedTxSet: 'aabbccdd',
      },
    describeTransfer: async () =>
      overrides.describe ?? {
        txHashes: [],
        amount: 2_000_000n,
        fee: 300_000n,
        destinations,
        unsigned: true,
      },
    signTransfer: async () => overrides.sign ?? { signedTxSet: 'deadbeef', txHashes: ['a'.repeat(64)], isRaw: false },
  } as unknown as WalletRpc;
}

function fakeDaemon(config: { synced?: boolean; height?: number } = {}): DaemonRpc {
  return {
    info: async () => ({
      height: config.height ?? 1_200,
      targetHeight: config.height ?? 1_200,
      synced: config.synced ?? true,
      testnet: true,
    }),
  } as unknown as DaemonRpc;
}

describe('transaction construction', () => {
  it('uses the wallet description, not the request, for fee and recipients', async () => {
    const unsigned = await buildUnsignedTransfer(fakeWallet(), fakeDaemon(), destinations, { now: () => 42 });
    expect(unsigned).toEqual({
      txSetHex: 'aabbccdd',
      amount: 2_000_000n,
      fee: 300_000n,
      destinations,
      builtAtHeight: 1_200,
      createdAt: 42,
    });
  });

  it('refuses to build against an unsynced daemon', async () => {
    await expect(buildUnsignedTransfer(fakeWallet(), fakeDaemon({ synced: false }), destinations)).rejects.toMatchObject({
      reason: 'chain_unsynced',
    });
  });

  it('refuses a wallet that relayed instead of handing back an unsigned set', async () => {
    const wallet = fakeWallet({
      transfer: { txHash: 'a'.repeat(64), amount: 2_000_000n, fee: 300_000n, txBlob: 'relayed' },
    });
    await expect(buildUnsignedTransfer(wallet, fakeDaemon(), destinations)).rejects.toMatchObject({
      reason: 'not_unsigned',
    });
  });
});

describe('offline signing', () => {
  it('refuses a wallet endpoint that is not on this machine', () => {
    expect(() => assertLocalWallet('http://10.0.0.5:29083/json_rpc')).toThrow(SignError);
    expect(() => assertLocalWallet('http://127.0.0.1:29083/json_rpc')).not.toThrow();
    expect(() => assertLocalWallet('http://localhost:29083/json_rpc')).not.toThrow();
  });

  it('seals a signed package bound to the built transaction', async () => {
    const unsigned = await buildUnsignedTransfer(fakeWallet(), fakeDaemon(), destinations, { now: () => 7 });
    const { bytes, signed } = await signAndSeal(fakeWallet(), unsigned, { now: () => 8 });

    expect(signed.fee).toBe(300_000n);
    const opened = openPackage(bytes);
    expect(opened.txHashes).toEqual(['a'.repeat(64)]);
    expect(opened.destinations).toEqual(destinations);
    expect(opened.createdAt).toBe(8);
  });

  it('carries raw hex when the wallet exported it', async () => {
    const unsigned = await buildUnsignedTransfer(fakeWallet(), fakeDaemon(), destinations);
    const signed = await signOffline(fakeWallet({ sign: { signedTxSet: 'cafe', txHashes: ['b'.repeat(64)], isRaw: true } }), unsigned, {
      exportRaw: true,
    });
    expect(signed.rawTxHex).toBe('cafe');
    expect(signed.signedTxSet).toBeUndefined();
  });

  it('refuses a signature with no hash to watch', async () => {
    const unsigned = await buildUnsignedTransfer(fakeWallet(), fakeDaemon(), destinations);
    await expect(
      signOffline(fakeWallet({ sign: { signedTxSet: 'cafe', txHashes: [], isRaw: false } }), unsigned),
    ).rejects.toMatchObject({ reason: 'no_signature' });
  });
});

describe('confirmation monitoring', () => {
  function chainDaemon(states: ChainTransaction[], height = 1_300): DaemonRpc {
    return {
      info: async () => ({ height, targetHeight: height, synced: true, testnet: true }),
      transactions: async () => {
        const next = states.length > 1 ? states.shift() : states[0];
        return [{ txHash: 'a'.repeat(64), height: 0, inPool: false, known: false, ...next }];
      },
    } as unknown as DaemonRpc;
  }

  it('reports unknown for a hash the daemon has never seen', async () => {
    const daemon = chainDaemon([{ txHash: 'a'.repeat(64), height: 0, inPool: false, known: false }]);
    await expect(checkConfirmations(daemon, 'a'.repeat(64))).resolves.toEqual({ state: 'unknown' });
  });

  it('reports pending while the transaction is only in the pool', async () => {
    const daemon = chainDaemon([{ txHash: 'a'.repeat(64), height: 0, inPool: true, known: true }]);
    await expect(checkConfirmations(daemon, 'a'.repeat(64))).resolves.toEqual({ state: 'pending', confirmations: 0 });
  });

  it('counts confirmations from block height, and the tip block counts as one', async () => {
    const atTip = chainDaemon([{ txHash: 'a'.repeat(64), height: 1_300, inPool: false, known: true }], 1_300);
    await expect(checkConfirmations(atTip, 'a'.repeat(64), 1)).resolves.toEqual({
      state: 'confirmed',
      height: 1_300,
      confirmations: 1,
    });

    const deep = chainDaemon([{ txHash: 'a'.repeat(64), height: 1_290, inPool: false, known: true }], 1_300);
    await expect(checkConfirmations(deep, 'a'.repeat(64), 10)).resolves.toEqual({
      state: 'confirmed',
      height: 1_290,
      confirmations: 11,
    });

    const shallow = chainDaemon([{ txHash: 'a'.repeat(64), height: 1_299, inPool: false, known: true }], 1_300);
    await expect(checkConfirmations(shallow, 'a'.repeat(64), 5)).resolves.toEqual({ state: 'pending', confirmations: 2 });
  });

  it('waits through pool time and stops at the required depth', async () => {
    const states: ChainTransaction[] = [
      { txHash: 'a'.repeat(64), height: 0, inPool: true, known: true },
      { txHash: 'a'.repeat(64), height: 0, inPool: true, known: true },
      { txHash: 'a'.repeat(64), height: 1_299, inPool: false, known: true },
    ];
    let sleeps = 0;
    const result = await waitForConfirmations(chainDaemon(states, 1_300), 'a'.repeat(64), {
      confirmations: 2,
      sleep: async () => {
        sleeps += 1;
      },
    });
    expect(result).toEqual({ state: 'confirmed', height: 1_299, confirmations: 2 });
    expect(sleeps).toBe(2);
  });

  it('throws a monitor timeout when depth is reached too slowly', async () => {
    const daemon = {
      info: async () => ({ height: 1_300, targetHeight: 1_300, synced: true, testnet: true }),
      transactions: async () => [{ txHash: 'a'.repeat(64), height: 1_299, inPool: false, known: true }],
    } as unknown as DaemonRpc;

    await expect(
      waitForConfirmations(daemon, 'a'.repeat(64), {
        confirmations: 5,
        timeoutMs: 10,
        intervalMs: 5,
        sleep: async () => {
          await new Promise((resolve) => setTimeout(resolve, 20));
        },
      }),
    ).rejects.toBeInstanceOf(MonitorTimeout);
  });
});

describe('wallet RPC error mapping', () => {
  it('returns null for a txid the wallet has not seen', async () => {
    const wallet = new WalletRpc({
      call: async () => {
        throw new RpcError('get_transfer_by_txid', -1, 'not found');
      },
    } as never);
    await expect(wallet.transferByTxid('c'.repeat(64))).resolves.toBeNull();
  });

  it('returns null for the live v7.0.4 not-found reply, code -8', async () => {
    // Observed against beldex-wallet-rpc v7.0.4 testnet:
    // {"error":{"code":-8,"message":"Transaction not found."}}
    const wallet = new WalletRpc({
      call: async () => {
        throw new RpcError('get_transfer_by_txid', -8, 'Transaction not found.');
      },
    } as never);
    await expect(wallet.transferByTxid('d'.repeat(64))).resolves.toBeNull();
  });

  it('still throws on a real wallet failure', async () => {
    const wallet = new WalletRpc({
      call: async () => {
        throw new RpcError('get_transfer_by_txid', -39, 'cannot load unsigned_txset');
      },
    } as never);
    await expect(wallet.transferByTxid('e'.repeat(64))).rejects.toBeInstanceOf(RpcError);
  });
});

describe('buildSignedTransfer', () => {
  // v7.0.4 with the spend key present returns a signed blob and an empty
  // unsigned set, so single wallet mode packages the blob itself.
  const signed = {
    txHash: 'b'.repeat(64),
    txBlob: 'cc'.repeat(120),
    amount: 2_000_000n,
    fee: 300_000n,
  };

  it('packages the blob the wallet signed in the same call', async () => {
    const pkg = await buildSignedTransfer(fakeWallet({ transfer: signed }), fakeDaemon({ height: 77 }), destinations, {
      now: () => 7,
    });
    expect(pkg.rawTxHex).toBe(signed.txBlob);
    expect(pkg.txHashes).toEqual([signed.txHash]);
    expect(pkg.amount).toBe(2_000_000n);
    expect(pkg.fee).toBe(300_000n);
    expect(pkg.builtAtHeight).toBe(77);
    expect(pkg.createdAt).toBe(7);
  });

  it('refuses a wallet that cannot sign, pointing at the unsigned path', async () => {
    const wallet = fakeWallet({
      transfer: { txHash: '', txBlob: '', amount: 2_000_000n, fee: 300_000n },
    });
    await expect(buildSignedTransfer(wallet, fakeDaemon(), destinations)).rejects.toMatchObject({
      reason: 'no_signed_blob',
    });
  });
});
