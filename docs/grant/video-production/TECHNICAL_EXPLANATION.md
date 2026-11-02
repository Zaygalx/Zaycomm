# Technical explanation (for the video's voice-over and any Q&A)

## The idea in one paragraph

A Beldex wallet normally signs and relays in one step, so the device that signs
must be online. Zaycomm splits that: the sender signs with `do_not_relay`, which
produces a complete transaction blob the daemon has never seen; the blob is
sealed into a Zaycomm envelope and carried to another device with no network;
the receiver verifies the blob is exactly what the sender signed, the operator
approves destination, amount and fee, and only then is it relayed. The coins
never move until a connected device submits. The offline hop carries the
transaction, not the keys.

## Pipeline

    sender wallet                 zaycomm envelope            receiver
    -------------                 ----------------            --------
    transfer(do_not_relay:true) -> blob, hash, fee, key images
                                  seal: magic|ver|height|blob|hash
                                  chunk -> ACK -> retransmit -> dedup
                                                              open: verify hash
                                                              decode: amount, fee, dest
                                                              approval record
                                  send_raw_transaction  <-     relay
                                  get_transaction_pool / get_transactions

## Modules

| Concern | File |
|---|---|
| JSON-RPC transport, timeouts | `src/beldex/rpc.ts` |
| Wallet and daemon clients, fee normalisation | `src/beldex/clients.ts` |
| Build and sign | `src/beldex/build.ts` |
| Envelope seal/open | `src/beldex/package.ts`, `src/beldex/envelope.ts` |
| Approval binding | `src/beldex/approval.ts` |
| Relay, fee floor, duplicate guard, confirm polling | `src/beldex/submit.ts` |
| Ledger of attempts | `src/beldex/ledger.ts` |
| BLE framing, ACK, reassembly | `mobile/src/bleTransfer.ts`, `mobile/src/transport.ts` |
| App UI (AppV2) | `mobile/` |

## Data that actually crosses the link

From the recorded run (`evidence/04-pipeline-run.json`):

| Field | Value |
|---|---|
| envelope bytes | 3,984 |
| envelope sha256 | `180ecf89791e62c551a1b45d5645c474db0d236c07e458ab8ddb177f6c24f991` |
| chunks | 24 |
| frames | 25 (one duplicate injected) |
| bytes on the wire | 4,356 |
| injected faults | 1 dropped chunk, 1 duplicated chunk |
| transfer time | 1,511 ms |
| decoded tx hash | `d401f86376d0fdfb1b4f939c82f01a15862437efb435b00d181f73e9adfef7fd` |
| decoded amount | 1.000000000 BDX |
| decoded fee | 97.320000000 BDX |
| blob | 1,865 bytes |

The envelope is a few kilobytes because Beldex transactions are compact; the
wire overhead above the envelope is per-frame framing and the retransmission.

## Verification model

The receiver treats the sender as untrusted. It re-computes the hash over the
blob it reassembled, decodes the blob's own fields, and builds the approval from
the decoded values. A sender that claims a 1 BDX payment while shipping a
different blob fails at the hash check; a blob whose fee differs from what was
approved fails the fee floor in `submit.ts`.

## Security properties

| Threat | Control |
|---|---|
| Tampered blob in transit | hash checked on reassembly, mismatch refuses |
| Amount or fee swapped after approval | approval binds all three fields, submit re-checks |
| Replay of a package | ledger keyed by tx hash; second relay refused |
| Double spend by another device | daemon rejects on key image; mapped to a conflict outcome |
| Wallet secrets exposed | password read at call time from file, never logged, never in the repo |
| Silent fee under-payment | fee floor from the daemon's rate; was zero, now non-zero and tested |
| Timeout read as success | RPC timeouts classified as failures, never as acceptance |

## What is simulated today

- The link is loopback. No radio, no MTU negotiation against real hardware.
- The receiver runs in the same process (`scripts/beldex-demo.ts`).
- The chain is a private Beldex testnet on one host, frozen at height 8,855. It
  is not the official Beldex testnet.

## The fee problem, in the terms a reviewer will ask about

Beldex testnet charges 0.04 BDX per byte. A one-input transaction is about 932
bytes, so spending one input costs 37.30 BDX. This private chain pays 1 BDX per
block, so every output it can mint costs more to spend than it is worth, and the
wallet's attempt to cover the fee with more outputs diverges (37.30 BDX of fee
per 1 BDX of funds). That is why the local run cannot settle. It is not a bug in
Zaycomm and it is not fixed by waiting. `evidence/09-fee-economics.md` has the
table.

## Three questions to be ready for

**"Is that Bluetooth?"** No. The run shown is loopback. The BLE code path exists
and is unit-tested; radio validation needs two Android devices and is outstanding.

**"Did a payment go through?"** Not on any real network. A transaction was
signed, carried, verified and approved, then refused on submission here. The
blocker and the one requirement to clear it are in `PROTOTYPE_REPORT.md` B1/B2.

**"What did Beldex get for the money so far?"** A working offline transaction
pipeline, a 334-test suite, and a measured analysis of why the private chain
cannot settle, at no cost to the grant.
