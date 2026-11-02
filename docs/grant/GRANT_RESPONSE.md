# Response to the Beldex grant request

Four answers: budget, integration workflow, offline failure handling, and
adoption evidence. Completed work and proposed funded work are separated
throughout.

Baseline: the pipeline exists and runs through stage 6 with 334 automated tests
passing. Settlement is blocked by environment, not by missing code
(`PROTOTYPE_REPORT.md`, B1 and B2).

## A. Budget in USD, by milestone

Rate basis: solo senior engineer, 8 working weeks at USD 1,500/week, plus
infrastructure. Total request **USD 12,000**.

### M1, Settlement on real testnet infrastructure. USD 1,200

Deliverables: a synced official-testnet daemon reachable from the build host
(hosted RPC or a 30 GB node), a faucet-funded wallet, stages 7-8 executed and
published with tx hash and confirmation.

Acceptance: a signed Zaycomm-carried transaction accepted by the official
Beldex testnet and confirmed to depth 10, with `evidence/` containing the tx
hash, the block height it landed in, and a block-explorer reference.

### M2, Physical BLE validation on two Android devices. USD 1,800

Deliverables: signed AppV2 APK, two-device test matrix, radio-level results.

Acceptance: 20 consecutive transfers between two physical devices with 0
corrupted payloads, MTU and chunk sizes recorded, and at least one run with a
forced frame drop showing ACK timeout and retransmission working over a real
link.

### M3, Staleness, conflict and recovery handling. USD 3,000

Deliverables: staleness policy, conflict classification, resume for interrupted
transfers, and a regression suite for each.

Acceptance: the seven cases in section C each covered by a test that fails
before the change and passes after, plus one end-to-end run where a transaction
built at height H is relayed after the chain has advanced and is either accepted
with a recorded margin or re-built automatically with the operator informed.

### M4, Approval and receiver UX hardening. USD 2,500

Deliverables: receiver-side verification screen (destination, amount, fee, hash,
sender identity), approval diffing, and refusal messages an operator can act on.

Acceptance: a mismatch in any bound field is refused on device and logged;
usability walkthrough recorded on hardware.

### M5, Integration surface and packaging. USD 2,000

Deliverables: a documented TypeScript client (`WalletRpc`, `DaemonRpc`,
envelope) that another Beldex project can consume, plus pinned versions and a
reproducible build.

Acceptance: an outside developer integrates the package from the README alone,
with a recorded session and their written notes.

### M6, Tester programme and deployment evidence. USD 1,500

Deliverables: 10 external testers on hardware, a public build, an issue tracker
with triaged results.

Acceptance: 10 testers file structured reports; at least 100 transfers attempted
in the field; every crash triaged. Numbers reported as found, including zeros.

### Not funded, already delivered

Recovering the project, stabilising AppV2, building the transport, envelope,
signing, approval and submit layers, the fee-scale fix, and the 334-test suite.
No invoice is attached to this work.

## B. Integration workflow: what exists, what funding enables

The Beldex integration is four calls deep. What runs today, against
`beldex-wallet-rpc` and `beldexd` v7.0.4:

1. **Balance and fee.** `get_balance`, `get_fee_estimate` (per-byte rate
   normalised by magnitude, see `IMPLEMENTATION_LOG.md`), `get_height`.
2. **Build and sign.** `transfer` with `do_not_relay: true`, so the wallet signs
   without the daemon ever seeing the bytes. Returns blob, hash, fee, key
   images; all four are bound into the envelope.
3. **Package and move.** Envelope v1: magic, version, reference height, blob,
   key images, hash. Chunked for the link, ACKed per frame, reassembled with
   dedup. This is the part Beldex gets that a normal wallet does not do.
4. **Verify, approve, relay.** Receiver re-hashes, re-decodes and compares
   amount, fee, destinations and hash. On approval, `send_raw_transaction`, then
   `get_transaction_pool` / `get_transactions` polling.

What funding enables, in order: settlement on real testnet infrastructure (M1),
radio-level validation (M2), the failure handling that only matters offline
(M3), and the packaging that lets other Beldex projects reuse the transport
(M5). Nothing in M3-M5 changes the chain interface; they harden what surrounds
it.

## C. Offline transaction staleness, conflicts, recovery

A transaction signed offline is inert but not immortal. The cases and the plan:

| Case | What happens | Handling |
|---|---|---|
| Chain advanced past the build height | fee rate or unlock state may differ; daemon may refuse `Invalid outputs` | envelope carries reference height; submit pre-checks `height - reference` against a window; outside it, the operator is asked before relay |
| Inputs spent by another device | daemon rejects on key image | map rejection to `conflict`, mark that envelope dead, never retry blindly |
| Duplicate relay | same blob submitted twice | ledger keyed by tx hash refuses the second attempt before it reaches the daemon |
| Duplicate frames on the link | receiver sees the same chunk twice | dedup by (message id, index); verified with a forced duplicate |
| Lost frames | transfer stalls | per-frame ACK with timeout, retransmission, bounded attempts, then a typed failure |
| Receiver interrupted mid-transfer | partial reassembly | session persisted; resume continues from the last ACKed index |
| Fee changed while offline | quoted fee no longer covers the tx | re-quote at relay; if the difference exceeds the approved fee, refuse and report |
| Clock skew between devices | approval timestamps disagree | timestamps are advisory only; binding uses the hash, not the clock |

Beldex-specific test coverage today: 334 tests across 53 files, including the
envelope round trip, chunk loss, duplicate frames, approval mismatch, fee floor,
duplicate submission, and RPC timeout classification. Live coverage is thin
exactly where it needs a network: relay, confirmation polling and conflict
rejection are exercised against a local daemon, never a public one. M3 adds the
cases above as live tests against real testnet infrastructure.

## D. Community adoption, testers, deployment evidence

**Today: zero.** No external testers, no users, no deployed build. Claiming
otherwise would be a fabrication, so the honest figure is none.

What exists to build on: a working pipeline, a 334-test suite, and a demo that
can be recorded without overstating it. What M6 buys: 10 hardware testers, a
public build, and structured reports.

Why the design is worth testing beyond a demo: the recipient does not need a
node, a connection, or a funded wallet to *receive*. A phone with the app can
accept a signed transaction and hold it until any device with connectivity
relays it. That is a real distribution property for regions where connectivity
is intermittent, and it is testable with the build in this repository.
