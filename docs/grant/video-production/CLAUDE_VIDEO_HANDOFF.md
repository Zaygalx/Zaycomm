# Claude: video production handoff

You are producing the demonstration video. Everything you need is in this
directory and in `/root/beldex-proposal/evidence/`. The engineering is finished
and tested; what remains is filming it honestly.

## The one rule

The prototype does not settle a payment on any real network. Do not say it does.
The transfer on screen is **loopback**, not Bluetooth. If either claim slips in,
the video becomes false and the grant is at risk.

## What you can show, safely

1. 334 tests passing, 53 files (`npx vitest run` in `/root/zaycomm-dev`).
2. Clean typecheck (`npx tsc -p tsconfig.beldex.json --noEmit`).
3. A genuinely signed Beldex transaction, fee 97.32 BDX, blob 1,865 bytes, hash
   `d401f863...dfef7fd` (`evidence/tx1.json`).
4. The full pipeline through stages 1-6 with real hashes, chunk counts, an
   injected drop and duplicate, and a receiver that re-verifies.
5. The daemon refusing submission, verbatim.
6. The fee arithmetic that explains the refusal.
7. The budget breakdown.

## What you must not claim

- Physical BLE. Say "loopback transport, the same code path the BLE link drives".
- Confirmation or settlement.
- Users, testers, community traction: the honest number is zero.
- That the private chain is the official Beldex testnet.

## Commands that produce the on-camera output

    cd /root/zaycomm-dev
    npx vitest run
    npx tsc -p tsconfig.beldex.json --noEmit
    python3 -m json.tool /root/beldex-proposal/evidence/tx1.json
    cat /root/beldex-proposal/evidence/tx-sizes.txt
    npx tsx scripts/beldex-demo.ts --daemon http://127.0.0.1:28081/json_rpc
    cat /root/beldex-proposal/evidence/09-fee-economics.md

### Closeout material added 2026-11-02 13:45 UTC

Three new artifacts are safe to film and are on disk:

- `evidence/12-tests-closeout.log` - the third clean suite run, 334 tests at
  13:32:04. If you film a terminal, film this one.
- `evidence/13-official-testnet-closeout.md` - why no official-testnet
  transaction exists: the released binary's own testnet seeds refuse TCP. This
  is the honest answer to "why not on the real testnet", and it is stronger
  evidence than a shrug.
- `evidence/15-appv2-bundle.log` - the Android app bundles, exit 0, 3.2 MB. Say
  "the app builds"; do not say "the app runs on a phone", because that was never
  done here.

Film the console output of the run directly. `evidence/07-zcom-session.log` was
an unrelated terminal capture and has been deleted (it contained a command that
read the wallet password file). Do not recreate or reference it.

## Services

The private chain and wallet are running on this host:

    beldexd          rpc 28081 (offline, testnet, fixed difficulty 1, frozen at 8,855)
    beldex-wallet-rpc rpc 29083, wallet dir /root/beldex-test/wallets, wallet "poc2"

If they are down, start them with the commands in `PROTOTYPE_REPORT.md` section
6. Never print `/root/beldex-test/pw2.txt` and never show a key file.

## Structure

Follow `DEMO_SCRIPT.md` scene by scene; `SHOT_LIST.md` gives capture method and
duration; `TECHNICAL_EXPLANATION.md` has the voice-over facts and the three
questions a reviewer will ask; `ASSETS_INDEX.md` lists real stills and their
provenance.

Runtime target 3:30. If time is short, cut Scene 5 and shorten Scene 6; never cut
Scene 6's honesty sentences.

## Style

Plain terminal, dark theme, 16-18 px monospace, no music under narration, no
zooms that hide numbers. Every number on screen must be legible and must exist
in `evidence/`.
