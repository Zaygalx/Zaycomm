// test/beldex-clients.test.ts
// Pins the wire shapes beldex v7.0.4 actually returns. Every payload below was
// captured from a live beldexd (evidence/03-daemon-methods.json), because the
// client had been written against guessed field names and silently misread both
// the network type and the fee rate.

import { describe, it, expect } from 'vitest';
import { DaemonRpc } from '../src/beldex/clients';
import { JsonRpcClient } from '../src/beldex/rpc';

const GET_INFO = {
  alt_blocks_count: 0,
  block_size_limit: 600000,
  cumulative_difficulty: 1,
  difficulty: 1,
  height: 1,
  mainnet: false,
  nettype: 'testnet',
  status: 'OK',
  target_height: 0,
  tx_pool_size: 0,
  untrusted: false,
};

const FEE_ESTIMATE = {
  fee_per_byte: 56000000000000000,
  fee_per_output: 0,
  quantization_mask: 10,
  status: 'OK',
  untrusted: false,
};

function daemonAnswering(result: unknown): DaemonRpc {
  const impl = (async () =>
    new Response(JSON.stringify({ id: '1', jsonrpc: '2.0', result }), { status: 200 })) as unknown as typeof fetch;
  return new DaemonRpc(new JsonRpcClient({ url: 'http://127.0.0.1:28081/json_rpc' }, impl));
}

describe('DaemonRpc against recorded v7.0.4 payloads', () => {
  it('reads the network from nettype, not a testnet boolean', async () => {
    const info = await daemonAnswering(GET_INFO).info();
    expect(info.testnet).toBe(true);
    expect(info.height).toBe(1);
    expect(info.synced).toBe(true);
  });

  it('treats a mainnet chain as mainnet', async () => {
    const info = await daemonAnswering({ ...GET_INFO, mainnet: true, nettype: 'mainnet' }).info();
    expect(info.testnet).toBe(false);
  });

  it('reads fee_per_byte above the safe integer range and scales it', async () => {
    const quote = await daemonAnswering(FEE_ESTIMATE).feeQuote();
    expect(quote.perByte).toBe(56_000_000n);
    expect(quote.quantizationMask).toBe(10);
  });

  it('scales the per-byte rate to the transaction being relayed', async () => {
    const estimate = await daemonAnswering(FEE_ESTIMATE).feeEstimate(10, 1865);
    expect(estimate).toBe(104_440_000_000n);
    // The funded chain's wallet charged 97.32 BDX for the same size. The
    // estimate is advisory, but it must land in the same order of magnitude or
    // the scale is wrong.
    const observed = 97_320_000_000n;
    expect(estimate * 100n > observed * 90n && estimate * 100n < observed * 115n).toBe(true);
    expect(estimate % 10n).toBe(0n);
  });

  it('normalises the rate a funded chain reports without dividing it away', async () => {
    // A live funded testnet chain answers 40000000, which is already 0.04 BDX
    // per byte. Dividing by 1e9 turned that into 0.04 atomic per byte and made
    // the submit-side fee floor round to zero, disabling the check entirely.
    const quote = await daemonAnswering({ ...FEE_ESTIMATE, fee_per_byte: 40000000 }).feeQuote();
    expect(quote.perByte).toBe(40_000_000n);
    const estimate = await daemonAnswering({ ...FEE_ESTIMATE, fee_per_byte: 40000000 }).feeEstimate(10, 1865);
    expect(estimate).toBe(74_600_000_000n);
    expect(estimate > 0n).toBe(true);
  });

  it('accepts fee_per_byte delivered as a string', async () => {
    const quote = await daemonAnswering({ ...FEE_ESTIMATE, fee_per_byte: '56000000000000000' }).feeQuote();
    expect(quote.perByte).toBe(56_000_000n);
  });

  it('returns the per-byte rate when no byte count is given', async () => {
    await expect(daemonAnswering(FEE_ESTIMATE).feeEstimate()).resolves.toBe(56_000_000n);
  });
});
