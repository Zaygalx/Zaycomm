# Prototype report: Zaycomm x Beldex

Status as of 2026-11-02. This report separates what runs, what was measured, and
what is blocked, by stage and by environment.

## 1. Summary

Zaycomm carries a signed Beldex transaction between two devices with no network
in between. The transaction is prepared and signed by the sender's wallet,
packaged into a versioned envelope, chunked for a Bluetooth link, acknowledged
and reassembled on the receiver, verified byte for byte, approved, and only then
relayed.

Six of the eight pipeline stages run today and are evidenced. Submission is
exercised and refused by a real daemon. Settlement (mine and confirm) is not
achieved, and the reason is measured and specific: on this chain no output can
ever be spent because the fee to spend it exceeds its value.

## 2. Stage by stage

| # | Stage | Environment | Result |
|---|---|---|---|
| 1 | Prepare and sign | local testnet daemon + wallet-rpc v7.0.4, `do_not_relay` | runs; 1 BDX tx, 97.32 BDX fee, 1,865-byte blob |
| 2 | Package | in process | runs; 3,984-byte envelope, sha256 recorded |
| 3 | Transfer | loopback BLE-shaped transport | runs; 24 chunks, 25 frames, 1 dropped, 1 duplicated, 1,511 ms |
| 4 | Reconstruct | in process | runs; reassembly with dedup and retransmission |
| 5 | Verify | in process | runs; hash, amount, fee and blob identical to sender |
| 6 | Approve | operator record | runs; binds destination, amount, fee |
| 7 | Submit | local testnet daemon | **exercised, refused**: `Invalid outputs` |
| 8 | Confirm | local testnet daemon | not reached |

Physical Android BLE: **not validated**. This host has no Android device and no
`adb`; the transfer above is loopback only. Where the report says "transfer" it
means the transport code path, not radio. Pixel-level device validation is
outstanding work, not a claim.

## 3. Evidence index

| File | What it proves |
|---|---|
| `evidence/01-get_version.json` | daemon and wallet-rpc are Beldex v7.0.4 |
| `evidence/02-wallet-methods.json`, `03-daemon-methods.json` | the RPC surface used is real |
| `evidence/04-pipeline-run.json` + `.log` | stages 1-7 with hashes, sizes, timings, refusal |
| `evidence/tx1.json`, `tx_blob.hex`, `tx-sizes.txt` | the signed transaction itself |
| `evidence/05-e2e-attempt.log` | the fee escalation quote, verbatim |
| `evidence/06-tests-verify.log`, `11-tests-final.log`, `12-tests-closeout.log` | 53 files / 334 tests passed, three independent runs |
| `evidence/08-fee-probe.log` | probe output at height 8,592-8,845 |
| `evidence/09-fee-economics.md` | the divergence table computed from the above |
| `evidence/13-official-testnet-closeout.md` | the binary's own testnet seeds refuse TCP; daemon stays at 0 peers |
| `evidence/14-typechecks-closeout.log` | both tsconfigs clean (beldex, mobile) |
| `evidence/15-appv2-bundle.log` | AppV2 Android release bundle, exit 0, 3.2 MB |
| `evidence/devnet-fail.log`, `regtest-fail.log` | private chain modes that v7.0.4 refuses |

## 4. Blockers

### B1. No output on the local chain can be spent

Measured. `fee_per_byte` is 40,000,000 atomic (0.04 BDX/byte), flat from height
1,400 to 8,855. `tx1` is 1,865 bytes for 2 inputs, so a marginal input is ~932
bytes and costs **37.30 BDX**. A block on this chain pays **1 BDX**.

The wallet therefore cannot fund its own fee: adding an input to cover 37 BDX
adds 37 BDX of fee. The quote escalates to
`transaction amount 64526.04 = 1.0 + 64525.04 (fee)` and the build fails. This
is arithmetic, reproducible with `evidence/09-fee-economics.md`, and it will
never resolve by waiting, rescanning, or rebuilding.

What would clear it: a single output above ~76 BDX. This chain cannot mint one
at 1 BDX per block.

### B2. The official Beldex testnet is not reachable from this host

Investigated, not assumed. Beldex runs a real testnet: public explorer
`testnet.beldex.dev` (height ~4.33M, hard fork v22) and a faucet
`faucet.beldex.dev` paying 205 tBDX per request, which would clear B1 in one
output.

Attempts and results:

| Check | Result |
|---|---|
| start v7.0.4 daemon with `--testnet`, no `--offline` | 0 peers after 25 s, height 1 |
| `seed1.rpcnode.stream:19090` TCP | reachable (mainnet seed) |
| `test1/test2.rpcnode.stream:29090`, the testnet seeds embedded in v7.0.4 | TCP connection refused on both |
| daemon restarted with `--seed-node test1:29090 --seed-node test2:29090` | 0 peers, height 1 after 150 s |
| `testnet.beldex.dev` DNS | IPv6 only (`2606:4700:...`), behind Cloudflare |
| `POST https://testnet.beldex.dev/json_rpc` | 503, then 404 with a browser user agent |
| public testnet daemon RPC | none found; `testnet.support.beldex.io` does not resolve |
| faucet claim | Cloudflare Turnstile plus "Connect Wallet"; posts to `/transfer` |
| disk for a testnet chain | 2.5 GB free of 39 GB, against ~30 GB needed |
| Android device for WalletConnect | none on this host |

So the honest blocker is: no synced official-testnet daemon, no public testnet
RPC, and a faucet that requires a browser session with a wallet that this host
does not have. The seeds the released binary trusts answer nothing on their own
testnet port (29090), which is why no amount of retrying from here produces
peers. See `evidence/13-official-testnet-closeout.md`.

**The exact requirement to finish stage 7-8 is a single 205 tBDX faucet claim to
an address we control, plus a daemon at the testnet tip.** A 2.2 GB disk cannot
hold that chain, so the practical route is a hosted testnet RPC endpoint or a
machine with ~30 GB free. Both need the operator's decision; nothing here is
blocked by code.

### B3. Physical BLE

No Android hardware attached. Outstanding: install the AppV2 build on two
devices, confirm MTU negotiation, notification-driven chunking, ACK timeout and
retransmission with a real radio, and record the same numbers the loopback run
records.

## 5. What is deliberately not claimed

- No transaction was mined or confirmed on any network.
- No BLE radio transfer happened.
- No faucet funds were obtained and no testnet coins were spent.
- No user, tester or community numbers exist for this prototype. Adoption
  evidence in `GRANT_RESPONSE.md` is stated as zero and as a plan.

## 6. Reproducing what is here

    cd /root/zaycomm-dev
    npx vitest run                                  # 334 tests
    npx tsc -p tsconfig.beldex.json --noEmit        # clean
    npx tsx scripts/beldex-fee-probe.ts --amounts 1,100 --timeout 900000

Daemons used (frozen chain, height 8,855):

    beldexd --testnet --offline --fixed-difficulty 1       --data-dir /root/beldex-test/chain       --rpc-bind-port 28081 --p2p-bind-port 28080
    beldex-wallet-rpc --testnet --daemon-address http://127.0.0.1:28081       --wallet-dir /root/beldex-test/wallets --rpc-bind-port 29083       --disable-rpc-login
