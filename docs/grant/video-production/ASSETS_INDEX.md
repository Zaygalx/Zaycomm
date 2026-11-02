# Assets index

Provenance for every visual. "Render" means a PNG generated from the real file
named beside it, not a mock-up: the text in the image is the text on disk.

## Stills in `assets/`

| File | Source of truth | What it shows |
|---|---|---|
| `assets/01-tests.png` | `evidence/11-tests-final.log` | 53 files, 334 tests passed, 13:08:31 |
| `assets/02-pipeline.png` | `evidence/04-pipeline-run.log` | envelope hash, 24 chunks, drop/duplicate, decoded record |
| `assets/03-refusal.png` | `evidence/05-e2e-attempt.log` | the daemon's fee escalation refusal, verbatim |
| `assets/04-fee-table.png` | `evidence/09-fee-economics.md` | the divergence table |
| `assets/05-tx-record.png` | `evidence/tx-sizes.txt`, `evidence/tx1.json` | hash, amounts, blob size |

## Machine-readable evidence (usable in overlays)

| File | Content |
|---|---|
| `evidence/01-get_version.json` | Beldex v7.0.4 |
| `evidence/02-wallet-methods.json`, `03-daemon-methods.json` | RPC surface |
| `evidence/04-pipeline-run.json` | stages 1-7 with hashes, sizes, timings |
| `evidence/tx1.json`, `tx_blob.hex`, `tx-sizes.txt` | the signed transaction |
| `evidence/06-tests-verify.log`, `vitest.log` | test run |
| `evidence/08-fee-probe.log`, `10-fee-probe-frozen.log` | fee probes |
| `evidence/09-fee-economics.md` | measured constants and the table |
| `evidence/devnet-fail.log`, `regtest-fail.log` | private-chain modes refused by v7.0.4 |

## Closeout additions (2026-11-02 13:45 UTC)

Not stills, but filmable evidence the editor may use as inserts:

| File | What it shows |
|---|---|
| `../evidence/12-tests-closeout.log` | 334 tests passing, third clean run, 13:32:04 |
| `../evidence/13-official-testnet-closeout.md` | why no testnet settlement: the released seeds refuse TCP |
| `../evidence/15-appv2-bundle.log` | Android release bundle, exit 0, 3.2 MB |

## Purged

`evidence/07-zcom-session.log` was an accidental capture of an unrelated
interactive terminal (63k lines) that included commands reading the wallet
password file. It was deleted rather than shipped or redacted. Nothing depended
on it; the pipeline log is `evidence/04-pipeline-run.log`.

## Not available

- No phone screenshots: no Android device or emulator on this host, and the app
  has no runnable web target here. Do not fake one.
- No BLE capture: no radio in this environment.
- No block explorer shot: no transaction was confirmed.

If a still is needed where none exists, show the file itself on screen instead of
composing an image.
