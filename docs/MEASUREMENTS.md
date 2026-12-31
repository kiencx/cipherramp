# Measurements

Made by `pnpm measure` from the files in `evidence/`. Both networks are public testnets; nothing here is simulated. The
samples are small. All times and gas below are of runs on 22 December 2026 from one laptop, not from a server.

## Orders on the live testnets

30 orders: 9 by script (milestone G1), 2 through the website on a laptop, 1 on the desk's own server and 16 through the public website (G2), and 2 whose dollars were then used in an app of another team. 26 were paid and released. The other 4 were meant to end without a release.

| Case | Orders | What it shows |
|---|---|---|
| e1 | 2 | Paid, released, and the new wallet spends from its own balance with the gas it was given |
| e2 | 2 | The desk has too little: the lock decrypts to 0 and the payer does not pay |
| e3 | 2 | Nobody pays: the lock returns to the desk after its expiry |
| e4 | 2 | The watcher is killed while the payment waits: it is released once |
| e5 | 1 | A payment that is too small releases nothing; the right one after it does |
| website | 2 | One-button runs in a real browser; in one of them `cr-api` was killed after the payment |
| server | 1 | The desk on its rented machine, since 23 December; the visitor there is a program with the website's code |
| public website | 16 | Runs through cipherramp.vercel.app, against the desk on its machine, in a real browser or, for the site's recorded run and the order that is open at both ends, by a script with the website's code; 10 of them paid from a wallet that is not the desk's |
| app of another team | 2 | Runs through cipherramp.vercel.app by `scripts/spend-elsewhere.ts`; the new address then used its dollars in that app with the gas of its order |

### What is not in these files

These are the 30 orders that have a file here, not all orders of the desk. Up to block 151,664,371 (31 December 2026, 09:54 UTC)
its public events show 137 reserved orders: 115 released and 22 expired. 4 of the expired ones are cases e2 and e3 above. 12 were
reserved on 24 December from 09:42 UTC on, while Zama's testnet did not decrypt new values in time, so nobody paid them. The other
6 ended unpaid too. Most orders without a file were made by the tests that let the server run for up to 24 hours, with faults made on purpose.
The reports of those that have ended count every run, also the failed ones:

| Report | Time | Result | Runs | Median to release | Longest |
|---|---|---|---|---|---|
| [g2-soak-1-2026-12-23.md](../evidence/g2-soak-1-2026-12-23.md) | 2026-12-23 16:12 to 2026-12-24 06:25 UTC, 14.2 h | not finished | SETTLED 25, NOT_PAID 1 | 148 s | 280 s |
| [g2-soak-2-2026-12-24.md](../evidence/g2-soak-2-2026-12-24.md) | 2026-12-24 06:42 to 2026-12-24 13:36 UTC, 6.9 h | not finished | FAILED 9, SETTLED 5, EXPIRED 1 | 164 s | 174 s |
| [g2-soak-3-2026-12-25.md](../evidence/g2-soak-3-2026-12-25.md) | 2026-12-25 01:40 to 2026-12-26 01:40 UTC, 24.0 h | no row failed | SETTLED 56, EXPIRED 1, ABANDONED 1 | 136 s | 2071 s |

The nine `FAILED` runs ended before anything was paid: Zama's testnet did not decrypt their lock in time. Times to the release are the server's own, from the start of a run
and with its time in the queue: the longest of the third report waited there for 32 minutes, in a burst made on purpose.

## Time

| Step | Runs | Median | Fastest | Slowest |
|---|---|---|---|---|
| Quote signed → dollars locked, final on BNB Chain, and decrypted by the payer | 9 | 23 s | 21 s | 24 s |
| Payment sent → seen by the desk, in the mempool | 5 | 1.0 s | 0.3 s | 4.4 s |
| Payment sent → three Zcash confirmations | 5 | 123 s | 90 s | 182 s |
| Three confirmations → release final on BNB Chain | 5 | 12 s | 11 s | 15 s |
| Release final → balance decrypted by the recipient | 5 | 11 s | 9.2 s | 15 s |
| **Payment sent → balance decrypted by the recipient** | 5 | 146 s | 112 s | 206 s |

Most of the wait is Zcash: three blocks, at uneven intervals on this testnet. The orders of the websites and the server are not
in this table, because their receipts hold no times.

## Gas on BNB Smart Chain testnet

| Call | Transactions | Median gas | Range | tBNB at 0.1 gwei |
|---|---|---|---|---|
| `reserve` | 9 | 668,174 | 668,126 to 668,186 | 0.0000668 |
| `settle`, to a new address | 5 | 579,876 | 579,864 to 579,984 | 0.0000580 |
| `expire` | 2 | 162,975 | 162,969 to 162,981 | 0.0000163 |
| A confidential transfer by the recipient | 2 | 581,896 | 581,878 to 581,914 | 0.0000582 |

The payer needs no BNB. For an order the desk pays `reserve` and `settle`, and on top of that it sends the recipient gas for its
first transfers: 0.0005 tBNB in 7 orders, 4.0 times the gas of the two calls; 0.0002 tBNB in 19 orders, 1.6 times the gas of the two calls.

## Files

- `evidence/g1-2026-12-22T06-33-23-547Z-e1.json`
- `evidence/g1-2026-12-22T06-37-11-614Z-e2.json`
- `evidence/g1-2026-12-22T06-38-32-317Z-e4.json`
- `evidence/g1-2026-12-22T06-42-18-517Z-e5.json`
- `evidence/g1-2026-12-22T06-47-19-705Z-e3.json`
- `evidence/g1-2026-12-22T07-50-50-871Z-e1.json`
- `evidence/g1-2026-12-22T07-55-01-248Z-e2.json`
- `evidence/g1-2026-12-22T07-56-28-211Z-e4.json`
- `evidence/g1-2026-12-22T08-30-14-646Z-e3.json`
- `evidence/g2-2026-12-22T12-24-50Z-local-web-receipt.json`
- `evidence/g2-2026-12-22T15-39-30Z-local-web-api-killed-receipt.json`
- `evidence/g2-2026-12-23T15-33-20Z-server-receipt.json`
- `evidence/g2-2026-12-23T16-09-15Z-hosted-web-receipt.json`
- `evidence/g2-2026-12-23T16-21-36Z-hosted-web-own-wallet-receipt.json`
- `evidence/g2-2026-12-23T16-24-52Z-hosted-web-receipt.json`
- `evidence/g2-2026-12-25T01-53-04Z-hosted-web-own-wallet-noir-receipt.json`
- `evidence/g2-2026-12-25T02-57-35Z-hosted-web-own-wallet-noir-receipt.json`
- `evidence/g2-2026-12-25T07-47-41Z-hosted-web-receipt.json`
- `evidence/g2-2026-12-25T09-09-55Z-hosted-web-receipt.json`
- `evidence/g2-2026-12-25T09-25-47Z-hosted-web-receipt.json`
- `evidence/g2-2026-12-26T03-53-55Z-hosted-web-receipt.json`
- `evidence/g2-2026-12-26T04-16-52Z-hosted-web-own-wallet-noir-receipt.json`
- `evidence/g2-2026-12-28T01-59-12Z-hosted-web-own-wallet-noir-receipt.json`
- `evidence/g2-2026-12-28T13-35-36Z-hosted-web-own-wallet-noir-receipt.json`
- `evidence/g2-2026-12-29T03-15-14Z-hosted-web-own-wallet-noir-receipt.json`
- `evidence/g2-2026-12-30T16-16-17Z-hosted-web-own-wallet-noir-receipt.json`
- `evidence/g2-2026-12-31T05-59-30Z-hosted-web-own-wallet-noir-receipt.json`
- `evidence/g2-2026-12-31T09-52-47Z-hosted-web-own-wallet-open-receipt.json`
- `evidence/g4-2026-12-28T07-05-16Z-spend-veilline.json`
- `evidence/g4-2026-12-28T07-09-26Z-spend-conclave.json`

Each can be checked without a key: `pnpm verify evidence/<file>`. For the `g4` files, `pnpm verify:spend evidence/<file>` also checks what the address did afterwards.
