# Demo script: Zaycomm x Beldex

Narration-ready. Target length 3:30 (2:45 if the fee section is cut to one line).
Every number below is a measured value from `evidence/`; nothing needs to be
invented on camera.

Rule for the whole video: the transfer you see is **loopback**, not radio.
Say "loopback" once, explicitly, and never show a phone-to-phone claim you have
not filmed.

## Scene 1, The problem (0:00-0:25)

Narration:
"A Beldex payment normally needs both devices online at once. If the sender has
no connection, the payment does not happen. Zaycomm moves the signed transaction
instead of the coins: one device signs, the transaction travels offline, and
anything with a connection later relays it."

Visual: title card, then `evidence/04-pipeline-run.json` opened in an editor with
the stage list visible.

## Scene 2, What is actually built (0:25-0:55)

On screen: `npx vitest run` in `/root/zaycomm-dev`.

Expected output, real:

    Test Files  53 passed (53)
         Tests  334 passed (334)

Narration: "334 automated tests across 53 files cover the envelope, chunking,
acknowledgement, deduplication, approval binding, fee floor, duplicate
submission and RPC timeouts."

Then `npx tsc -p tsconfig.beldex.json --noEmit` returning with no output,
narrated as "clean typecheck, no errors".

## Scene 3, A real signed transaction (0:55-1:25)

On screen: `python3 -m json.tool evidence/tx1.json` (or `cat evidence/tx-sizes.txt`).

Real values to point at:
- amount 1.000000000 BDX
- fee 97.320000000 BDX
- blob 1,865 bytes
- tx hash `d401f86376d0fdfb1b4f939c82f01a15862437efb435b00d181f73e9adfef7fd`

Narration: "This transaction was signed by beldex-wallet-rpc with
`do_not_relay`, so the daemon never saw it. It exists only as bytes."

## Scene 4, Packaging and the offline hop (1:25-2:05)

On screen: `npx tsx scripts/beldex-demo.ts --daemon http://127.0.0.1:28081/json_rpc`

Real numbers from `evidence/04-pipeline-run.json`:
- envelope 3,984 bytes, sha256 `180ecf89...24f991`
- 24 chunks, 25 frames, 4,356 bytes over the link
- 1 chunk dropped, 1 duplicated on purpose
- 1,511 ms
- receiver reassembles, discards the duplicate, retransmits the loss, and
  re-derives the same hash

Narration: "Chunks are acknowledged per frame. A dropped chunk is retransmitted;
a duplicated one is discarded. The receiver never trusts the sender's summary,
it re-hashes the bytes it received."

If asked on camera: this run uses the loopback transport, the same code path
that the BLE link drives, with no radio involved.

## Scene 5, Verification and approval (2:05-2:30)

On screen: the receiver's decoded record next to the sender's.

Narration: "Destination, amount, fee and hash all match. The approval record is
built from what the receiver decoded, not from what the sender sent, so a
mismatch cannot be approved."

## Scene 6, Why it does not settle here (2:30-3:10)

On screen: `cat evidence/09-fee-economics.md`.

Narration, plain and honest: "Submission was attempted against a real daemon and
it was refused: the transaction's inputs no longer resolved because the chain had
moved. The deeper reason is arithmetic: this chain pays 1 BDX per block, testnet
charges 0.04 BDX per byte, and one input costs 37.30 BDX to spend. No output on
this chain can pay for itself. The official Beldex testnet faucet pays 205 tBDX
in one output, which clears that bar, but this machine cannot reach that network."

Say clearly: the private chain is not the official Beldex testnet.

## Scene 7, What funding buys (3:10-3:30)

Narration, from `GRANT_RESPONSE.md`: "M1 puts settlement on real testnet
infrastructure, M2 puts it on two physical phones, M3 handles the offline failure
cases, M5 packages the transport so other Beldex projects can use it."

End card: repository, contact, evidence directory.

## Never say

- "sent over Bluetooth" unless you filmed radio.
- "confirmed" or "settled".
- "users", "testers", "community" (there are none yet).
- "works on mainnet".
