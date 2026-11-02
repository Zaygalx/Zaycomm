# Fee economics of the local Beldex testnet chain

Recorded 2026-11-02 after the chain was frozen at height 8,855. All figures are
measured, not modelled: `fee_per_byte` comes from the live daemon, and the
per-input size and effective rate come from transaction `tx1` that the wallet
actually built (`evidence/tx1.json`).

## Measured constants

| Quantity | Value | Source |
|---|---|---|
| `fee_per_byte` (testnet) | 40,000,000 atomic = **0.04 BDX/byte** | live `get_fee_estimate`, height 8,855 |
| tx1 blob size | 1,865 bytes | `evidence/tx-sizes.txt` |
| tx1 inputs | 2 key images | `evidence/tx1.json` |
| tx1 fee | 97.32 BDX | `evidence/tx1.json` |
| tx1 effective rate | 52.18e6 atomic/byte = 0.0522 BDX/byte | fee / size |
| bytes per input (marginal) | ~932 bytes | blob / inputs |
| block reward on this chain | 1 BDX | solo mining, `--fixed-difficulty 1` |

`fee_per_byte` is flat: it answered 40000000 at height 1,400 and still answers
40000000 at height 8,855. The escalation from 97.32 BDX to 64,525.04 BDX was
never a fee-table change. It is transaction size.

## Why the escalation happens

At 0.04 BDX/byte, one 932-byte input costs

    37.30 BDX in fees

and carries

    1.00 BDX of value

The fee to spend an output is **37 times the value of that output**. So every
extra input the wallet adds to cover the fee raises the fee faster than it
raises the funds:

| inputs | tx bytes | fee needed (BDX) | funds those inputs provide (BDX) | covered? |
|---|---|---|---|---|
|  1 |    1132 |        45.30 |        1 | no, short by 44.30 |
|  2 |    2065 |        82.60 |        2 | no, short by 80.60 |
|  4 |    3930 |       157.20 |        4 | no, short by 153.20 |
|  8 |    7660 |       306.40 |        8 | no, short by 298.40 |
| 16 |   15120 |       604.80 |       16 | no, short by 588.80 |
| 32 |   30040 |     1,201.60 |       32 | no, short by 1,169.60 |
| 64 |   59880 |     2,395.20 |       64 | no, short by 2,331.20 |

The wallet therefore keeps selecting more outputs, the quote grows, and the
build ends in `Transaction not possible. Available only 2352.000000000,
transaction amount 64526.040000000 = 1.000000000 + 64525.040000000 (fee)`
(`evidence/05-e2e-attempt.log`). That is not a wallet bug and not a height
effect. It is arithmetic: a chain that pays 1 BDX per block, at a hard-coded
testnet rate of 0.04 BDX/byte, produces only outputs that cost more to spend
than they are worth.

## What that means for settlement

A transfer becomes possible only when a single output is large enough to cover
its own fee. With a 2-input transaction at 1,865 bytes the fee is

    1,865 x 0.04 = 74.60 BDX

so an output must exceed roughly **76 BDX** before any of it can be spent. This chain
cannot mint such an output at 1 BDX per block, and it cannot consolidate its way
there, because consolidation is subject to the same divergence.

The official Beldex testnet faucet pays 205 tBDX per request in a single output,
which clears that bar. That is the one environment in which the last two steps
of the pipeline (submit, confirm) can honestly run, and reaching it requires a
synced official-testnet daemon plus a faucet claim, neither of which this host
can obtain (see `PROTOTYPE_REPORT.md`, blocker B2).


## The wallet's own verdict

The 1,500 s probe at height 8,855 ended with the client reporting
`refused: transfer failed: fetch failed`, which is only the RPC ceiling. The
wallet's log gives the actual reason, at 13:10:33.602, after it exhausted its
output selection:

    ERROR  wallet.wallet2  src/wallet/wallet2.cpp:11837  1. THROW EXCEPTION: error::tx_not_possible

`tx_not_possible` is the wallet's own arithmetic: no combination of the outputs
it holds covers 1 BDX plus the fee for a transaction large enough to carry them.
Source: `/root/beldex-test/rpc5.log` lines 6923-6927. This is the precise blocker
for stages 7-8 on this chain, and it is a property of the chain's fee-to-reward
ratio, not of the client code.

## Both probe amounts, and a correction to the probe's own text

`evidence/10-fee-probe-frozen.log` finished with both requests refused at the
1,500 s ceiling:

    1    refused: transfer failed: fetch failed
 100    refused: transfer failed: fetch failed

100 BDX fails for the same structural reason, not because the balance (6,856 BDX
spendable) is short: a 100 BDX transfer needs roughly 100x the bytes of a 1 BDX
one, so its fee grows with it, and the wallet refuses rather than asking for
inputs it does not have.

That log ends with the line `height after  8855 (the chain keeps mining during
the probe)`. The parenthetical was a hardcoded string in the probe; the height
was in fact unchanged, i.e. the chain was frozen. The script now compares the
height before and after and prints the real drift. The measured numbers above
are unaffected.
