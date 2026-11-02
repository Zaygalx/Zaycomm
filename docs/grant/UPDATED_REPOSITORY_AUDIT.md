# Updated Zaycomm audit, post recovery

Supersedes the earlier audit wherever the repository changed. Date 2026-11-02.
Baseline: `f83adc2` on main, fresh clone at `/root/zaycomm-dev`, dependencies
installed with `npm ci`, suite executed on this machine.

## 1. Three snapshots compared

    A   /root/zaycomm          shallow clone, 23 commits, HEAD 94410cc (2026-10-05)
    B   Zaygalx/Zaycomm main   full history, 323 commits, HEAD f83adc2 (2026-10-08)
    C   /root/zaycomm-dev      fresh clone of B, npm ci, suite run

A is an ancestor of B (`94410cc..main` empty), so no work exists only in A and
nothing was lost. B and C are byte identical: the object fingerprints of
`main test v1.0 v1.0.1` match exactly on both sides, and the working tree is
clean.

## 2. What the 8 new commits actually contain

    .github/scripts/zaycomm-ui-capture.sh       +90   new
    .github/workflows/zaycomm-ui-capture.yml   +110   new
    film/ZAYCOMM-DEMO-SHOTLIST.md               +94   new
    film/clock-in-style-render-plan.md          +34   new
    mobile/AppV2.tsx                             +3 -2 changed

No changes to `src/`, no changes to `test/`, no changes to any native file, no
changes to `package.json`, `package-lock.json` or `mobile/package.json`. So:
no new dependencies, no deleted files, no architecture change, no new tests, no
new Beldex related functionality. The delta is demo filming scaffolding plus one
UI edit, and that UI edit is broken, see 3.

The five workflows now present: `test.yml`, `android-debug-apk.yml`,
`emulator-crash.yml`, `scan-crash.yml`, `zaycomm-ui-capture.yml`. None runs a
TypeScript typecheck. That omission is how section 3 shipped.

## 3. Regression at HEAD, found by this audit

`205b99e` "revert: keep Zaycomm UI unchanged" deleted the state declarations for
the crypto demo, deleted `runProtocolDemo`, and dropped the ratchet and message
imports. It did not delete the demo card JSX in the Chats screen.

At `f83adc2`, `mobile/AppV2.tsx` therefore references five identifiers that are
declared nowhere in the file:

    demoPhase   11 uses, 0 declarations
    demoCipher   3 uses, 0 declarations
    demoOpened   2 uses, 0 declarations
    demoPlain    1 use,  0 declarations
    runProtocolDemo  1 use, 0 declarations

Consequences: `tsc --noEmit` fails, and rendering the Chats tab throws
`ReferenceError: demoPhase is not defined`. The 249 test suite passes anyway
because no test imports `AppV2` and CI runs no typecheck. This is exactly the
class of defect the earlier audit warned about with the BLE mocks: green tests,
broken app.

Status: not yet fixed. Planned first change of the implementation phase, restored
by removing the orphaned card, which matches the stated intent of the revert.

## 4. Revalidated classifications

Everything below was rechecked against B/C, not carried forward.

Class A, complete and tested: identity keys and X25519 handshake, ratchet and
session sealing, envelope header authentication (TTL at `envelope.ts:14`, excluded
from AEAD at `:68`), fragmentation (4096 byte fragments, 30 s max age, 2 MiB
pending cap), store and forward (3600 s, 200 total, 50 per neighbour, dedupe by
message id), broadcast with origin rate limit, UDP transport. `src/` is 3,619
lines, `mobile/src/` is 939 lines, 46 test files.

Class B: routing and route provenance, peer sync, QR pairing, Android BLE receive.

Class C: Android BLE transmit, iOS BLE.

Class D: MTU negotiation, frame level integrity, release engineering.

Class E: Beldex anything, iOS build lane.

## 5. Android transmit: confirmed absent, and never existed

    grep -r "writeCharacteristic|WRITE_TYPE|requestMtu|setValue" mobile/android  -> 0 hits
    ZaycommBleModule.kt is 34 lines; all 5 Kotlin files are 248 lines

`nativeBle.ts` declares both `write` and `notify` on the native interface
(lines 12 and 13) and forwards `write` at line 33.

The exported React method table at HEAD:

    addListener, connect, disconnect, openBluetoothSettings, removeListeners,
    requestEnableBluetooth, startAdvertising, startScan, stopAdvertising, stopScan

No `write`, no `notify`, no MTU request. `nativeBle.ts` declares `write` and
`androidBleTransport.ts:67` awaits it, so every Android send path rejects at
runtime. Rechecked against the August branch `archive/pr-7-qr-repair`, which did
touch this module: same ten methods, no write. The defect is original, not a
regression, and there is no historical implementation to recover.

## 6. iOS: worse than previously reported

    mobile/ios contains Info.plist, ZaycommBleBridge.swift, ZaycommBleModule.swift

There is no `.xcodeproj`, no `.xcworkspace`, no `Podfile` anywhere in the
repository. So iOS is not "unvalidated because there is no Mac". There is no app
target to build at all. The Swift code does implement what Android lacks
(`write`, `notify`, `maximumWriteLength`, `notifySubscribers`), and it is 523
lines, so it is the reference implementation for the Android work, but it cannot
be compiled here or by Beldex's CI until an Xcode project exists.

## 7. Beldex

`git grep -il beldex` over main and over test: 0 files. The repository has no
blockchain dependency of any kind. That confirms the earlier finding on the
recovered, complete history rather than a shallow snapshot.

## 8. Test baseline

    command   npm ci && npx vitest run    (node 22.23.4, vitest 4.1.10)
    result    46 files, 249 tests, all passed, 67.41 s

Earlier run on the shallow clone took 82 s; the difference is filesystem cache,
not code. No regressions relative to A, because A and B agree on every file
except the five in section 2.

## 9. Corrections to the earlier audit

    commits      23 -> 323. The old clone was shallow; the prior figure was the
                 grafted window, not history.
    dates        the prior audit implied 2026-10-28..11-01. Actual commit dates
                 are 2026-08-01..2026-10-08. The 23 visible commits were
                 2026-10-01..10-05.
    tests        249 pass, unchanged, revalidated on a clean install
    iOS          previously "unvalidated". Actually unbuildable: no project file
    HEAD state   previously assumed working. Actually broken on the Chats tab.

## 10. Baseline for implementation

Source of truth: `github.com/Zaygalx/Zaycomm`, branch `main`, `f83adc2`.
Development clone: `/root/zaycomm-dev`. Suite green at 249 tests. Known defects
to fix before Beldex work can be demonstrated on a device: the AppV2 regression,
the missing Android write/notify/MTU path, and the absent iOS build target.
