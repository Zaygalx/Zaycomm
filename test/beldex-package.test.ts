// test/beldex-package.test.ts
// Packaging and integrity: round trip, tampering, malformed input, limits.

import { describe, it, expect } from 'vitest';
import {
  MAX_PACKAGE_BYTES,
  PACKAGE_MAGIC,
  PACKAGE_VERSION,
  PackageError,
  openPackage,
  sealPackage,
  type SignedPackage,
} from '../src/beldex/package';

const ADDRESS = 'bdx7testaddress0000000000000000000000000000000000000000000000000000000000000000000000000000';

function sample(overrides: Partial<SignedPackage> = {}): SignedPackage {
  return {
    signedTxSet: 'deadbeef',
    rawTxHex: undefined,
    txHashes: ['a'.repeat(64)],
    amount: 1_000_000n,
    fee: 500_000n,
    destinations: [{ address: ADDRESS, amount: 1_000_000n }],
    builtAtHeight: 100,
    createdAt: 1_700_000_000_000,
    ...overrides,
  };
}

describe('transaction packaging', () => {
  it('round trips every field', () => {
    const pkg = sample({ rawTxHex: 'cafebabe' });
    const opened = openPackage(sealPackage(pkg));
    expect(opened).toEqual(pkg);
  });

  it('opens a package that carries only raw hex', () => {
    const pkg = sample({ signedTxSet: undefined, rawTxHex: 'cafebabe' });
    expect(openPackage(sealPackage(pkg)).rawTxHex).toBe('cafebabe');
  });

  it('refuses a package with no transaction at all', () => {
    expect(() => sealPackage(sample({ signedTxSet: undefined }))).toThrow(PackageError);
  });

  it('rejects an amount that does not equal the destinations', () => {
    expect(() => sealPackage(sample({ amount: 2_000_000n }))).toThrow(/sum to 1000000/);
  });

  it('rejects tampering with the payload', () => {
    const bytes = sealPackage(sample());
    const tampered = bytes.slice();
    tampered[tampered.length - 1] ^= 0xff;
    expect(() => openPackage(tampered)).toThrow(/digest does not match/);
  });

  it('rejects a wrapped or foreign envelope', () => {
    const bytes = sealPackage(sample());
    bytes[0] = 'X'.charCodeAt(0);
    expect(() => openPackage(bytes)).toThrow(/not a Zaycomm transaction package/);
  });

  it('rejects an unknown version', () => {
    const bytes = sealPackage(sample());
    bytes[PACKAGE_MAGIC.length] = PACKAGE_VERSION + 1;
    expect(() => openPackage(bytes)).toThrow(/unsupported package version/);
  });

  it('rejects an empty or truncated envelope', () => {
    expect(() => openPackage(new Uint8Array(0))).toThrow(/shorter than its header/);
    expect(() => openPackage(sealPackage(sample()).subarray(0, 5))).toThrow(/shorter than its header/);
  });

  it('rejects packages above the size cap before decoding', () => {
    const huge = new Uint8Array(MAX_PACKAGE_BYTES + 1);
    expect(() => openPackage(huge)).toThrow(/limit/);
  });

  it('refuses to seal a non-hex transaction', () => {
    expect(() => sealPackage(sample({ signedTxSet: 'zz' }))).toThrow(/not hex/);
  });

  it('refuses to seal a zero fee or zero amount', () => {
    expect(() => sealPackage(sample({ fee: 0n }))).toThrow(/positive atomic amount/);
    expect(() => sealPackage(sample({ amount: 0n, destinations: [{ address: ADDRESS, amount: 0n }] }))).toThrow(
      /positive atomic amount/,
    );
  });

  it('refuses a destination address that is empty or absurd', () => {
    expect(() =>
      sealPackage(sample({ destinations: [{ address: '', amount: 1_000_000n }] })),
    ).toThrow(/empty or too long/);
    expect(() =>
      sealPackage(sample({ destinations: [{ address: 'b'.repeat(129), amount: 1_000_000n }] })),
    ).toThrow(/empty or too long/);
  });
});
