# Shot list

Three columns: what to capture, how, and what it proves. Order matches
`DEMO_SCRIPT.md`. 1080p, 30 fps, terminal at 16-18 px monospace, dark theme.

| # | Shot | How to capture | Proves | Duration |
|---|---|---|---|---|
| 1 | Title card | editor / motion | framing | 6 s |
| 2 | Test suite passing | screen record `npx vitest run` in `/root/zaycomm-dev` | 53 files, 334 tests | 20 s |
| 3 | Typecheck clean | screen record `npx tsc -p tsconfig.beldex.json --noEmit` | no type errors | 8 s |
| 4 | Signed tx JSON | `python3 -m json.tool evidence/tx1.json`, cursor on fee and hash | a real signed tx exists | 20 s |
| 5 | Blob size record | `cat evidence/tx-sizes.txt` | 1,865-byte blob, 1,024, 97.32 BDX | 8 s |
| 6 | Pipeline run | `npx tsx scripts/beldex-demo.ts --daemon http://127.0.0.1:28081/json_rpc` | stages 1-6 end to end | 45 s |
| 7 | Envelope + chunk log | scroll the pipeline output: sha256, 24 chunks, drop, duplicate | transport correctness | 20 s |
| 8 | Receiver verification | scroll to the decoded record | hash and fields match | 15 s |
| 9 | Daemon refusal | same output, the refusal line | submit was really attempted | 15 s |
| 10 | Fee economics | `cat evidence/09-fee-economics.md`, pan the table | why settlement is blocked | 30 s |
| 11 | Chain state | `curl -s .../get_info` piped to `python3 -m json.tool` | height 8,855, tx_pool 0 | 10 s |
| 12 | Budget slide | from `GRANT_RESPONSE.md` section A | milestones and total | 20 s |

Stills available in `assets/` if a shot cannot be recorded live (see
`ASSETS_INDEX.md` for provenance): tests, pipeline tail, fee table, tx record.

Do not film the wallet password, `pw2.txt`, or any key file. If the terminal
history shows them, clear the screen before recording.
