// src/beldex/sign.ts
// Offline signing. Runs on the laptop, against a beldex-wallet-rpc instance
// started with --offline. Nothing here reaches the network.

import type { WalletRpc } from './clients';
import type { UnsignedTransfer } from './build';
import { sealPackage, type SignedPackage } from './package';

export class SignError extends Error {
  readonly reason: 'not_local' | 'no_signature' | 'hash_mismatch';

  constructor(reason: SignError['reason'], message: string) {
    super(message);
    this.name = 'SignError';
    this.reason = reason;
  }
}

/**
 * The signing wallet must live on this machine. Offline-ness itself is a
 * property of how beldex-wallet-rpc was launched (--offline, with no
 * --daemon-address); this guard makes sure a misconfigured endpoint cannot
 * quietly turn signing into a networked operation.
 */
export function assertLocalWallet(url: string): void {
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    throw new SignError('not_local', `wallet endpoint is not a URL: ${url}`);
  }
  const local = host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  if (!local) {
    throw new SignError('not_local', `refusing to sign against a non-local wallet endpoint (${host})`);
  }
}

export interface SignOptions {
  now?: () => number;
  /** Raw transaction blob exported by the wallet, for daemon-side relay. */
  exportRaw?: boolean;
}

/**
 * Signs an unsigned set with the spend-key wallet and immediately seals it into
 * a Zaycomm package. The package is what leaves the laptop; the keys do not.
 */
export async function signOffline(
  signingWallet: WalletRpc,
  unsigned: UnsignedTransfer,
  options: SignOptions = {},
): Promise<SignedPackage> {
  assertLocalWallet(signingWallet.rpc.url);

  const signed = await signingWallet.signTransfer(unsigned.txSetHex, { exportRaw: options.exportRaw });
  if (!signed.signedTxSet || signed.txHashes.length === 0) {
    throw new SignError('no_signature', 'wallet returned no signed transaction or no hash');
  }

  return {
    signedTxSet: signed.isRaw ? undefined : signed.signedTxSet,
    rawTxHex: signed.isRaw ? signed.signedTxSet : undefined,
    txHashes: signed.txHashes,
    amount: unsigned.amount,
    fee: unsigned.fee,
    destinations: unsigned.destinations,
    builtAtHeight: unsigned.builtAtHeight,
    createdAt: (options.now ?? Date.now)(),
  };
}

/** Convenience wrapper: sign, then serialise the envelope for transport. */
export async function signAndSeal(
  signingWallet: WalletRpc,
  unsigned: UnsignedTransfer,
  options: SignOptions = {},
): Promise<{ bytes: Uint8Array; signed: SignedPackage }> {
  const signed = await signOffline(signingWallet, unsigned, options);
  return { bytes: sealPackage(signed), signed };
}
