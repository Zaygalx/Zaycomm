# Final submission readiness, Zaycomm x Beldex

Prepared 2026-11-02, 13:45 UTC. Every figure below was produced in this session
or is traceable to a file in `evidence/`. Where a thing was not done, it says so.

## 1. What the prototype demonstrably does

Executed, on this machine, against the real Beldex v7.0.4 binaries:

- Builds and signs a transfer through `beldex-wallet-rpc` v7.0.4
  (`transfer` with `do_not_relay: true`): 1.000000000 BDX, fee
  97,320,000,000 atomic = 97.32 BDX, tx hash
  `d401f86376d0fdfb1b4f939c82f01a15862437efb435b00d181f73e9adfef7fd`, blob
  size 1,865 bytes (`evidence/tx1.json`, `evidence/tx-sizes.txt`).
- Wraps that signed transaction in a self-describing envelope
  (`magic | version | height | blob | sha256`), 3,984 bytes, and carries it over
  a chunked link with 24 frames of 172-byte payload plus an 8-byte header.
- Survives loss: 1 dropped chunk and 1 duplicated chunk were injected; the
  receiver re-requested the gap, discarded the duplicate, and reconstructed
  byte-identical output, sha256
  `180ecf89791e62c551a1b45d5645c474db0d236c07e458ab8ddb177f6c24f991`, in
  1,511 ms (`evidence/04-pipeline-run.log`).
- Verifies integrity on the receiving side and refuses a tampered envelope
  before any wallet or daemon call.
- Submits to the daemon and handles refusal: the local daemon answered
  "Verification failed, connection should be dropped, TX should NOT be relayed,
  Invalid outputs" and the client recorded a rejected ledger entry rather than
  reporting success.
- Ships an Android client (`mobile/`) that bundles cleanly: release bundle,
  exit 0, 3.2 MB, containing the `ZaycommBle` native bridge
  (`evidence/15-appv2-bundle.log`).

The transport in all of the above is **loopback**: two processes on one host
over a local socket. It is not Bluetooth, and no document here calls it that.

## 2. What was verified against the real wallet and daemon

Verified live at 13:42:58 UTC, this session:

- daemon `get_info` (127.0.0.1:28081): height **8,855**, tx_pool 0, testnet
  true, status OK, mining stopped.
- wallet `get_balance` (127.0.0.1:29083): **6,915.000000000 BDX** total,
  **6,856.000000000 BDX** unlocked, synced to the same height.
- `get_fee_estimate`: `fee_per_byte` 40,000,000 atomic/byte = 0.04 BDX/byte,
  flat since height 1,400, quantum 10.
- Signing, blob packaging and daemon submission, as listed in section 1.
- Wallet compatibility: v7.0.4 accepts transfer priority **1** only; 0, 2, 3 and
  4 are rejected with "Invalid priority". The client was changed to default to
  1 (`src/beldex/build.ts`, committed).

Not verified: any balance or transaction on the official testnet (section 3).

## 3. Was a transaction accepted and confirmed?

**No.** No transaction was broadcast, accepted or mined. Two independent
blockers, both recorded:

1. **Local chain cannot pay.** The wallet itself refuses the build:
   `ERROR wallet.wallet2 src/wallet/wallet2.cpp:11837  THROW EXCEPTION:
   error::tx_not_possible` (13:10:33.602, `rpc5.log` lines 6923-6927, quoted in
   `evidence/09-fee-economics.md`). With 0.04 BDX per byte and ~932 bytes per
   input, a 1 BDX input costs ~37 BDX to spend; the balance sits in ~6,574
   one-BDX outputs, so no subset covers 1 BDX plus its fee. An earlier attempt
   is equally explicit: "Available only 2352.000000000, transaction amount
   64526.040000000 = 1.000000000 + 64525.040000000 (fee)"
   (`evidence/05-e2e-attempt.log`).
2. **Official testnet unreachable.** The v7.0.4 binary embeds its testnet seeds
   as strings: `test1.rpcnode.stream:29090`, `test2.rpcnode.stream:29090`. Both
   resolve, and both **refuse TCP** on 29090. A daemon started with both as
   `--seed-node` stayed at height **1 with 0 peers** for 150 s; the nginx on
   those hosts answers 502/404 to `/json_rpc`. The faucet posts to `/transfer`
   behind Cloudflare Turnstile and needs a browser. The same run also logged
   `blockchain.cpp:4270: A block was seen on the network with a version higher
   than the last known one ... an update may be required`, so v7.0.4 may be too
   old for the current testnet chain even once peers are reachable. Full probe
   record: `evidence/13-official-testnet-closeout.md`.

Nothing was broadcast. No real funds exist in this wallet (testnet only), and
no approval for a destination, amount and fee was requested because no
transaction could be constructed to the point of needing one.

## 4. Was physical BLE demonstrated?

**No.** Three tiers, kept separate:

- BLE *logic* is unit-tested in the suite (framing, ACK, retransmit, dedup).
- Transport *demonstrated*: loopback only, 3,984 bytes in 1,511 ms with an
  injected drop and duplicate.
- Physical device-to-device BLE: not attempted, because `adb` is not installed on
  this host and no Android device is attached (`adb devices` -> command not
  found). The Android manifest declares `BLUETOOTH_SCAN`, `BLUETOOTH_CONNECT`
  and `BLUETOOTH_ADVERTISE`, and `ZaycommBleModule.kt` implements the bridge,
  but a manifest entry is not a radio test.

Exact remaining requirement: **two Android devices with a build installed**, so
one advertises, the other scans, connects, negotiates MTU and completes a chunked
transfer with a forced drop. Nothing on this host can substitute for that.

## 5. Final automated test results

    npx vitest run                    -> 53 files, 334 tests passed
                                         (started 13:32:04, duration 84.80 s)
    npx tsc -p tsconfig.beldex.json --noEmit   -> exit 0
    npx tsc -p mobile/tsconfig.json  --noEmit  -> exit 0
    npx react-native bundle (android, release) -> exit 0, 3.2 MB

Logs: `evidence/12-tests-closeout.log`, `evidence/14-typechecks-closeout.log`,
`evidence/15-appv2-bundle.log`. This is the third independent clean suite run;
the earlier failure was a test-scaffolding watchdog (3 s for a child process),
raised to 30 s and disclosed in `REPORT.md` section 9. There is no root
`tsconfig.json`; the repository has exactly the two configs above.

## 6. Remaining engineering limitations

- Settlement unproven end to end (section 3). The submit and confirmation-
  monitoring path is exercised up to the daemon's verdict, not past it.
- Fee economics on any fresh chain will need the same input-selection work:
  the current builder picks from the wallet's spendable outputs and inherits
  whatever fragmentation exists.
- Mobile runtime unverified: the app bundles, but no install, launch, permission
  grant or navigation has been exercised on a device.
- BLE unverified on hardware (section 4).
- The official testnet needs a synced node with reachable peers; ~30 GB of chain
  data against 2.5 GB free here.
- Testnet compatibility of v7.0.4 itself is now in doubt: its own startup
  warning says the network has a block version it does not know. A version bump
  is likely part of M1.

## 7. Completed grant responses

`GRANT_RESPONSE.md` answers all four requirements with figures that match this
document:

- **A.** USD 12,000 over 8 weeks at USD 1,500/week; milestones M1 1,200,
  M2 1,800, M3 3,000, M4 2,500, M5 2,000, M6 1,500 = 12,000, each with
  deliverables and acceptance criteria.
- **B.** Offline construction, signing, BLE relay and online settlement, marked
  line by line as existing versus funded work.
- **C.** Stale transaction handling, conflict resolution, recovery and
  Beldex-specific tests.
- **D.** Adoption stated as **zero** today, with what M6 buys instead of invented
  traction.

## 8. Completed Claude video handoff

`video-production/` holds `DEMO_SCRIPT.md`, `SHOT_LIST.md`,
`TECHNICAL_EXPLANATION.md`, `ASSETS_INDEX.md`, `CLAUDE_VIDEO_HANDOFF.md` and
five stills rendered from real logs in `assets/`. The handoff names the one rule
(on-screen transfer is loopback, not radio), the safe-to-show list (334 tests,
clean typechecks, tx1's fee and hash, stages 1-6, the daemon's refusal text, the
fee arithmetic, the budget) and the must-not-claim list (no settlement, no
physical BLE, no users, no mainnet).

## 9. Git

Branch `fix/appv2-chats-regression` in `Zaygalx/Zaycomm` (private). Seven
substantive commits plus documentation, pushed without force to
`origin/fix/appv2-chats-regression`.

Commit record for this session:

    5fadb52  docs(grant): closeout verification, official-testnet probe,
             AppV2 bundle evidence
             (test suite 53/334, tsconfigs clean, AppV2 bundle exit 0,
             testnet seeds refused, evidence 12-15, this file's source copy)

The commit that adds this readiness file is the tip of the branch; `git log
--oneline -3` shows both. The full grant bundle is duplicated under `docs/grant/`
inside the repository so evidence travels with the code.

## 10. Outstanding approvals and external dependencies

- **Explicit approval** of destination, amount and fee before any broadcast.
  Not requested yet: no transaction exists that could be broadcast.
- **A reachable Beldex testnet node** (or a hosted daemon URL and a funded
  testnet wallet). The released seeds refuse connections.
- **Two Android devices** for the physical BLE demonstration.
- **Disk**: ~30 GB free, if a full testnet chain is to be synced on this host.

## Verdict

**READY FOR SUBMISSION — as an honest partial prototype.** The application
documents answer all four Beldex requirements, every technical claim in them is
backed by a log or a live query from this session, and nothing overstates what
exists. The budget is scoped to the work that is genuinely unfinished.

It is **not** ready to claim a relayed or confirmed payment, and it is **not**
ready to claim physical Bluetooth. Those two absences are the reason the
submission asks for funding; if a submission requires a demonstrated settlement,
this is not that submission, and the honest verdict becomes NOT READY pending
testnet infrastructure.
