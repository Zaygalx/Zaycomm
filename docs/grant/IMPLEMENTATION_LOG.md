# Implementation log: Zaycomm x Beldex

Engineering record of the offline-payment pipeline: a Beldex transaction is
prepared and signed on a sender device, packaged, moved device to device with no
network, reconstructed and verified on the receiver, and only then submitted.

All times UTC. Every number quoted here was produced by a command whose output
is preserved under `evidence/`.

## What the system is

| Layer | Module | Responsibility |
|---|---|---|
| Chain access | `src/beldex/rpc.ts` | JSON-RPC client, timeouts, retry classification |
| Chain access | `src/beldex/clients.ts` | `WalletRpc`, `DaemonRpc`: balance, fee, build, submit, confirm |
| Transaction | `src/beldex/build.ts` | build, sign (`do_not_relay`), quote binding |
| Transaction | `src/beldex/approval.ts` | operator approval record: destination, amount, fee |
| Transaction | `src/beldex/submit.ts` | fee floor, duplicate protection, relay, confirmation polling |
| Transport | `src/beldex/envelope.ts` | versioned package, length, hash, chunking |
| Transport | `src/ble/*` | GATT framing, MTU negotiation, ACK, dedup, reassembly |
| App | `mobile/` (AppV2) | Expo/React Native UI: compose, send, receive, approve |

## Session 2026-11-02

### Fee scale in the daemon client (fixed)

`fee_per_byte` was read from `get_fee_estimate` and divided by a hard-coded
1e9 before use. That constant was inferred from one payload captured on an
empty chain (`56000000000000000`, which does divide down to a sane
0.056 BDX/byte). The live funded chain answers `40000000` instead, which is
*already* 0.04 BDX/byte: at 1,865 bytes that reconciles with the 97.32 BDX the
wallet actually charged for `tx1` (effective 0.0522 BDX/byte including ring
signatures).

Consequence of the old constant: on a live chain the rate became 0.04 atomic per
byte, the submit-side fee floor rounded to zero, and fee validation silently
stopped enforcing anything. The fix is `normaliseRate()` in
`src/beldex/clients.ts`: the reported value is brought under a ceiling that no
real per-byte rate can cross (1 BDX/byte) by dividing by 1e9 while it exceeds
it. Both observed magnitudes then read as the same rate.

Verification: `test/beldex-clients.test.ts` gained a case that feeds the live
payload (`40000000`) and asserts `perByte === 40_000_000n` and a 74.6 BDX
estimate for 1,865 bytes, plus an explicit assertion that the estimate is
non-zero so the floor cannot silently vanish again.

### Probe timeout (changed)

`scripts/beldex-fee-probe.ts` now takes `--timeout` (default 900 s). With the
default 30 s client ceiling every build was recorded as `transfer timed out`,
which hid the real behaviour: the wallet was still building when the client gave
up. The evidence shows the difference between a slow build and a refusal.

### Local chain frozen (operational)

The daemon had been started with `--start-mining` under
`--fixed-difficulty 1`, growing the chain at roughly three blocks per second to
height 8,855. Every build raced a moving chain and could not converge. Mining
was stopped and the chain held at 8,855 (`get_info`: height 8855, tx_pool 0,
difficulty 1), which is the condition under which a build can finish at all.

### Test suite and typecheck (executed)

    npx vitest run                        53 files, 334 tests passed, 101.70 s
    npx tsc -p tsconfig.beldex.json       clean, exit 0

`evidence/06-tests-verify.log` and `evidence/vitest.log` hold the raw output.

## What the pipeline does today

Demonstrated end to end on loopback transport, at height 1,097
(`evidence/04-pipeline-run.json`, `04-pipeline-run.log`):

| Stage | Result |
|---|---|
| 1. Prepare and sign | wallet built and signed a 1 BDX transfer, fee 97.32 BDX, `do_not_relay` |
| 2. Package | 3,984-byte envelope, sha256 `180ecf89...24f991` |
| 3. Transfer | 24 chunks, 25 frames, 4,356 bytes on the wire, 1 dropped, 1 duplicated, 1,511 ms |
| 4. Reconstruct | reassembled and hash-checked; one duplicate discarded, one lost frame retransmitted |
| 5. Verify | decoded tx hash `d401f863...dfef7fd`, amount 1.000000000 BDX, fee 97.320000000 BDX, blob 1,865 bytes, identical to the sender's |
| 6. Approve | operator record bound to destination, amount and fee |
| 7. Submit | **refused by the daemon**: `Verification failed, ... Invalid outputs` |
| 8. Confirm | not reached |

Step 7 is a real daemon refusal, recorded verbatim. The transaction was built
against a chain that kept mining, so its inputs no longer resolved when the
receiver relayed it. Nothing was broadcast and no funds moved.

Loopback is transport simulation inside the process boundary. It exercises
framing, chunking, ACK, dedup, reassembly and hashing, but it is not BLE and is
not described as BLE anywhere in this package.

## Security properties as implemented

| Property | Where | Status |
|---|---|---|
| Approval binds destination, amount, fee | `approval.ts`, checked in `submit.ts` | enforced; mismatch refuses |
| Fee floor from the daemon's rate | `submit.ts` + `clients.ts` | enforced; was silently zero, now non-zero and tested |
| Duplicate submission protection | `submit.ts` ledger, keyed by tx hash | enforced; second submit is refused from the ledger |
| Timeout handling | `rpc.ts` classification, `submit.ts` polling budget | enforced; a timeout is never read as success |
| Secret management | wallet password read from a file at call time, never logged; no keys in the repo | verified by inspection and by grep over the tree |
| Nothing spent without approval | `build.ts` uses `do_not_relay`; relay only after approval record | enforced |

## Honest position on settlement

A transaction cannot be mined on the local chain, and this is arithmetic rather
than a defect: the chain pays 1 BDX per block and the testnet rate is
0.04 BDX/byte, so one 932-byte input costs 37.30 BDX to spend. See
`evidence/09-fee-economics.md` for the table that shows the divergence. The
official Beldex testnet faucet (205 tBDX, one output) would clear it, but this
host cannot reach that network: the v7.0.4 daemon gets zero peers, the explorer
resolves IPv6 only, no public testnet RPC answers, and the chain would not fit
in the 2.2 GB free on this disk.
