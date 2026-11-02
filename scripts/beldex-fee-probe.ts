/**
 * scripts/beldex-fee-probe.ts
 *
 * Measures how the wallet's quoted fee moves with the amount being sent, at a
 * fixed chain height. Every build is do_not_relay: nothing is broadcast, no
 * coin is spent, and no output leaves the wallet.
 *
 *   npx tsx scripts/beldex-fee-probe.ts --to <address>
 */

import { readFileSync, appendFileSync } from 'node:fs';
import { JsonRpcClient } from '../src/beldex/rpc';
import { DaemonRpc, WalletRpc } from '../src/beldex/clients';

const ATOMIC = 1_000_000_000n;

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(name);
  return i === -1 ? fallback : process.argv[i + 1];
}

function bdx(v: bigint): string {
  const neg = v < 0n;
  const a = neg ? -v : v;
  return `${neg ? '-' : ''}${a / ATOMIC}.${(a % ATOMIC).toString().padStart(9, '0')}`;
}

async function main(): Promise<void> {
  // Building on a chain whose wallet holds thousands of one-BDX outputs takes
  // the wallet minutes, far past the 30 s default: the ceiling is raised here
  // so a slow build is measured rather than reported as a timeout.
  const timeoutMs = Number(arg('--timeout', '900000'));
  const wallet = new WalletRpc(
    new JsonRpcClient({ url: arg('--wallet', 'http://127.0.0.1:29083/json_rpc'), timeoutMs }),
  );
  const daemon = new DaemonRpc(
    new JsonRpcClient({ url: arg('--daemon', 'http://127.0.0.1:28081/json_rpc') }),
  );
  const to = arg('--to', readFileSync('/root/beldex-test/poc.address.txt', 'utf8').trim());
  const amounts = arg('--amounts', '1,10,50,100,300,1000')
    .split(',')
    .map((s) => BigInt(s.trim()));

  const lines: string[] = [];
  const put = (line: string): void => {
    console.log(line);
    lines.push(line);
  };

  const info = await daemon.info();
  const balance = await wallet.balance();
  const quote = await daemon.feeQuote();
  put(`height        ${info.height}  (testnet ${info.testnet})`);
  put(`balance       ${bdx(balance.unlocked)} spendable of ${bdx(balance.total)}`);
  put(`fee table     ${quote.perByte} atomic per byte = ${bdx(quote.perByte)} BDX/byte, quantum ${quote.quantizationMask}`);
  put('');
  put('  amount BDX   quoted fee BDX   blob bytes   fee as multiple of amount');
  put('  ----------   --------------   ----------   -------------------------');

  for (const amount of amounts) {
    try {
      const t = await wallet.transfer([{ address: to, amount: amount * ATOMIC }], {
        doNotRelay: true,
        priority: 1,
      });
      const blobBytes = (t.txBlob ?? '').length / 2;
      put(
        `  ${String(amount).padStart(10)}   ${bdx(t.fee).padStart(14)}   ${String(blobBytes).padStart(10)}   ` +
          `${(Number(t.fee) / Number(amount * ATOMIC)).toFixed(2)}x`,
      );
    } catch (error) {
      put(`  ${String(amount).padStart(10)}   refused: ${(error as Error).message.slice(0, 100)}`);
    }
  }

  const after = await daemon.info();
  const drift = Number(after.height) - Number(info.height);
  put('');
  put(
    drift === 0
      ? `height after  ${after.height} (unchanged, so the chain was not mining)`
      : `height after  ${after.height} (drifted ${drift} blocks; the chain was mining)`,
  );
  appendFileSync(
    '/root/beldex-proposal/evidence/08-fee-probe.log',
    `\n=== probe ${new Date().toISOString()} ===\n` + lines.join('\n') + '\n',
  );
}

main().catch((error) => {
  console.error(`FAILED ${(error as Error).message}`);
  process.exitCode = 1;
});
