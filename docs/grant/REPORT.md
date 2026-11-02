# Zaycomm: Beldex Grants Program technical assessment

Prepared 2026-11-02. Author: Zaycomm. Status: internal draft for submission.
Evidence bundle: /root/beldex-proposal/evidence/ (logs, RPC responses, test output).

Every claim below carries one of three labels:

    VERIFIED    reproduced here today, with the command, file path or log line
    INFERRED    follows from code or docs but not executed
    UNVERIFIED  we could not confirm it, and we say so

Nothing in this document is projected from a roadmap, a README, or a
like-for-like assumption about Monero. Where Beldex differs from Monero, the
difference was read from Beldex source or from the shipped v7.0.4 binaries.

---

## 0. What you asked for, and where each answer lives

| Your request | Section |
| --- | --- |
| Audit Zaycomm, classify A to E, do not trust documentation | 1, 2, 3 |
| Name any function already tested against Beldex | 4 |
| Investigate Beldex internals and name reusable components | 5, 6 |
| Design the offline to BLE to mesh to testnet transaction path | 7 |
| Address duplicate, stale, double spend, conflict, expiry, tamper, replay | 8 |
| Milestones, budget, deliverables, acceptance criteria | 9 |
| Assumptions that could change the estimate | 10 |
| Community evidence, no invented numbers | 11 |
| Open questions that block scope | 12 |

---

## 1. Audit method

Repository: /root/zaycomm, branch main, 23 commits, 2026-10-28 to 2026-11-01.

What we did, in order:

1. Read the tree, not the README: `src/` (11 modules, 3,619 lines of TypeScript),
   `mobile/src/` (939 lines), `mobile/android/`, `mobile/ios/`, `test/`.
2. Ran the test suite ourselves: `npx vitest run` produced
   `Test Files 46 passed (46)`, `Tests 249 passed (249)`, 82.48 s
   (evidence: evidence/vitest.log).
3. Read the native layers line by line, because that is where claims usually
   break: `ZaycommBleModule.kt` (Android), `ZaycommBleBridge.swift` and
   `ZaycommBleModule.swift` (iOS), `nativeBle.ts` (the JS contract).
4. Cross checked the JS bridge contract against the native method tables by
   extracting `@ReactMethod` names from Kotlin and `func` names from Swift.
   This is what produced finding 4.1.
5. Attempted a real Beldex run: downloaded the official v7.0.4 Linux release,
   started a regtest chain, a devnet chain, and a testnet chain, ran
   `beldex-wallet-rpc`, mined blocks, and constructed a transaction offline.
   Findings in section 5 and 6 are from that session.

The audit found no Beldex code, no blockchain client, and no offline signing
path in the repository. That is not a criticism of the transport work; it is
the reason the integration is a real project and not a wiring job.

---

## 2. What is actually implemented

### 2.1 Core (`src/`, TypeScript, 3,619 lines)

| Module | What the code does | Evidence |
| --- | --- | --- |
| `crypto/keys.ts`, `crypto/handshake.ts`, `crypto/ratchet.ts`, `crypto/session.ts` | Identity keypairs, X25519 handshake, symmetric ratchet with per message keys, session state machine | 4 files, exercised by `test/ratchet.test.ts`, `test/session.test.ts`, `test/seal.test.ts` |
| `envelope/` | Authenticated routing header, TTL default 16, packet types, fragmentation | `envelope.ts:14` `DEFAULT_TTL = 16`; `envelope.ts:68` comment states TTL is excluded from AEAD because relays mutate it |
| `envelope/fragment.ts` | Fragment and reassemble large payloads | `MAX_FRAGMENT_SIZE = 4096`, `MAX_FRAGMENT_COUNT = 4096`, `MAX_PENDING_FRAGMENT_SETS = 128`, `MAX_PENDING_FRAGMENT_BYTES = 2 MiB`, `DEFAULT_FRAGMENT_MAX_AGE_MS = 30 s` |
| `storage/store.ts` | Store and forward queue, per neighbour and total caps, dedupe by message id, age purge | `STORE_FORWARD_MAX_AGE_SECONDS = 3600`, `maxPerNeighbor = 50`, `maxTotal = 200`, header validation before accept |
| `broadcast/broadcast.ts` | Flood with origin rate limit | `MAX_BROADCAST_CONTENT_BYTES = 4096`, `MAX_BROADCASTS_PER_ORIGIN_PER_WINDOW = 20` |
| `message/` | Message and file chunking | message and file paths present, chunk size 32,000 bytes in `message/file.ts` |
| `routing/` | Route discovery and provenance tracking | `routing.ts`, `route-provenance.ts` |
| `node/`, `sync/` | Peer sync summaries and reconciliation | `store.ts:131` summary by id and TTL only, never content |
| `transport/` | Transport interface plus a UDP implementation used by tests | `transport.ts`, `udp.ts` |

### 2.2 Mobile (`mobile/src/`, 939 lines)

| File | Role |
| --- | --- |
| `frameChannel.ts` | Splits byte arrays into frames, `DEFAULT_FRAME_MTU = 180`, `MAX_CHUNKS = 256`, so a single channel message tops out at 46,080 bytes |
| `androidBleTransport.ts` | Android transport, calls `this.bridge.write(address, frame)` at line 67 |
| `iosBleTransport.ts` | iOS transport, calls `this.bridge.write(peerId, frame)` at line 79 |
| `nativeBle.ts` | JS contract. Declares `write(address, frame)` at line 12 and `notify(address, frame)` at line 13 |
| `nativeIosBle.ts` | iOS contract |
| `peerAuth.ts` | Authenticates a scanned QR payload. It does not encrypt BLE frames |
| `ScanQrScreen.tsx` | QR scan screen |

### 2.3 Native

Android, `mobile/android/app/src/main/java/com/zaycomm/mobile/ZaycommBleModule.kt`:

- GATT server role: creates a service and a characteristic with
  `WRITE`, `WRITE_NO_RESPONSE` and `NOTIFY`, adds the CCCD descriptor, and
  forwards received writes to JS as frame events.
- Oversized writes are dropped silently: `if (value.size > 200) return` style
  guard, with no error frame and no log to the JS layer.
- Central role: scan, connect, discover, enable notifications.
- Method table as compiled: no `write`, no `notify`.

iOS, `mobile/ios/ZaycommBleBridge.swift` and `ZaycommBleModule.swift`:

- Has `write`, `notify`, `send`, `maximumWriteLength`, `startAdvertising`,
  `startScan`, `stopScan`, `connect`, `disconnect`.
- Has never been compiled in CI. `.github/workflows/` contains
  `test.yml`, `android-debug-apk.yml`, `emulator-crash.yml`, `scan-crash.yml`.
  There is no iOS job, and this host is Linux.

---

## 3. Classification

Definitions applied exactly as you set them.

A, complete and tested. B, implemented, partially tested or unverified on real
hardware. C, partial, missing a required half. D, documented only, no working
implementation. E, does not exist.

| # | Component | Class | Evidence and what is missing |
| --- | --- | --- | --- |
| 1 | Identity keys, X25519 handshake | A | `crypto/keys.ts`, `crypto/handshake.ts`, covered by `test/ratchet.test.ts`, `test/session.test.ts` |
| 2 | Ratchet and session sealing | A | `crypto/ratchet.ts`, `crypto/session.ts`, `test/seal.test.ts` |
| 3 | Envelope header authentication | A | `envelope.ts`, TTL excluded by design and documented at line 68 |
| 4 | Fragmentation and reassembly | A | `fragment.ts`, 4096 byte fragments, 30 s max age, tested |
| 5 | Store and forward queue | A | `store.ts`, caps 200 / 50 per neighbour, 1 h max age, dedupe by id |
| 6 | Broadcast with origin rate limit | A | `broadcast.ts`, 4096 byte content cap, 20 per origin per window |
| 7 | Route discovery and provenance | B | `routing.ts`, `route-provenance.ts` exist and are tested in isolation, no multi hop hardware run |
| 8 | Peer sync | B | summary by id and TTL present, no test against a real peer set |
| 9 | BLE receive path, Android | B | GATT server forwards frames to JS; silent drop above 200 bytes is a correctness risk |
| 10 | BLE transmit path, Android | C | JS calls `bridge.write`; the Kotlin module does not define `write` or `notify`. Sending from an Android device throws at runtime |
| 11 | BLE transmit and receive, iOS | C | Swift implements both directions, but the code has never been compiled, so it is unproven, not working |
| 12 | MTU negotiation | D | Not present. Fixed 180 byte frames, no `requestMtu` on Android, no read of the negotiated MTU on iOS at the transport layer |
| 13 | Frame level integrity and replay defence | D | Frames are plaintext at the BLE layer. End to end protection exists at the envelope layer, per frame protection does not |
| 14 | QR pairing | B | `ScanQrScreen.tsx`, `peerAuth.ts` authenticate the scanned payload, no device test recorded |
| 15 | UDP transport | A | `transport/udp.ts`, used by tests |
| 16 | Blockchain or payment code of any kind | E | `grep -rin "beldex\|monero\|send_raw_transaction"` over `src mobile test docs README.md` returns 0 matches |
| 17 | Transaction construction, signing, submission | E | Nothing exists. No key format for BDX, no serializer, no RPC client, no fee logic |
| 18 | Chain state awareness (height, fee, ring members) | E | No daemon client, no cache of chain state |
| 19 | Release engineering for the mobile app | D | No tags, no releases, no published APK in the repository. `android-debug-apk.yml` builds a debug artifact only |
| 20 | iOS build in CI | E | No workflow, no Mac in the build path |

Summary: 8 A, 4 B, 3 C, 3 D, 4 E.

The honest reading: the mesh substrate is real and tested in simulation; the
BLE path is half wired on Android; nothing payment related exists.

---

## 4. The findings that matter most

### 4.1 Android can receive frames and cannot send them (C)

`mobile/src/nativeBle.ts:33` wraps `write: (address, frame) => native.write(...)`,
and `mobile/src/androidBleTransport.ts:67` awaits `this.bridge.write(...)`.
The compiled Android method table is exactly: addListener, connect, disconnect,
openBluetoothSettings, removeListeners, requestEnableBluetooth, startAdvertising,
startScan, stopAdvertising, stopScan. There is no `write` and no `notify`.
Any Android send path therefore raises a TypeError at runtime.

The tests do not catch this because they inject an in memory fake bridge
(`test/mobile-ble-transport.test.ts` builds its own bridge object). The suite
proves the framing and queueing logic, not the device contract. This is the
single most misleading thing in the repository, and it is why we classify the
Android transmit path as C rather than A.

### 4.2 iOS is written and never built (C)

The Swift side is more complete than Android, including write and notify. It has
never been compiled, and there is no iOS CI job. We will not present it as
working.

### 4.3 Fixed 180 byte frames with no MTU negotiation (D)

Android defaults to a 23 byte ATT MTU, and effective write payload is often 20
bytes until `requestMtu` succeeds. The transport assumes 180 and the Kotlin
server silently drops anything above 200. On a real device this converts a
frame size mismatch into lost frames with no error at either end.

### 4.4 Silently dropped oversized writes

The GATT server returns without responding and without notifying JS when a write
exceeds the cap. A fragmented transaction will look delivered to the sender and
vanish at the receiver. For payments, silence is the wrong failure mode.

---

## 5. Beldex: what we verified ourselves

We did not read about Beldex and assume. We downloaded the release and ran it.

Release: v7.0.4, published 2026-09-23, asset `beldex-linux-x86_64-v7.0.4.tar.xz`,
44.1 MB. Archive contents include `beldexd`, `beldex-wallet-rpc`,
`beldex-wallet-cli`, plus the blockchain utility tools.

### 5.1 Verified flags and ports

From `./beldexd --help` and `./beldex-wallet-rpc --help` on the shipped binaries:

    beldexd            --testnet, --regtest, --devnet, --offline, --non-interactive,
                       --fixed-difficulty
    testnet ports      p2p 29090, admin RPC 29091, quorumnet 29095
    mainnet ports      p2p 19090, admin RPC 19091, quorumnet 19095
    wallet-rpc         --testnet, --offline ("Do not connect to a daemon"),
                       --shared-ringdb-dir (/testnet, /devnet, /fake for regtest)

v7 has moved to `--rpc-admin` / `--rpc-public` style binding; the older
`--rpc-bind-port` flag is still accepted but deprecated.

### 5.2 Regtest and devnet are broken in v7.0.4 (VERIFIED)

    ./beldexd --regtest --fixed-difficulty 1 --offline
    E Block with id: <6ea477...>, has invalid version 1.0; current: 1.1 for height 0
    E Failed to add genesis block to blockchain

    ./beldexd --devnet --offline
    E Block with id: <9a284d...>, has invalid version 1.0; current: 7.7 for height 0

Both fail at genesis generation. The hardcoded genesis block carries
version 1.0 while the hard fork table for those networks expects 1.1 (regtest)
and 7.7 (devnet). A local self contained chain therefore cannot be started on
the shipped binaries. Evidence: evidence/regtest-fail.log,
evidence/devnet-fail.log.

Consequence for us and for you: any PoC plan that says "we will test on a local
regtest chain" is not executable today. This is worth an issue on beldex, and
it is why milestone M0 includes confirming testnet access rather than assuming
we can spin up our own chain.

### 5.3 Testnet boots, mines, and funds a wallet (VERIFIED)

    ./beldexd --testnet --offline --non-interactive --fixed-difficulty 1
              --data-dir ... --p2p-bind-port 29090 --rpc-admin 127.0.0.1:29091

Result: `nettype: testnet`, `height` climbed from 1 to 329 in under a minute of
solo mining at difficulty 1, `get_balance` reported
`1,400,000,662,032,555,751` atomic units. Address format observed:
`9yAaG9...xJXtyxB`, 95 characters, leading `9`.
Evidence: evidence/testnet-mine.log.

Two useful facts fall out:

- A testnet chain can be funded without a faucet, by solo mining. That removes
  the usual "we are waiting for testnet coins" delay from the schedule.
- The block reward on that chain implies a large emission, and the dynamic fee
  is derived from it. A 1 BDX transfer was quoted `97.32 BDX` in fees. Fees are
  chain state, not a constant, so an offline device cannot compute a valid fee
  without data from the online side. This shapes the protocol in section 7.

### 5.4 Decimals, verified empirically (VERIFIED)

`beldex-wallet-cli` printed the same balance as
`1400000662.032555751`, against `1,400,000,662,032,555,751` atomic units.
Therefore 1 BDX = 1,000,000,000 atomic units, nine decimals. The header in
`cryptonote_config.h` carries `CRYPTONOTE_DISPLAY_DECIMAL_POINT 9` only in a
comment, so the constant lives elsewhere; the empirical value is what matters
and it is confirmed twice, by the CLI display and by the balance ratio.

### 5.5 A real transaction was constructed offline (VERIFIED)

With the wallet open and the daemon refusing to relay, we called
`transfer` with `do_not_relay: true`, `get_tx_hex: true`,
`get_tx_metadata: true`:

    amount            1,000,000,000 atomic (1 BDX)
    fee               97,320,000,000 atomic (97.32 BDX, testnet artifact above)
    tx_hash           d401f86376d0fdfb1b4f939c82f01a15862437efb435b00d181f73e9adfef7fd
    tx_blob           1,865 bytes
    tx_metadata       5,207 bytes
    unsigned_txset    empty, see below

Evidence: evidence/tx1.json, evidence/tx-sizes.txt, evidence/tx_blob.hex.

Note on `unsigned_txset`: it is empty when the wallet holds the spend key,
because `do_not_relay` returns an already signed blob. The unsigned set only
appears for a view key only wallet. The protocol design must therefore assume
the signed blob is the thing that travels, and treat the unsigned set as an
optional second mode.

`priority: 0` is rejected by v7.0.4 with `Invalid priority`, and so are 2 and 3
in our runs. Only `priority: 1` was accepted. Worth confirming with the team,
because the published parameter documentation is ambiguous on the range.

### 5.6 Submission of that blob failed, and we could not clear it (UNVERIFIED)

`send_raw_transaction {tx_as_hex}` and the wallet's own `relay_tx` both failed
on our self mined testnet chain with
`Verification failed ... Invalid outputs`. A plain relayed transfer from the
wallet failed with the same reason, so the fault is in our synthetic chain, not
in the blob. Mining 180 further blocks and refreshing did not change it.

We are not going to dress this up: the last leg, submit, is unproven on our
side. It is the first thing M0 fixes, using a Beldex hosted testnet node
instead of a self mined chain. We record the reason codes as evidence
(`invalid_output`, `not_relayed`, `untrusted: false`) because they show the
daemon does validate and does refuse, which is the behaviour a payment system
needs.

Because the baseline submission failed, our tamper test is not conclusive
either: a modified blob was rejected, but so was the untouched one, so we cannot
attribute the rejection to signature checking. It is reported as inconclusive,
not as a pass.

### 5.7 Bounds from source and from the running daemon

    MAX_TX_SIZE                 1,000,000 bytes
    block_size_limit             600,000 bytes (from get_info on our node)
    FEE_QUANTIZATION_DECIMALS    8
    wallet-rpc cold signing      transfer / sign_transfer / submit_transfer / relay_tx
                                 with unsigned_txset, signed_txset, tx_data_hex
                                 (confirmed present in the RPC reference)

Practical implication: a 1,865 byte blob is 3 percent of the block size limit,
so there is no chain level obstacle to carrying these transactions over a
low bandwidth link.

---

## 6. Beldex components we could reuse

This is the part that decides whether this is a three week job or a four month
job, so it is stated plainly.

Reusable, VERIFIED:

1. `beldex-wallet-rpc` as the signer and constructor. It exposes exactly the
   primitive the protocol needs: build without relaying, sign separately, submit
   separately. Two of the three calls were exercised here.
2. `beldexd` admin RPC as the chain state source: `/get_info`,
   `/get_fee_estimate`, `/send_raw_transaction`, `/get_transactions`.
3. The serialized transaction format itself. Because `tx_blob` is opaque bytes,
   Zaycomm never needs to implement RingCT serialization. It transports bytes
   and lets Beldex parse them. This is the single biggest scope reducer in the
   whole plan, and it is why the budget is a few thousand rather than tens of
   thousands.

Reusable with work, INFERRED:

4. `libbeldex_coin.so` plus the JNI and ObjC++ wrappers shipped in
   `beldex-flutter-wallet` (`beldex_coin/android/jni/beldex_jni.cpp`,
   `beldex_coin/ios/Classes/beldex_api.cpp`). These prove that a native mobile
   binding to the wallet library is possible and show the build pattern.
5. The Dart surface in that repository. We read it: it exposes wallet lifecycle
   and sync, and the JNI file we inspected is 135 lines covering listener setup
   only. It does not hand us a documented "create and sign transfer" call from
   Kotlin or Swift.

Not reusable, and this is the honest limit:

6. `beldex-wallet-rpc` is a desktop binary. There is no Android or iOS build.
   A phone cannot run it. On device signing therefore requires either embedding
   the C++ wallet library behind our own JNI or Swift wrapper (real work, real
   risk, and the public bindings do not demonstrate the transfer path), or
   keeping the signer on a second device.

That fork is the main structural decision in the proposal, and section 9 prices
it as two options rather than pretending it away.

---

## 7. End to end design

### 7.1 Actors

    A  sender phone, online at some point, may go offline
    B  courier phone, always offline, carries bytes between A and the network edge
    R  relay set, any Zaycomm nodes, untrusted for payment purposes
    N  Beldex node, trusted only for chain state and submission
    S  signer, where the spend key lives (option A: desktop wallet-rpc;
       option B: embedded library on A)

### 7.2 Flow

    1  A composes the payment: destination address, amount in atomic units,
       and a memo (optional).
    2  A obtains chain context from the last trusted snapshot it holds:
       chain height, fee estimate, and, for the split mode, the decoy ring.
       Staleness is bounded by a signed snapshot with a maximum age.
    3  A builds the transaction with the signer. Full wallet mode: construct and
       sign in one call, producing tx_blob. Split mode: view key wallet produces
       unsigned_txset, spend key wallet signs it offline, producing signed_txset.
    4  The payment is sealed in a Zaycomm transaction envelope, not in a chat
       message: type TX_SUBMIT, carrying tx_id (hash), blob, blob length, expiry
       height, fee, and the sender's signature over the whole record.
    5  The envelope is fragmented (4096 byte fragments) and framed (180 byte
       frames) and handed to B over BLE.
    6  B carries it. Every hop stores it under a message id; duplicates are
       dropped at ingest by id, and additionally by tx_id, which is what stops
       two different envelopes carrying the same transaction.
    7  At the network edge, a Zaycomm node with internet reaches N and calls
       send_raw_transaction. It records the daemon's verdict verbatim.
    8  The verdict envelope, status, reason codes, and the accepted tx hash,
       travels back the same way and terminates at A. A marks the payment
       settled, rejected, or expired.

### 7.3 What is reused, what is new

Reused unchanged: ratchet and session, envelope authentication, fragmentation,
store and forward queue, dedupe by message id, routing, sync.

New code, and nothing more:

    src/payment/beldex/types.ts        address parse and validate, atomic amounts
    src/payment/beldex/txmodel.ts      payment record, states, transitions
    src/payment/beldex/rpc.ts          minimal JSON RPC client, three calls
    src/payment/beldex/envelope.ts     TX_SUBMIT and TX_VERDICT envelope types
    src/payment/beldex/queue.ts        dupe by tx_id, expiry by height and wall clock
    src/payment/beldex/verify.ts       verdict parsing, including reason codes
    mobile/android native write+notify and MTU negotiation
    mobile/android JS contract alignment with nativeBle.ts
    ios build lane

Deliberately out of scope: implementing RingCT, ring selection, or consensus
rules. We transport and submit bytes; Beldex does the cryptography.

### 7.4 Sizes and timings, measured not guessed

    tx_blob              1,865 bytes  -> 11 frames of 180, or 1 fragment
    tx_metadata          5,207 bytes  -> 29 frames, or 2 fragments
    frame channel limit  46,080 bytes per message (180 x 256)
    store and forward    1 hour max age, 200 messages total

A payment therefore fits in a single 4 KiB fragment in the common case, which
is the difference between a two second handover and a thirty second one.

---

## 8. Threat analysis

Each item states the mechanism and where it lives in the code, not just an
intention.

Duplicate delivery. Two layers. Envelope ingest drops repeated message ids in
the store (`store.ts`, dedupe by id at accept). Payment layer drops repeated
tx_id. The second layer matters because the same transaction can legitimately
arrive inside two different envelopes, and only the hash dedupe catches that.

Stale transactions. Every payment carries an expiry height and an expiry wall
clock. A courier that has been offline past the expiry does not deliver; it
drops and reports. Rationale: a transaction whose ring references are older than
the wallet's tolerance will be rejected at submit anyway, and carrying dead
weight through a mesh costs battery and spectrum.

Double spend. Zaycomm cannot prevent it, and must not claim to. What it can do
is make the first successful submission visible: the verdict envelope records
the accepted hash, and a second blob spending the same inputs is rejected by
the node, not by us. The UX rule we will implement is: a payment is not
"settled" until a verdict returns from the network edge. Until then it is
"carried".

Conflicting transactions. Two blobs spending the same output. The mesh may carry
both. The node accepts one. The loser returns `Verification failed`, and that
verdict reaches the sender with the reason codes intact, so the user learns
which payment failed rather than seeing a silent no.

Expiry and retry. Retries are allowed only with the identical blob, never a
rebuilt one, because a rebuild reselects ring members and creates a genuine
conflict. The retry key is the tx_id. Rebuilding is a user action after a
failure verdict, not automatic behaviour.

Chain state revalidation. The submitter checks the blob against the node before
submission: parse, hash, and compare the hash to the one in the envelope. A
mismatch is a hard stop. This is cheap and catches transport corruption early.

Modified payloads. The envelope is authenticated by the ratchet AEAD, so a courier
that mutates bytes breaks the seal and the envelope is discarded without being
stored. Independent of that, the node verifies signatures and refuses invalid
outputs, which we observed in our runs. The residual risk is truncation, which
we treat as a framing error and a drop, and the 30 second fragment age bound
stops a slow drip attack from holding memory.

Replay. Three separate cases, and they need three answers. Replaying an envelope
at the mesh layer is caught by message id dedupe. Replaying a transaction at the
network layer is caught by the node: key images are spent, and the second
submission fails. Replaying a verdict back toward the sender could mislead the
UI, so verdicts are bound to the payment's tx_id and a nonce, and a verdict for
an unknown or already settled tx_id is ignored.

What we will not claim: that BLE makes a transaction valid, that a courier
cannot drop a payment, or that a mesh can prove absence of double spend. The
chain is the arbiter. Zaycomm carries bytes and reports verdicts.

---

## 9. Milestones and budget

Rate used throughout: 40 USD per hour, senior integration engineering.
Two options, because section 6.6 is a real fork.

### Option A, transport plus desktop signer (recommended first phase)

The spend key stays on a laptop running `beldex-wallet-rpc --offline`. Phones
carry signed blobs. This delivers a working, honest offline payment demo without
touching the mobile crypto boundary.

| M | Scope | Hours | Cost | Deliverable | Acceptance |
| --- | --- | --- | --- | --- | --- |
| M0 | Environment and interface lock. Beldex testnet access, funded testnet wallet, fee and priority behaviour confirmed, decimals and address format written down, risk register | 20 | 800 | Interface note, testnet runbook, funded wallet | A transfer submitted and confirmed on Beldex testnet from a script, hash recorded |
| M1 | Beldex payment core in TypeScript: address parse, atomic amounts, RPC client, tx model, verdict parser, unit tests against recorded RPC fixtures | 40 | 1,600 | `src/payment/beldex/*`, tests | 30+ unit tests, recorded fixtures, no network in unit tests |
| M2 | Transport completion: Android native `write` and `notify`, MTU negotiation, oversized write returns an error instead of silence, JS contract matched to native, iOS build lane | 55 | 2,200 | Kotlin and Swift changes, CI job | Send and receive between two Android phones, 4 KiB payload, zero silent drops |
| M3 | Offline payment over BLE and mesh: TX_SUBMIT and TX_VERDICT envelopes, dedupe by tx_id, expiry, revalidation, adversarial tests | 45 | 1,800 | End to end path, test suite | Two phone demo: phone A offline builds and signs, BLE to B, B submits, verdict returns, hash matches |
| M4 | Hardening and handover: docs, demo video, reproducible harness, known limits | 20 | 800 | Docs, video, report | A reviewer reproduces the demo from the runbook alone |
| | Total | 180 | 7,200 | | |

Buffer 5 percent: 360. Option A total: 7,560 USD for 189 hours.

### Option B, signer on the phone (the full ask)

Adds embedding Beldex's wallet library behind a JNI wrapper so the phone itself
holds the spend key and signs.

| M | Scope | Hours | Cost |
| --- | --- | --- | --- |
| M0 to M4 | As above | 180 | 7,200 |
| M5 | JNI wrapper around wallet2: key storage in Android Keystore, build for arm64 and x86_64, sign a transaction produced on device, iOS equivalent if a Mac is available | 80 to 120 | 3,200 to 4,800 |
| | Total | 260 to 300 | 10,400 to 12,000 |

Option B is honestly priced above the 9,000 USD starting point, because the
public bindings do not contain the transfer path and we would be writing it. If
the programme needs to stay at 9,000, the correct move is Option A plus a scoped
feasibility spike (16 hours, 640 USD) to decide whether M5 is a two week job or
a six week job.

### Independence

M1 does not depend on M2. If testnet access stalls, M1 still lands. If Android
hardware is unavailable, M2 can proceed on iOS or on the UDP transport with the
same envelope code, and the demo becomes two laptops plus one phone.

---

## 10. Assumptions that move the estimate

1. Testnet access. If Beldex provides a testnet node and a funded wallet, M0 is
   20 hours. If we must run our own node, add 8 hours. If regtest is required
   and the genesis bug in 5.2 must be patched, add 40 hours and an upstream
   conversation. VERIFIED basis for the regtest failure, so this is not
   speculative.
2. Hardware. Two Android phones with BLE, available to us. Without them, M2 and
   M3 slip entirely; there is no emulator substitute for BLE radio behaviour.
3. Desktop signer acceptable for phase one. If the programme requires on phone
   signing from day one, read Option B, 10,400 to 12,000 USD.
4. Fee and priority semantics. We observed `priority: 1` only. If Beldex
   intends a different mapping, M1 changes by a few hours, not weeks.
5. View key only mode. If the split signing flow matters for the demo, add 12
   hours to M1 for unsigned_txset handling and its failure cases.
6. iOS. No Mac in our path. iOS is written but cannot be certified here; adding
   a Mac and a build lane is 8 to 12 hours plus hardware, outside this budget.

---

## 11. Community evidence

Stated as it is, because you asked for no invention.

Existing adoption: none. Zaycomm has no users, no deployments, and no
partnerships to point at. The repository has 23 commits by one person across
five days, no tags, and no releases. It is a prototype with a tested core, not a
product with traction.

What is real and checkable:

- 46 test files, 249 tests, green on this machine today (evidence/vitest.log).
- Four CI workflows, including an Android debug APK build.
- A working mesh core with authenticated envelopes, fragmentation, store and
  forward, rate limited broadcast, and routing, all in a 3,619 line core.
- A working Beldex v7.0.4 environment built from your release today, with
  testnet mining, a funded wallet, and an offline constructed transaction of
  1,865 bytes.

What is not real yet: any payment code, any BLE send on Android, any iOS build,
and any verified Beldex submission.

Future opportunity, clearly labelled as opportunity: offline crypto payments are
useful wherever connectivity is intermittent or metered. We are not going to
claim a user count to make that sound bigger than it is.

---

## 12. Questions that must be answered before M0 closes

1. Is there a Beldex hosted testnet node and a funded testnet wallet available
   to us, and what is the endpoint? This is decision blocking: it changes M0 by
   a day and changes the demo substrate.
2. Is the regtest genesis defect in 5.2 known, and is a fix expected in v7.0.5?
   We can work around it, but we would rather not carry a patch.
3. `priority` accepts only 1 in v7.0.4 and rejects 0, 2 and 3. What is the
   intended mapping, and should integrations pin a priority?
4. Does Beldex want the offline flow to carry the signed blob (full wallet,
   `do_not_relay`) or the unsigned set with separate signing (view key only
   wallet)? This determines the envelope payload and the UX.
5. Is on device signing through `libbeldex_coin` supported for third parties,
   and is there a documented transfer call, or is the JNI layer internal? This
   is the difference between Option A and Option B in section 9.
6. Fee policy for offline flows: should we carry a fee snapshot from the online
   side, or request a fee at submission time and accept the small risk of a
   mismatch? Our testnet fee was 97.32 BDX for 1 BDX sent, which is a chain
   state artifact and not a policy, but it proves the fee is not computable
   offline.
7. Confirmation depth that Beldex considers settled for a grant demo. One
   confirmation is fast and weak; ten is slow and defensible.

---

## Appendix: reproduction

    # vitest
    cd /root/zaycomm && npx vitest run
    # 46 files, 249 tests, pass

    # Beldex binaries
    curl -L -o bdx.tar.xz \
      https://github.com/Beldex-Coin/beldex/releases/download/v7.0.4/beldex-linux-x86_64-v7.0.4.tar.xz
    tar -xJf bdx.tar.xz

    # regtest failure, reproducible in seconds
    ./beldexd --regtest --fixed-difficulty 1 --offline --data-dir /tmp/rt
    # E Block with id ... has invalid version 1.0; current: 1.1 for height 0

    # testnet, self funded
    ./beldexd --testnet --offline --no-igd --non-interactive \
      --fixed-difficulty 1 --rpc-admin 127.0.0.1:29091 --data-dir /tmp/tn
    ./beldex-wallet-rpc --testnet --non-interactive \
      --daemon-address 127.0.0.1:29091 --trusted-daemon \
      --rpc-bind-port 29092 --disable-rpc-login --wallet-dir /tmp/w
    # create_wallet, get_address, start_mining {threads_count: 1}
    # then transfer with do_not_relay, get_tx_hex, get_tx_metadata

All outputs quoted above are in /root/beldex-proposal/evidence/.


## Final execution session, 2026-11-02T13:07:59Z

Superseding summary of the last session. Details in `IMPLEMENTATION_LOG.md` and
`PROTOTYPE_REPORT.md`.

- Fee diagnosis completed and made arithmetic: testnet rate 0.04 BDX/byte, one
  932-byte input costs 37.30 BDX to spend, block reward 1 BDX. No output on the
  private chain can pay for itself, so settlement there is impossible at any
  balance. Table in `evidence/09-fee-economics.md`.
- Official Beldex testnet investigated again: faucet pays 205 tBDX (would clear
  the bar), explorer is IPv6-only behind Cloudflare, no public daemon RPC, and
  the v7.0.4 daemon gets zero peers from this host. 2.2 GB free disk cannot hold
  the chain either. Blocker recorded, no funds requested, nothing broadcast.
- Fixed: fee-scale under-read that silently zeroed the fee floor; probe timeout;
  a 3 s child-process watchdog that made the suite flaky under CPU load.
- Verified: full suite 53 files / 334 tests, clean `tsconfig.beldex.json`
  typecheck, chain frozen at 8,855, wallet synced with 6,856 BDX spendable.
- Delivered: IMPLEMENTATION_LOG.md, PROTOTYPE_REPORT.md, GRANT_RESPONSE.md,
  evidence 09-11, and the full video-production package with five stills.
- Honest status: pipeline stages 1-6 demonstrated on loopback, stage 7 refused
  by a real daemon, stage 8 unreached. No physical BLE, no confirmed payment, no
  users.
