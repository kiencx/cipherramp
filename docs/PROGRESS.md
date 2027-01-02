# Progress

| Milestone | Status | Builder | Reviewer | Verdict |
|---|---|---|---|---|
| G0 spike | done | Opus 5.6 high | Fable 5.2 high (fresh, read-only) | PASS, 22 Dec 2026; items below carried into G1 |
| G1 end to end by script | done | Opus 5.6 high | Fable 5.2 high (read-only) | round 1: CHANGES REQUIRED; round 2: PASS, 22 Dec 2026; items below carried into G2 |
| G2 hosted web demo | started 22 Dec 2026 | Opus 5.6 high | Fable 5.2 high | - |


## G0: headless shielded ZEC on testnet (22 Dec 2026, builder's report; reviewed, PASS)

Everything here was run, unless marked otherwise. Scripts and reproduction steps: `spike/g0/README.md`. Raw data:
`spike/g0/results/`. Server `https://testnet.zec.rocks:443`, branch `42e13092` (NU8), heights 4,771,368 to 4,771,560.

| # | Criterion | Result |
|---|---|---|
| 1 | Ten z-to-z payments with distinct random memos, 20,011 to 20,891 zat | PASS: 10 of 10 mined, all in the Ironwood pool |
| 2 | Watch-only wallet reads all ten exactly, checked by script | PASS on the live watcher and on a second wallet imported from the viewing key afterwards (`runA-compare.json`) |
| 3 | Per-payment txid, times, retries | PASS: `timings.json`, summary below |
| 4 | Failure study | PASS for the cases listed; the gaps are listed at the end |

Funding: one faucet claim, 0.125 TAZ, tx `35568aa889e6d51001f0c75f84a3645a795dc077222b915784d9be2d386ecb3b`. No captcha.

### Timings, run A: ten payments back to back from a single note

| Step (n = 10) | Median | Worst |
|---|---|---|
| Build proof and broadcast | 1.4 s | 7.3 s |
| Sent → watcher sees it in the mempool, amount and memo readable | 1.6 s | 7.7 s |
| Sent → 1 confirmation at the watcher | 51 s | 66 s |
| Sent → 3 confirmations at the watcher | 110 s | 170 s |
| Wait for the previous change note | 84 s | 128 s |

- The change-note wait is too high: `send.mjs` retried before the wallet had finished scanning the new block and often
  lost a block. Fixed after this run and not measured again. Expect about the 1-confirmation time instead.
- 23 retries, all "Insufficient balance (have 0 …)", all caused by unconfirmed change. No other errors.
- Fee: 2,000 zat per payment. Block intervals during run A ranged from 1 to 103 s.
- For 8 of 10 payments the block's header time is within 2.1 s of the send. So header time looks like the moment the
  miner built the block, not when it was found (inference). Do not use it to measure latency.

### Run B: funds split into five notes first

Five payments left in 5.7 s, 1.1 s each, no retries. The split took 52 s to confirm. The 1- and 3-confirmation times of
run B are not usable as latency because the watcher was killed on purpose.

### Failure study

| Case | Result |
|---|---|
| Watcher killed (SIGKILL) at the first mempool sighting, down 45 s, then killed again at the first mined report | Each restart reported every known payment again, with full amount and memo. 15 of 15 at the end, none lost, none partial. First complete height about 3.5 s after start |
| Payer killed right after `sent` | The transaction was in the wallet after restart (`calculated`), was mined, and the next payment did not conflict |
| Payer killed 0.7 s into a send | Never broadcast; the next send worked |
| Watch-only wallet asked to send | Refused: "No spend capability" |
| Server answers RESOURCE_EXHAUSTED for 40 s (injected by a local proxy) | Sync stops with an error each time and must be restarted by the caller; `zwallet` does. Recovery 48 s after the fault ended |
| Connections cut for 40 s (same proxy) | Same behaviour, recovery 39 to 43 s |
| Send during either fault | Fails cleanly, the transaction is marked `failed`, the balance is intact, the payment never arrived |

The slow recovery came from a backoff that grew to 40 s. It is now capped at 15 s (built, not measured again).

**Direct server read.** For the ten txids, `GetTransaction` and `GetBlock` returned the same height and block hash as
the wallet, 10 of 10. `TxFilter.hash` needs the txid bytes reversed; display order returns status 5 (not found).
30 requests, 0 throttled, median 0.49 s. No real throttling was seen in any run.

**How to drive the wallet**

| Way | Cost per check |
|---|---|
| Stock `zingolib-cli`, one call per check | 79 s first call, 49 s second (starts the Nym mixnet, looks up transparent addresses) |
| `zwallet once` per check | 2.8 to 5.4 s, and it can miss mempool sightings between calls |
| `zwallet run`, long-running | New payments in about 1.6 s; 20 MB of memory, 0.4 s of CPU in the first minute |

Two settings mattered: transparent address discovery off (a first sync of 124 blocks fell from 44 s to 9 s, and the
server no longer learns that those addresses belong together), and `min_confirmations` 1 instead of the CLI's fixed 3.

### Not verified

- Reorganisations: none happened. `tx_gone` and height changes were never exercised.
- A send whose reply is lost after the server accepted it. It could be reported as failed and still be mined, so the
  payer must look for the memo on chain before it pays an order again.
- Real throttling by the public server, 24-hour stability, and running on Linux.
- A second public testnet server. None was found; zingolib's own default is the same one.
- Noir Wallet as the payer.

### Independent review of G0 (22 Dec 2026): PASS

The reviewer re-derived the evidence: all run A and run B txids checked on the testnet server, every timing recomputed,
`compare.mjs` failed on nine mutated inputs as it should, no key-like strings in the repo. Carried into G1:

| Id | Item |
|---|---|
| R1 | The `height` event is the known tip, not a scanned height. Only `complete: true` means everything up to it was scanned. Fix the text in `spike/g0/README.md`, `docs/DESIGN.md` and `zwallet/src/main.rs`; gate expiry and confirmations on `complete` only. By complete events, 3 confirmations took 116 s median and 172 s worst (n = 9) |
| R2 | `zwallet` must exit on stdin EOF and on a broken stdout, so a dead parent cannot leave a second process on the same wallet file |
| R3 | A payment may be marked `failed` although the server accepted it. The payer looks the memo up and waits past the failed transaction's expiry height before it pays an order again |
| R4 | Numbers without raw data: stock CLI 79 s and 49 s, first sync 44 s to 9 s, 20 MB and 0.4 s CPU, the 5.4 s upper bound. Mark as unrecorded or measure again |
| R5 | Run `failure-test.mjs` once with the final binary: the 15 s backoff cap and the sender retry fix have not been observed |
| R6 | Handle `tx_gone` and `failed` after `confirmed`, tested with synthetic fixtures |
| R7 | Restart while a payment is still in the mempool; check on chain that payments failed under faults never arrived; add `--out` to the README compare command |

## G1 contract: pre-deployment review (22 Dec 2026)

Builder Opus 5.6 high, reviewer Fable 5.2 high (fresh, read-only). Verdict: **changes required**. No way was found to take
locked inventory, settle twice, reuse a payment or input, or read an encrypted amount. One change is needed before
deployment (refuse the desk or the token as recipient, and the token as checker); six low findings on wording, limits,
the deploy script and tests are fixed in the same round. Re-review pending. The reviewer reproduced the builder's 96
mutants (94 killed, 2 equivalent) and tried 20 of its own: 16 killed, 4 survived (one equivalent, one artificial).

**Re-review: SAFE TO DEPLOY ON TESTNET** (22 Dec 2026, same reviewer). 81 unit and invariant tests, 4 fork tests; 102
builder mutants, 100 killed, 2 equivalent; 13 more of the reviewer's, 11 killed. One low finding in `deploy.sh`: `--new`
was a dead end after an unfinished broadcast. Fixed with `--start-fresh` for `--new` only, and run on a local fork: deploy
killed while pending, plain rerun refused, `--new` deployed and recorded. That script change has not been re-reviewed; it
is part of the final G1 review.

## G1 live: deployment on BSC testnet (22 Dec 2026)

Desk `0x9e1919198FF3810bf88a8aBaee05C949BBaA8eC3`, block 149,908,339, authorized by the owner after the review passed. Read
back from the chain: runtime code hash equals the one in `contracts/deployments/97.json`; roles, limits and token are as
configured; not paused. 500 cUSDCMock wrapped to the owner; the encrypted deposit followed later, see "G1 live runs".

| Script | Transaction | Gas | Status |
|---|---|---|---|
| Deploy | `0x89f5eccb320133b1cd7d536c52c1f48042c2c1fc07ebd63db011fd4297112fb5` | 2,501,526 | ok |
| Fund | `0x10479bb4b3ffe84cd91aa66dda49290f2b0fd61d305f489edd7cda1fd6909aef` | 52,575 | ok |
| Fund | `0x9f3c50e1028be872095774b0b9dd7d4478f23bdc29ecaaa2e3fd0a3c6a00f3c9` | 46,892 | ok |
| Fund | `0x4e3dcd52c5f52e5ffae593cc092153c7e039d3a57b58b651fb2b6cad3584ae48` | 374,961 | ok |
| Fund | `0xa522aee2140291245c21af3cc7e2e6601278d5f97b0b93b940f3a8165a40664f` | 51,210 | ok |
| Fund | `0x0d826be88724c1747518d2af7b555819e98d9b2709a9036b9bb16c18065df42a` | 21,055 | ok |
| Fund | `0xa436304ad6c0eac37e8c02e17d25c22352a782cc24e0135946c30400cc28552f` | 21,000 | ok |
| Fund | `0xa3e51ceec64ca6100b2be0e67e2959abec26244dfb8fa3cbcf5f3c474ea7fc30` | 21,000 | ok |

## G1 off-chain half (22 Dec 2026, builder's report from before the live runs)

Builder Opus 5.6 high. Everything below was run unless marked otherwise. When this was written no transaction of the services
had been sent on the live chain 97; the live runs came after it and have their own section below. The code was reviewed after
them, and changed again in "G1 fix round 1", which also has the current test counts.
In this part live chain 97 was only read. Zama's live relayer made two encryptions for a throwaway address (10.9 s and 3.5 s); the checks
against the deployed desk are listed below.

### What exists

- `zwallet/`: the spike's wallet driver with R1 and R2 fixed, and payment split into `build` and `broadcast`.
- `services/`: quote service and reserver, taker checks, payer, watcher (SQLite, outbox, matching rules, expiry, re-check
  at 100 confirmations), direct lightwalletd reader, nullifier, evidence writer, `pnpm exceptions`, `pnpm verify`.
- `scripts/g1.ts` (cases e1 to e5, E6 inside e1, preflight), `scripts/owner.ts` (status, deposit, withdraw, restore).
- `sim/`: an Anvil fork of chain 97 in which Zama's host contracts are swapped for the cleartext ones of `@fhevm/forge`.

### Tests

| Command | Result |
|---|---|
| `pnpm typecheck` | clean |
| `pnpm test` | 97 of 97: T-W1 to T-W19, T-W21, T-W22, the synthetic fixtures of R6, the payer cases of R3, and a replay of the wallet output recorded in G0 |
| `pnpm test:network` | 8 of 8: T-W20 and the process rules of R2, against `testnet.zec.rocks`; sends nothing |
| `pnpm test:sim` | 4 of 4: services against the real `ConfidentialDesk` and `cUSDCMock` bytecode on a fork; Zcash faked |

The Solidity half of T-W18 is `test_TW18_payKeyAndNullifier` in `contracts/`; it was not run for this report. T-W12 kills the process
(SIGKILL) after every single database write and broadcast: 13 points for an order that settles, 9 for one that expires,
each with a normal network and with lost broadcast replies, plus a run killed after every first step. Always one
`reserve` and one `settle` or `expire`. A mutation check of my own broke 44 rules one at a time: 43 were caught at once, one
(finality of `settle`) was not; a test was added and it is caught now. The mutation script was temporary and is not in
the repo.

The replay feeds `runA` and the three `runB` recordings through the watcher, with one memo replaced so that the payment
belongs to an order; `runA` predates the `block_hash` field, which the test fills with null. The replay fails when one confirmation
is accepted instead of three. All other fixtures are synthetic. Reorganisations exist only as synthetic fixtures.

### End to end, SIMULATED chain 97, real Zcash testnet

`pnpm g1 --case all`: **all five PASS**, exit 0, with the final contract and limits.
Evidence: `evidence/g1-2026-12-22T05-44-21-697Z-{e1..e5}-sim.json`.

| Case | Result | Zcash payment |
|---|---|---|
| e1 | checks a to i pass. Quote to decrypted balance 151.5 s, of which 86 s wait for `minConf`; the new wallet then spent from its balance | `167de165…cdb4`, height 4,771,786 |
| e2 | owner took inventory down to 5 cUSDCMock; the lock decrypts to 0, taker refuses to pay, inventory restored | none |
| e3 | no payment; order `Expired`, inventory back | none |
| e4 | watcher killed while the payment was in the mempool, restarted while it still was; settled once | `8e1d5d3c…b3a0`, height 4,771,798 |
| e5 | one zatoshi short: `SHORT`, not settled; the full payment settled | `8b898548…cbd7`, height 4,771,807 |

Simulated: BNB Chain (Anvil fork), Zama's host contracts, relayer and key management network, desk, role keys, inventory,
tBNB, and the wait for the expiry in e3 (clock moved forward). Real: the ZEC payments, both wallets, lightwalletd, the
deployed token's bytecode. Gas and HCU figures in `-sim` evidence files are therefore not real.

### Zcash runs (real testnet, project wallets only)

| Run | Result | Raw data |
|---|---|---|
| Reply to `SendTransaction` lost by a proxy (4 of 4 tries) | Server had accepted it. The wallet went `calculated`, `failed`, `mempool`, `confirmed`. The payer waited and paid once; the desk received one note. Tx `dd0989b5…f8a7` | `evidence/zcash/lost-reply.json` |
| Payer killed right after `sent` | Known as `transmitted` after restart; it and the next payment both mined at 4,771,755 | `evidence/zcash/failure-study.json` |
| Payer killed 0.7 s into a payment | No trace in the wallet, nothing arrived within 90 s, next payment fine | same |
| Server throttles for 60 s | Retries after 5, 10, 15, 15, 15 s. Watcher back 4.2 s after the fault, payer 8.9 s | same |
| Connections cut for 60 s | Same retries. 6.3 s and 12.1 s | same |
| Three payments from a single note | One retry per scanned block: sent after 2, 19 and 60 s | same |
| Resources | First sync of 330 blocks 4.6 s; ten one-shot checks 2.5 to 4.9 s in all; long-running 21.9 MB and 0.28 s of CPU in 65 s | `evidence/zcash/zwallet-resources.json` |

Payments reported as failed under faults, two from G0 and two from the study above, were checked at height 4,771,892, after their
expiry heights: the server does not know them and the desk never received them. `evidence/zcash/failed-payments.json`, made by
`scripts/check-failed.ts`.

### Review items

| Id | Status |
|---|---|
| R1 | Fixed in the spike's README and source comment, `docs/DESIGN.md` 9.1, `zwallet/`. Confirmations and expiry use complete scans only (tests T-W8, T-W16) |
| R2 | Fixed. The first version still hung when its reader went away while stdin stayed open; the network test found it. File lock added |
| R3 | Done, with fakes and on the real testnet (above) |
| R4 | Measured again: long-running memory and CPU, one-shot checks, first sync. **Unrecorded, treat as anecdotes:** stock CLI 79 s and 49 s; the 44 s and 9 s first syncs of G0; the G0 upper bound of 5.4 s |
| R5 | The spike's `failure-test.mjs` was started once with the final binary and **hung in its case 2**: it starts to listen for a confirmation that may already have been printed. The two payments had been mined (4,771,739 and 4,771,740). Finished with `scripts/failure-study.ts`, which keeps every event. Backoff cap and sender retry observed |
| R6 | Done with synthetic fixtures (T-W11), including a payment undone after `settle` was signed. No real reorganisation was seen |
| R7 | Done. Case e4 restarts the watcher while the payment is still in the mempool. The four payments that failed under faults never arrived, checked after their expiry. `--out` added to the README command |

### Failures on the way

- Five simulated runs failed before the first good one: the label rule of the evidence writer; Anvil's 1 gwei gas price, ten
  times that of chain 97, which made the drip look too small; three times fee fields viem refuses at a price of 0. Their evidence
  files were deleted.
- A first complete run passed with the old limits (50 cUSDCMock, 60 an hour). It was repeated after the contract changed. Its
  files are in `../cipherramp-local/g1/superseded/`.
- Found by reading the code again, then fixed with a test each: a settlement that was given up but mined between two reads of the
  chain would have been taken for a payment used elsewhere; a `SHORT` payment turned into `DUPLICATE` after its order settled.

### Changes after the contract review

Limits 10 cUSDCMock and 12 settlements an hour in the simulator and `docs/DESIGN.md` section 6. The quote service refuses the
desk or the token as recipient, the token as checker, and any address on the token's deny list, where an unreadable list
counts as blocked. A paid order that cannot be settled stays `CONFIRMED`, raises one alarm and is never expired.
`RateLimited` waits for the next clock hour. Case e2 takes inventory out and puts it back, also after a failure; a note on disk
lets the next run or `pnpm desk:owner --action restore` finish an interrupted one.

### Read-only checks against the live desk

Desk `0x9e19…8eC3`, before the encrypted deposit. Calls, reads and signed decryption permits only; the pending nonces of all four
roles were the same before and after (8, 0, 0, 0).

- Preflight: 16 of 17 checks pass. `free inventory` fails, as it must before the deposit (0 of 124,200 needed). After the
  deposit all 17 pass, see "G1 live runs".
- Runtime code hash equals the record; the desk is an operator of the owner.
- Live user decryption works for the owner: free inventory 0 (5.1 s), owner's balance 500,000,000 (3.0 s).
- `eth_call` with real relayer proofs: `deposit` of 500,000,000 passes, estimate 696,440 gas; `reserve` of 124,200 passes,
  676,066 gas.
- The public RPC serves event logs over 1,000 blocks, state at the final block and state 300 blocks back.

### Live run: the plan, written before it

Done since, with e3 last instead of third; the results are in "G1 live runs". Deployment and funding were done. Gas price 0.1 gwei. Durations are estimates from the simulated runs, the relayer times above and
Zcash blocks (3 confirmations took 116 s median, 172 s worst in G0); slow blocks can add minutes.

| # | Command | Time | tBNB | Test ZEC | cUSDCMock leaving the desk |
|---|---|---|---|---|---|
| 1 | `pnpm desk:owner --action deposit --amount 500000000 --confirm 97` | 1 min | owner 0.00007 | 0 | 500 go in |
| 2 | `pnpm desk:owner` | 20 s | 0 | 0 | 0 |
| 3 | `pnpm g1 --case e1 --chain live --confirm 97` | 4 to 6 min | reserver 0.00007, settler 0.00006, desk 0.0005 (drip) | 20,000 zat + 2,000 fee | 0.1242 |
| 4 | `pnpm verify evidence/<file of e1>.json` | seconds | 0 | 0 | 0 |
| 5 | `pnpm g1 --case e2 --chain live --confirm 97` | 2 to 3 min | owner 0.00014, reserver 0.00007 | 0 | 0 (494.8758 out and back in) |
| 6 | `pnpm g1 --case e3 --chain live --confirm 97` | 14 to 16 min | reserver 0.00007, settler 0.00002 | 0 | 0 |
| 7 | `pnpm g1 --case e4 --chain live --confirm 97` | 4 to 6 min | as e1 | 20,000 zat + 2,000 fee | 0.1242 |
| 8 | `pnpm g1 --case e5 --chain live --confirm 97` | 5 to 8 min | as e1 | 39,999 zat + 4,000 fee | 0.1242 |
| 9 | `pnpm exceptions` | seconds | 0 | 0 | 0 |

The payer holds 11,650,354 zat. If e2 is interrupted: `pnpm desk:owner --action restore --confirm 97`. The order of e2 stays open with an
empty lock; the first watcher that runs 30 minutes later expires it (one more settler transaction, 0.00002 tBNB). Run one command at a
time: they share the wallets and the database.

### Doubts about the specification

- A payment expires on Zcash about 120 blocks after it is built, but `payByHeight` is 36 blocks after the quote. R3 makes the
  payer wait for that expiry, so a payment of unknown outcome can normally not be repeated in time: the payer gives the order up
  instead of paying twice. That is safe, but costs the order.
- Section 9.6 lets an order expire while a payment of its is `ORPHANED`. If that transaction were mined again before
  `payByHeight`, the scan would show it, so this is safe; a payment mined later is `LATE` and the taker's loss.
- The hourly limit counts all orders. With 12 an hour, a paid order can wait up to an hour; the quote does not say so.
- The re-check at 100 confirmations reports a loss; nothing can be done about it then.

### Not verified

As of this part of the log, no transaction of the services on the live chain 97. The live runs below closed most of that list:
`reserve`, `settle`, `expire`, the owner's `deposit` and `withdraw`, finality, the decryption rights of checker, recipient and
reserver, and real gas and HCU use, all recorded in the evidence files. Still not verified: a real reorganisation, runs longer
than about half an hour, a real relayer outage, and Linux.

## G1 live runs (22 Dec 2026, chain 97 and Zcash testnet, nothing simulated)

Encrypted deposit of 500 cUSDCMock: `0xa07d0e715df53047d85c80565c60f08b4ba60afff916e03cdc32a30ff428f3d4`, gas 688,387. Then all
five cases in the order e1, e2, e4, e5, e3, first attempt each, exit 0. The `pnpm verify` of that day passed on e1, e4 and e5 and
exited 1 on e2 and e3, which have no payment or settlement to check (found by the reviewer; an earlier version of this line wrongly
said all five passed). With the version of fix round 1 it passes on all five and says what it cannot check.

Commands, one at a time:

```
pnpm desk:owner --action deposit --amount 500000000 --confirm 97
pnpm g1 --case e1 --chain live --confirm 97      # then e2, e4, e5, e3
pnpm verify evidence/<file>.json                 # needs no key
```

| Case | Evidence | Reserve | Settle | Assertions |
|---|---|---|---|---|
| e1 | `evidence/g1-2026-12-22T06-33-23-547Z-e1.json` | `0xefc2762e33d8ad7131e311ec36ff3eb698ed8885bffbefac128a6be44a0b0841` | `0x6099eb7f2fa73176805a77db65a4fd9982e4a6884d7d0c56e2c1e5b077c8a93e` | 9 |
| e2 | `evidence/g1-2026-12-22T06-37-11-614Z-e2.json` | `0x95c4b86627d4f5e0a2cb4ec5222056a0b945d7668d54f48589483a2b1d0c59a6` | `–` | 4 |
| e4 | `evidence/g1-2026-12-22T06-38-32-317Z-e4.json` | `0x64b41fa452020fe724addb2b9cb4df34555b6cd92ab743c484e51737e2f87153` | `0x5dc982520cf6998901fba552c64c0e2c0f8d8b3233ef74ae606153e30509dd53` | 7 |
| e5 | `evidence/g1-2026-12-22T06-42-18-517Z-e5.json` | `0x6c7f62e7b3f4d35e3b8173f832548166fb52e7f7dc0746b737ee0fc7f20077d8` | `0x88a583c60f5b92f3ccff6d8a62e227bcf36e3c71a67111f2fa3d715cb2a2c0cc` | 7 |
| e3 | `evidence/g1-2026-12-22T06-47-19-705Z-e3.json` | `0xbb73bc2836a1ec4cfe42a16ee76f96d289285cf66223c9862aec2a2eef28fdaf` | `–` | 2 |

Preflight ran before each case: **17 of 17 ok, five times**. The same in every run: chain id 97; ACL v0.5.0, FHEVMExecutor v0.6.0,
KMSVerifier v0.4.0, InputVerifier v0.2.0, HCULimit v0.5.0; HCU allowlist off; token not paused; relayer HTTP 200; lightwalletd on
chain `test`; watch-only wallet without a spending key; desk roles match and are distinct; desk not on the token's deny list. What moved:

| Before | Zcash height | Reserver, tBNB | Settler, tBNB | Desk gas, tBNB (one order takes 0.0005) | Free inventory (124,200 needed) |
|---|---|---|---|---|---|
| e1 | 4,771,903 | 0.005000 | 0.005000 | 0.0100 | 500,000,000 |
| e2 | 4,771,909 | 0.004933 | 0.004942 | 0.0095 | 499,875,800 |
| e4 | 4,771,913 | 0.004866 | 0.004942 | 0.0095 | 499,875,800 |
| e5 | 4,771,924 | 0.004800 | 0.004884 | 0.0090 | 499,751,600 |
| e3 | 4,771,934 | 0.004733 | 0.004826 | 0.0085 | 499,627,400 |

- These five files lack the times for "payout encrypted" and "reservation mined" (and "settlement mined"), which DESIGN section 12
  asks for. Fix round 1 records them and fails a run without them. **The live cases have to be run again to have them in live
  evidence**; that has not been done.
- e1: 151 s from request to the balance decrypted by a new recipient; payment first seen 0.6 s after broadcast.
- e3 was cut to a short reservation (about 12 minutes) and returned the lock to the free inventory.
- Free inventory afterwards 499,627,400 base units: 500,000,000 minus three payouts of 124,200. It adds up.
- The e2 order (a lock of zero) stays open until a watcher runs after its expiry.
- `pnpm owner` collided with npm's own `owner` command and did not run; renamed to `pnpm desk:owner`.

### Independent review of G1, round 1 (22 Dec 2026): CHANGES REQUIRED

Reviewer Fable 5.2 high, fresh, read-only. No money-safety defect found; the five live runs were confirmed on public
servers. Blocking: `verify` fails on e2 and e3 and the log claimed otherwise; two timings of the definition of done are
missing from the evidence; stale lines and missing preflight output in this log. Carried into G2: admission control,
two concurrent `pay()` calls pay twice, concurrent `reserve()` fails and one stuck transaction blocks all, `RESERVE_SENT`
never expires, the taker trusts fields of the quote, two stalls. 59 mutants: 38 killed, 21 survived, most in the outbox, payer and taker.

## G2 preparation: zwallet on Linux (22 Dec 2026)

Ran in a container on the Mac (linux/arm64, 2 CPUs, 4 GB, `rust:1.99-bookworm`, only `zwallet/` and the zingolib checkout
mounted, read-only): release build with `--locked -j 2` in 305 s, then `create` and `once` with a throwaway wallet synced to
height 4,772,044 in 4.2 s. A four-hour `run` was started at about 14:40 local time; its result is not recorded yet. Not shown:
x86-64, a payment from Linux, `pnpm test:network` against the Linux binary.

## G1 fix round 1 (22 Dec 2026, builder's report, not yet re-reviewed)

Builder Opus 5.6 high. No transaction was sent on the live chain 97 and no ZEC was spent. The contract is unchanged. For
D to H the tests were written first and run on the old code: of the new payer tests 15 failed, with three builds and two
arrivals for one order; of the outbox, taker and watcher tests 41 failed, some only because a function takes a new argument.

| Item | Change |
|---|---|
| A | `verify` knows the five cases. e2: never settled (Reserved, or Expired later). e3: the `Expired` event of that order, after its expiry, and never settled. A missing or foreign section fails. It also compares the encrypted lock and receipt handles, and lists what needs a key |
| B | Step times come from the events of the quote service and the watcher (`services/src/core/timings.ts`); a missing one fails the case. `verify` now runs in every case, not only e1 |
| C | This log corrected; live commands and preflight added |
| D | One payment per order at a time: a queue in the process and a lock file of the order between processes, which the operating system drops with its holder. An intent is written before signing |
| E | Transactions of one role queue up. One that is not mined in 45 s is replaced: same nonce and effect, at most five times, at most 1 gwei; the bytes are stored first. Then one alarm |
| F | The watcher expires overdue orders in `RESERVE_SENT`; a paid one raises an alarm instead. `resume()` of the quote service finishes them; `pnpm g1` calls it at start |
| G | Sixth taker condition: recipient, checker, zatoshi, gas and last height as asked |
| H | Receipts are read beside the main loop, with a time limit and growing waits. The payer answers `unknown` when it cannot find out, instead of waiting for ever |
| I | All 21 surviving mutants are killed, none judged equivalent. The fake desk is honest about `final`. Offline tests for `verify` (recorded public answers to the live files), `preflight`, the lightwalletd reader and the step times |

| Command | Result |
|---|---|
| `pnpm typecheck` | clean |
| `pnpm test` | 220 of 220, three runs, 17 to 21 s (before: 97 tests, 69 s) |
| `pnpm test:network` | 8 of 8 |
| `pnpm test:sim` | 5 of 5 in 270 s, new: a reservation held back by the fork is replaced twice, then three concurrent ones each arrive once |
| `pnpm g1 --case e2`, `--case e3` (**simulated** chain 97) | PASS: `evidence/g1-2026-12-22T07-34-53-749Z-e2-sim.json`, `evidence/g1-2026-12-22T07-36-41-566Z-e3-sim.json` |
| `pnpm verify` on the five live files (public servers, read only) | exit 0 on all five |

Mutation run on a scratch copy: the reviewer's 59 and 28 new ones on the changed code, 87 of 87 killed. In a first run five
survived (P06 and four new): four got tests, the fifth was in a redundant line, which was removed. That run also showed one timing-dependent test, now on a fake clock.

Not verified: the new payer with real ZEC (its tests use a fake network); cases e1, e4 and e5 with this code, simulated or live; step times of a paid
case outside the unit tests; a replacement on the real chain 97, whose nodes may word their refusals differently; a real relayer
outage. The new code opened copies of the live databases without a problem. The next live watcher will first expire the open
e2 order, one settler transaction.

Host decision (owner, 22 Dec 2026): OVHcloud VPS-1, monthly. Covers the choice of host only. Still to be asked: ordering the
machine, copying key files to it, `setLimits`/`setRoles`, publishing a demo checker key.

### G1 fixes: builder's own check and live rerun (22 Dec 2026)

After the fixes for review round 1: `pnpm typecheck` clean, `pnpm test` 220/220, `pnpm test:network` 8/8, `pnpm test:sim` exit 0,
`verify` exit 0 on the five earlier live files. No local key value found in 680 repository files (5 keys compared).
Live on Zcash testnet and chain 97 with the fixed code, first attempt each, all PASS: e1
(`evidence/g1-2026-12-22T07-50-50-871Z-e1.json`, 184.1 s to the decrypted balance), e2
(`evidence/g1-2026-12-22T07-55-01-248Z-e2.json`), e4 (`evidence/g1-2026-12-22T07-56-28-211Z-e4.json`, 243.2 s). e3 and e5 were not
rerun live at that point. Independent re-review: PASS, see below.

Host update (22 Dec 2026): no VPS plan in stock for Linux; the host is OVH Public Cloud, one `b3-8` (2 vCPU, 8 GB, 50 GB), Ubuntu 24.04, Europe.
The owner approved the five contracts. No machine exists yet.

### G1 review round 2 (22 Dec 2026): PASS

Same read-only Fable reviewer as round 1. All blocking findings closed, no new high finding. Carried into G2, to be fixed before
the hosted services are reviewed:

- Medium: `verify` accepts a file whose assertions are false or missing (`verify.ts:47-76`).
- Medium: a reservation can be marked `RESERVE_FAILED` while it is on chain, and is then never expired (`outbox.ts:122-124`,
  `quoteService.ts:164`).
- Low: `verify` does not check the `spend` hash, `roles`, `chainId`, or the desk against `deployments/97.json`; the payer answers
  `not_paid` while a restored wallet is still scanning; the order id is not validated before it names the lock file; the intent
  record is never read; a signed payment with too little window left blocks for about 100 blocks; `resume()` has no caller outside
  `scripts/g1.ts`; preflight skips owner funding; three rules without a test (resend window, 45 s spacing, `payByHeight`).
- Not verified by anyone: gas replacement on real chain 97, e5 live with the new code, a real reorganisation or relayer outage.

e3 was then rerun live with the fixed code: PASS, `evidence/g1-2026-12-22T08-30-14-646Z-e3.json`, `verify` exit 0. e5 was not rerun live (optional case).

## G2, column A (22 Dec 2026, builder's report, not yet reviewed)

Builder Opus 5.6. No transaction on the live chain 97, no ZEC spent, contracts unchanged, no evidence file changed (SHA-256 of all of
them compared before and after). The Zcash server, the chain 97 RPC and once Zama's relayer were read; the relayer check encrypted
the number 1 three times with a throwaway key and sent no transaction.

### Item 1: open findings of G1 review round 2

| Finding | Change |
|---|---|
| `verify` accepts false or missing assertions | New check `assertions`: each one true, every one the case needs present, the decrypted values in the file agree with the quote. From schema `cipherramp/evidence/2` (written by `pnpm g1` from now on) `timings` is required too. The older files of schema 1 lack it; that is listed under "not checked" and not hidden |
| `spend`, `roles`, `chainId`, desk | New checks `desk`, `roles` (each transaction sent by its role; the set must be the current one or in `history` of the deployment file) and `g`. A simulated file passes only against a local fork |
| Payment after `payByHeight` | The rule was there; now it has a test |
| Reservation written off while on chain | A used nonce counts as lost only after 30 s **and** when one final block has the nonce used and the order without the effect. `RESERVE_FAILED` orders are looked up until `expiry - 10 min` (`MIN_LOCK` of the contract) is final; one that is found gets its lock read, then settles or expires. A reservation without any decision for 10 minutes is parked with an alarm |
| Payer | `unknown` while the wallet is not scanned; order id checked before it names a file; the intent record is gone (the wallet's own record, found by memo, does the recovery; tested); `pay` takes a time limit and then answers `pending`; one payment signed and sent at a time |
| Preflight, surviving mutants | `owner funded` (18 checks); tests for the resend window, the 45 s spacing, `pay_by`, the busy answer and the others the reviewer named |

`verify` also reads the receipt a visitor downloads (`cipherramp/receipt/1`, as `web/lib/slip.ts` writes it).

### Item 2: `protocol/`

Constants, quote, nullifier, ABI and the lightwalletd reader moved there; the old paths re-export them. New: `api.ts` (6.1) and
`forwarder.ts` (the header of 5.3). **No `pnpm-workspace.yaml`, and `web/` is not in a workspace.** Tried in a scratch copy: with a root
workspace file that leaves `web/` out, `pnpm install` in `web/` installs the root instead and leaves `web/` without its packages.
`web/` takes the folder as `"@cipherramp/protocol": "file:../protocol"`; tried in the same copy: type check, `next build`.

### Item 3: H1 to H4, H6, cr-payer

`services/src/core/loop.ts` (main loop, liveness file, wallet guard), `services/src/payer/` and `services/src/cli/payer.ts`. Time limits: chain RPC
10 s with 3 retries, lightwalletd 10 s, encryption 120 s, decryption 60 s, the wallet process 180 s per command, then it is killed.

Measured on this Mac (11 cores): an encryption takes 3.5 s, the first one 11 s, and blocks Node for up to 1.0 s of that. To be measured again on two vCPUs.


Everything that can be built and tested without the machine comes first.

## G2, column B: web (22 Dec 2026, built by Opus 5.6, rerun by the coordinator, not yet reviewed)

Built: `/pay`, the forwarder, `/api/zcash/*`, browser FHE, `/status`, the shorter phone page, `web/COPY-REVIEW.md`, `protocol/` in place of the temporary copy.
Coordinator's rerun: type check exit 0, unit 155/155, browser tests 92/92 (360 and 1280 px), build check exit 0. `pnpm e2e:fhe` was not rerun.
Every live run and every `/pay` order so far used the mock. Open until a run against the real `cr-api`: a successful user decryption in the
browser, the onward transfer sent for real, the forwarder, a real wallet opening the ZIP-321 link. Not tested: Safari, Firefox, a real phone, Vercel.

For the G2 reviewer:
- Limits text, line 8 ("the desk's loss, not yours"): on `/pay` the blocks left come from the same Zcash server, so a wrong height could make a
  visitor pay too late. The wording must change or the risk must be named.
- "Do not pay now" starts under 4 blocks or under 5 minutes of lock; the builder chose these numbers.
- Gas at 16:25 local: desk 0.0075 tBNB (about 15 orders at the present drip), reserver 0.0044, settler 0.0046.

### Column A, item 4: `cr-api` (22 Dec 2026, same builder; not yet reviewed)

`services/src/api/` and `services/src/cli/api.ts`: the endpoints of 6.1, run and event tables, admission (H7), status, the door with the forwarder's
mark. Differences from the design: `docs/DESIGN-G2.md` 10.1. It calls `resume()` at start and every 30 s while a reservation is half done.
Limits come from the chain: today's `S` = 12 gives 6 demo runs at once and one more every 20 minutes.

Found by the tests and fixed:
- Four reservations in line need more than 90 s on the simulated chain, so the fourth failed. Each one ahead now gives 30 s more.
- With the Zcash server down the wallet guard held up the payer's main loop for 12 s or more. It asks beside the loop now.
- After a restart the watcher could report a payment as mined before the run said that it was sent.
- A payment whose block was replaced vanished from the view, so the page could not strike it out.

`protocol/` was last changed at 16:18 local (`Status.recent`, `RecentRun` in `api.ts`).

Not run: any live case; the real wallet under `cr-payer` (its process was tested with a stand-in for `zwallet`); the website against this API; anything on
Linux. At today's drip `cr-api` pauses both paths when the desk has less than 0.005 tBNB; it has 0.0075, so about five orders are left before that.

Checks of column A on the final code (all run by the builder):

| Command | Result |
|---|---|
| `pnpm typecheck` | clean, both configurations |
| `pnpm test` | 434 of 434, 19 files; T-A3 covers a kill after every database write and broadcast |
| `pnpm test:network` | 8 of 8 |
| the `sim` project (`pnpm test:sim`, throwaway keys in a scratch folder) | 10 of 10 in 514 s: H1 with ten reservations at once, T-A1 over HTTP, `cli/api.ts` as a process |
| `pnpm verify` on the nine live files | exit 0 on each; SHA-256 of all 16 evidence files unchanged |
| Mutation checks | 129 of 132 killed. The three left change nothing that can be observed: `Vmoved` (the next line throws), `S9` and `H2` (second guards behind a check that already refuses) |
| `tsc` in `web/`, read only | clean against the present `protocol/` |

### G2, column A: coordinator's rerun (22 Dec 2026)

Type check exit 0; unit 434/434; network 8/8; `verify` exit 0 on all nine live files; key scan of 2,657 files against 60 key files: 0 hits.
Simulation project: exit 0 (finished later the same day). Next: one builder joins web and back end on this Mac; then the live run.

Linux soak (arm64 container on this Mac, started 14:37 on 22 Dec 2026): 0 sync errors until 17:33. The Mac then slept until 18:38, with short
wake-ups; 5 sync errors in that window (timeouts, no DNS), and at 18:38 the wallet caught up to height 4,772,649 by itself, without a restart.
So this is about 3 hours of continuous running plus one real recovery from a lost network, not the 4 hours planned.

## G2: the two halves joined on this Mac (22 Dec 2026, built by Opus 5.6, not yet reviewed)

No transaction was sent and no ZEC was paid. Nothing in `contracts/` or `evidence/` changed. How it is built: `docs/DESIGN-G2.md` 10.2; departures: 10.1.

**Changed**
- `web/` and its mock follow the back end: a payment too small or too late does not end an order; `SETTLING` without `settle`; own-wallet orders are
  never queued; 404 and 409 of `pay` and `leave`; 503 until the chain was read; gaps in the event numbers for strangers.
- `RunView.received` (own runs, only with the run secret), shown on `/pay` as "What the desk received". T-A2 covers it. With the condition for the
  secret taken out, two tests fail.
- 429 has `why: 'open' | 'day'`.
- After a short payment `/pay` says that it cannot release the order and is not refunded automatically, that the full amount before the last block would,
  and that nobody has to pay again. The request is folded away. It is not offered with fewer than 4 blocks or 5 minutes left.
- Limits text, line 8, here, on the site and in the design: too low a height could make a visitor pay too late.
- `pnpm local` (`scripts/local.ts`, `scripts/local-process.ts`), stand-in Zcash network and wallet (`sim/zcash.ts`, `sim/zwallet.ts`), simulation build
  of the site, `pnpm e2e:joined` in `web/`.

**Found between the halves, or on the way, and fixed**
1. `/pay` promised a place in the queue when the desk was full. The desk never queues such an order.
2. 429 for "a run is still open" and for "too many requests" both read as "you used up today's runs".
3. The browser gave a reservation up after 90 s; the desk allows more when others are ahead.
4. "Your payment is sent" on an unpaid order while the Zcash server was down. "Released" while the release was not final. "The desk saw no payment" on an
   order that had received a short one.
5. A 503 with the desk's own reason was shown as "not answering".
6. The mock gave the secret view in the answer to `POST /runs`; the desk gives the public one.
7. The mark of the simulation build stayed in the site's own build as unused text. `check-build.mjs` caught it.
8. "Who can see what" named every fact twice on wide screens (a CSS rule, older than this work, on the site's own build too). The browser test now looks for it.

**Run in simulation** (`pnpm e2e:joined`: Chromium, production build, forwarder with pinned certificate and marks, real `cr-api`, `cr-watcher`, `cr-payer`)
- the one-button run to the end, a stranger refused, a transfer onward; `/pay` to release with two reloads; short, then exact; `cr-api` silent, killed with
  SIGKILL in the middle of a run, started again, page reloaded; `cr-api` down: the recorded run is offered, and the button returns with the desk.
- Each of the last two runs sent four reservations and four releases for four orders, and two payments for the two one-button runs. None twice.
- Replaced: BNB Chain by an Anvil fork of 97 with its own desk and keys; Zama's coprocessor, relayer and key network by the cleartext contracts and the
  SDK's `cleartext()` in the browser in place of `web()`; the Zcash network and both wallets by `sim/zcash.ts` and `sim/zwallet.ts`, one block in 5 s. Releases per hour: 20,
  not the live 12.

**Live mode**, only up to the refusal (17 checks ok, nothing started, exit 1): desk 0.0075 tBNB, reserver 0.0043986, settler 0.0046333, free inventory 499.379 cUSDCMock,
no open orders; 6 orders until `cr-api` pauses for the desk's gas (the "about 15" and "about five" above do not count the floor, or count it one too low).
Both live databases had the same SHA-1 before and after. Today's code opened copies of the desk's database.

**Checks on the final code**, one after the other (exit codes)

| Where | Command | Exit | Result |
|---|---|---|---|
| root | `pnpm typecheck` | 0 | |
| root | `pnpm test` | 0 | 437 of 437 |
| root | `pnpm test:network` | 0 | 8 of 8 |
| root | `pnpm test:sim` | 0 | 10 of 10 in 524 s |
| web | `pnpm typecheck` | 0 | |
| web | `pnpm test` | 0 | 158 passed (158) |
| web | `pnpm e2e` | 0 | 98 of 98 |
| web | `node scripts/check-build.mjs` | 0 | 281 files, 130 kB first load; exit 1 on a simulation build |
| web | `pnpm e2e:joined` | 0, 0 | 5 of 5, twice in a row (6.3 and 6.5 minutes) |

Key search over 3,152 files of the repo against 97 local keys: 0 hits.

**Not verified**
- Anything after `--yes-live`: the real wallets under the launcher, the time their scan takes, `testnet.zec.rocks` under all three services at once.
- Encryption and decryption through Zama's relayer from the joined page. The onward transfer with a real input proof.
- A real wallet that opens the ZIP-321 link. Safari, Firefox, a real phone, Vercel, Linux.
- `/pay` with the live limit of 12 releases an hour: it admits one own-wallet order an hour. The simulation used 20.

**Failures on the way.** One joined run and one `test:network` run failed at 17:32: the Wi-Fi of this Mac went down (`en0` inactive in the system log), and the fork
could not read the state it had not yet loaded. Both passed on the next run. A closed lid stops a live desk in the same way. The case with the killed
`cr-api` failed twice more through faults of the test: it expected a notice that three seconds of silence do not produce; and it started a run before the
last one was closed, got the recorded run (429 `open`, said correctly on the page) and took it for a live one. The page shows an arrival about a second before the
desk closes the run, so a visitor who starts again at once can meet the same message.

### First live run of the joined product (22 Dec 2026, 19:24 local, by the coordinator)

`pnpm local --chain live --yes-live` on this Mac; the button pressed once in a real browser on the production build. Public testnets, nothing simulated.
Before it, rerun by the coordinator: type checks 0, unit 437/437 and 158/158, `verify` on the nine G1 files 0. Browser and simulation suites of the joined
code: builder's report only.

- Run `a7a17beadbc491ac81f0bd7889d5bcb9`: lock shown at +5 s, paid at +26 s, settled at 191 s. Lock read in the browser 0.232347, equal to the quote.
- Reserve `0xe368c4151dc22b1b294bf6a5feb5b76bb716e3d41313526fc8db4b20359d8914` (668,186 gas), Zcash `23c4c2e17050aeff3a3cbc5821b688fdb6f340cb27edc1503bb2096fceeb1df7`
  (block 4,772,759), settle `0x53165a5f9497edbbaab18fade4df898af214dcfdb89a6c506a5f37cde498827e` (579,876 gas).
- A stranger's key was refused after 0.3 s. Onward transfer `0xb9f7cd205d0829d9a91e99aa9b51957927c8ec7775462c8f8a4d7ebeab1de004`: 0.182347 left, 0.05 received,
  both decrypted in the browser.
- Receipt from the page: `evidence/g2-2026-12-22T12-24-50Z-local-web-receipt.json`, `verify` exit 0; a copy with the payout changed by one unit: exit 1.
- cr-payer first split its notes into 8 (`45026cc00089110db130089c2fcaa642853ec46d39754dce4947c47ce532e1a2`), the first time with the real wallet.
- Afterwards: desk 0.007, reserver 0.0043318, settler 0.0045753 tBNB. Ctrl-C stopped everything and left no process.

Seen: one of six calls to `/api/zcash/tx/:txid` failed ("the public Zcash server is not answering"), the next five answered in 0.7 to 2.4 s.
Not run live: an order of `/pay` paid from a real wallet, the ZIP-321 link in a real wallet, any restart in the middle of a run.

### G2 code review, round 1 (22 Dec 2026, Fable 5.2, high, read-only): CHANGES REQUIRED

No way found to pay twice, release twice, pay for an order that is not locked, or strand inventory. 43 mutants of its own, 37 killed.
1. Medium: the live slip says the browser checks every step, but txid, block and confirmations are cr-api's word; the nullifier is compared only inside the receipt.
2. Medium: four of the browser's final checks have no test.
3. Low/medium: an order that released less than the quote (`UNDERPAID`) ends as `SETTLED`.
4. Low: after a long RPC outage a paid run can end as `NOT_PAID` and be released later.
5. Low: only cr-api has the log allow-list. 6. Low: two sentences of "Who can see what" are not exact. 7. Low: whole-table reads grow with history.
Not reviewed: `deploy/`, Vercel, the hosted machine, the browser suites. All seven go to the builder.

### Fixes for round 1 (22 Dec 2026, builder's report, not yet reviewed)

All seven findings were right. The reviewer's three reproductions were run again on the new code: each now fails on the line that asserted the fault. "Mutant" below:
the fix taken out by a script, the tests run, the file put back. No live transaction, no ZEC, contracts and evidence files unchanged.

| # | Change | Tests, each failing without the fix |
|---|---|---|
| 1 | `checkProof` in `web/lib/run-session.ts`: after the release the browser compares the nullifier of the final receipt with its own, and looks the payment up through `/api/zcash/tx`. Contradiction: a failure on the page. Silence: "Not checked", with "Try again". Until then stamps say "the desk says". `web/lib/server/zcash.ts`: a second connection when the first fails or is silent for 3 s, 9 s in all | `web/test/proof.test.ts` (24), `server.test.ts`; 19 mutants |
| 2 | Mock scenarios `other-order`, `other-token`, `short-release`, `order-gone` | `session.test.ts`; the four mutants the reviewer named die |
| 3 | `UNDERPAID` ends the run as `FAILED`, problem `underpaid`; runs already called `SETTLED` are corrected; not in `recent`, `finished`, `lastRun` | `api.test.ts`, `session.test.ts` |
| 4 | `paymentOf` uses the watcher's `judge`; the watcher publishes the height only after it has judged | `api.test.ts` |
| 5 | One logger with one allow-list and a scrubber for free text in `core/loop.ts`, used by all three; wallet stderr and uncaught errors go through it. `cr-doctor` and the soak client of `deploy/` keep the plain logger | `log.test.ts` |
| 6 | The sentence names every server that sees the IP address. Code made to match: salt and hash are deleted after midnight UTC, or when a run still open then is over (`forgetVisitors`), with `secure_delete`. Hourly backups hold them up to 48 hours more, and the page says so | `api.test.ts`; `words.test.ts` compares page and design |
| 7 | Open rows picked in SQL, seven indexes; the first pass of a process still judges every order | `growth.test.ts`: 24 random stories against a full judgement, and no full read after the first pass |
| deployment review | `cr-watcher`: a pass with several payments and a silent Zcash server took longer than 90 s and would have been killed. Each question that ends now counts as a sign of life (`Loop.progress`, `reporting`); what is asked beside the passes does not | `loop.test.ts`: three questions of 52 s in one pass, and one that never ends |
| notes | `cr-api`: at most 200 connections, headers within 4 s, request within 5 s | `http.test.ts` |

Watcher pass with one open order, before and after: 200 settled orders 5.9 ms and 0.16 ms; 800: 25.9 and 0.15; 2,400: 88.4 and 0.22. `openOutbox` at 2,400: 6.8 and 0.006 ms.
Still read whole: once per Zcash block the wallet's list against our records; `pnpm exceptions`; `payoutsSince` in `cr-api`.

**Failures on the way.** The first batch of web mutants looked all dead and proved nothing: the shell passed two test files as one name, vitest found no test and ended with 1. Run again,
five of twenty survived (block height, the lock's receipt for a stranger, BNB Chain silent, a stamp before the contradiction, the notice for a stranger). Each has a test now.
My first version of the logger also filtered `cr-doctor` and the soak client, and took away the memory, disk and run lines the soak report reads. Seen by reading `deploy/`, before any
review; anything started there between 20:41 and 21:16 with a copy of `services/` from this Mac may lack those fields.
In `services/`, two mutants of the watcher, one of the run's end and one of the outbox query survived at first and have tests now.

**Final rerun.** `web/` last changed at 21:12:36, `protocol/` at 20:39:33, `services/` at 21:46:21 (local). What does not use the code changed after 21:16 was not run a second time.

| Where | Command | Exit | Result |
|---|---|---|---|
| root | `pnpm typecheck` | 0 | |
| root | `pnpm test` | 0 | 505 of 505 |
| root | `pnpm test:network` | 0 | 8 of 8 |
| root | `pnpm test:sim` | 1, then 0 | 9 of 10, then 10 of 10 on the same code; see below |
| web | `pnpm typecheck`, `pnpm test` | 0, 0 | 195 of 195 |
| web | `pnpm e2e`, `check-build` | 0, 0 | 106 of 106. The run before failed on one new test that asked once too early; the test was wrong |
| web | `pnpm e2e:joined` twice | 0, 0 | 5 of 5, 5 of 5 (6.8 and 6.5 minutes) |

Key search over 3,234 files against 88 local keys: 0 hits.

**Open: one simulation failure without a proven cause.** At 22:01 to 22:10 "an own-wallet order, the queue, leaving it, and a desk that is full" ended with a run `FAILED` while it waited for four reservations.
The same code then passed the whole suite once and this test four more times with a log of each step: always 25 s for a reservation, against limits of 90 to 180 s. Processor load was low in
the rerun, not measured in the failed run; no network change in the system log. The failed run kept no log, so the reason (most likely a stalled read of the fork from the public RPC) is a guess.
(Explained later: finding 1 of round 2, below. The guess was wrong.)

**Not verified.** The new checks on the live desk with a real browser: only the lookup function was run against `testnet.zec.rocks`, read-only, for the payment of the first live run. The new liveness signal in a real
outage under `cr-doctor`. The new version on the live `desk.db`: a database made by the old code was opened with the new one, and got its indexes. `deploy/` was type-checked against the new code, not run.

## G2 package 3: one Linux machine, prepared without the machine (22 Dec 2026, builder's report, not reviewed)

`deploy/` and the runbook `docs/DEPLOY.md`. Everything below ran against a container of Ubuntu 24.04 with systemd on this Mac (Colima, arm64, 3.9 GB), in
simulation with throwaway keys: an Anvil copy of BSC Testnet, the made-up Zcash of `sim/`. No live transaction, no ZEC spent, no remote machine, no file of
`../cipherramp-local` read by the machine or the containers except zingolib's public source. The desk still runs on the laptop.

| What ran | Result |
|---|---|
| `setup.sh` twice | Second time: every row ok, no file rewritten |
| push, install, switch | Push 3 s; setup, push and install together 17 s with everything cached; switch 4 s |
| zwallet from the pinned source on Ubuntu 24.04 arm64, by the machine's own script | 237 s, two jobs |
| zwallet for x86-64, cross-built on arm64 with Ubuntu 24.04's compiler | 192 s. The first attempt, a build under emulation, failed: the linker crashed in qemu |
| That x86-64 program, Node x64 and the locked packages under emulation, against the public Zcash testnet | Throwaway wallet made, 120 blocks read in 6 s, followed the chain 2 minutes, 0 problems, 55 MB |
| cr-watcher and cr-payer in their units with the real zwallet (arm64) and throwaway wallets, on the public Zcash testnet | Ready after 2 s; both wallets killed with -9: back and ready; clean stop 0.9 and 0.7 s; ready again |
| Encryption natively on arm64 in the container | 25.2 s the first time, then 5.5 and 5.7 s; Node blocked for up to 4.7 s; 214 MB |
| Encryption under the x86-64 emulation | 46.6, 37.2, 36.1 s, Node blocked for up to 34 s. Says nothing about a real processor |
| `kill -9` of cr-watcher, cr-payer, cr-api, both wallets; of cr-api during the reservation | Each run released, checks of the visitor green, 72 to 81 s |
| Restart of the container with a run under way | Released after 70 s |
| Halted cr-watcher (stale file) | Killed by cr-doctor and running again after 149 s; the run was released after 207 s |
| Memory limit | Killed by the kernel, started again |
| Rollback with a run under way, and forward again | 5 s; released |
| Copy, damaged copy, restore | Damaged copy refused, desk untouched. Restore 1 s, a new run released. The payment of the forgotten order shows as UNMATCHED |
| Zcash server blocked for 150 s with a run under way | Button paused with that reason; released after 221 s |
| Who can read which file; port 9000; no mark; no pinned certificate | 22 checks and 5 checks, as wanted |
| Soak script, one run every 4 minutes for 6 minutes, faults api, watcher and reboot | Report made. It counted the restarts I had caused and an unmatched payment left by the restore. The run after the reboot was refused, because its visitor's cut-off run was still open: the next address now changes every minute (not run again) |
| Telegram stand-in: service stopped and started | One message each; the token is not in the journal |

**Failures on the way.** SQLite made the shared database 0640, so the second service of the pair could not write it: "attempt to write a readonly
database". Both units now make the file first. A test container with full rights cleared the emulation entries of the Colima VM (`binfmt_misc`); they were
put back with the command Colima itself uses, and the test image now masks those units. One rollback test failed because its visitor had used up its three runs.

A `find` with the wrong size filter made the first soak report fail. A release pushed before the change of roles would have refused the machine's own receipts in `verify`; the
runbook now pushes again after it.

**Not verified.** Anything on real x86-64 hardware, the time of an encryption there, OVH's network, the public servers from a data-centre address, ufw and
sshd under a real provider, unattended reboot, swap, the 24-hour soak itself, Vercel, `fund-payer.ts` (type-checked only), a lost machine rebuilt from its copy.

### G2 package 3 review, round 1 (22 Dec 2026, Fable 5.2, high, read-only): CHANGES REQUIRED

Reviewed: `deploy/`, `docs/DEPLOY.md`, in its own container and on its own fork.
High: H1 the deploy tools lose their fields in the new log allow-list; H2 the way back can stop at an open order that nobody can expire, and nothing covers stolen keys;
H3 a restore forgets orders that were paid after the copy, without a warning; H4 the soak report can pass with failures and cannot pass without them.
Medium: M1 `cr-tool client` spends without a yes; M2 site words and contract limits can part; M3 the runbook's helper fails in zsh and two checks cannot fail;
M4 the lost-machine path stops; M5 failed copies pile up; M6 no sweep command. Also eight low points. All go to the builder.

### After the fixes for round 1: coordinator's check and second live run (22 Dec 2026, 22:39 local)

Rerun: type checks 0, unit 505/505 and 195/195, network 8/8, `verify` 0 on all live files. Simulation and browser suites: builder's report (one simulation
run failed and then passed on the same code; no proven cause; given to the reviewer).
Live run `7a2d95cd1dfa0191e71cb74a792a279a` in a real browser: cr-api was killed with SIGKILL just after the ZEC was sent, came back in about 3 s, and the page was
loaded again. One payment (`b841906ff770e987e0b235310bf1f1346a2490d82bdee17a3a61765216c9148f`, block 4,773,216), one release
(`0x3c1419853d808b86877299cffeb1fc9cc2ec028aafe6c11037614b17e5d0e340`), 177 s, 0.253883 decrypted in the browser. The page itself found the Zcash transaction and matched
the nullifier. The new code continued the live databases. Receipt: `evidence/g2-2026-12-22T15-39-30Z-local-web-api-killed-receipt.json`, `verify` exit 0.

### G2 code review, round 2 (22 Dec 2026, Fable 5.2, high, read-only): CHANGES REQUIRED, narrow

All seven findings of round 1 confirmed fixed with the reviewer's own reproductions. New:
1. Medium: the one failure of the simulation is a real fault. The time limit of a reservation follows the order of admission, its turn at the reserver does not; a run
   admitted first and served last has 90 s for four turns. Reproduced on fakes. On chain 97 (about 15 s each) the fourth turn ends near 60 s, so it was not met live.
2. Low: deleted salts and visitor hashes stay in `desk.db-wal`. 3. Low: a watcher whose passes all fail looks healthy to cr-api.
4. Low: two stamps count as checked before the proof is. 5. Low: missing tests (90 mutants, 75 killed, 4 equivalent or nearly).

### Fixes for round 2 (22 to 23 Dec 2026, builder's report, not yet reviewed)

All five findings were right, and so was the note. The reviewer's reproductions were run again on the new code. No live transaction, no ZEC, contracts and evidence files unchanged.

| # | Change | Tests, each failing without the fix |
|---|---|---|
| 1 | Reservations take turns by the end of their limit (`Outbox.inTurn`), which is the order of admission but for a later run with fewer before it. Limit 120 s, and 30 s more for each run reserving at admission. A run whose own transaction is the open one is not ended, and has 90 s left after it to read the lock; `cr-api` goes on with that reading while others reserve. A reservation signed after the limit is not sent. Browser: gives up after 90 s without an answer; while the desk answers, the desk decides (last stop 20 minutes) | `api.test.ts`: four at once at 25 s and 32 s each, five at 32 s, the first ready last; a run that is never ready; a transaction of 200 s; late signature. `outbox.test.ts`, `session.test.ts` |
| 2 | `DeskDb.emptyLog`: checkpoint with TRUNCATE after the deletion and once at the start of `cr-api`, without waiting (`busy_timeout` 0 for that call); busy: again at the next pass | `api.test.ts`, "on a disk": the bytes of salt and hash searched in `desk.db` and `desk.db-wal`; a second connection that reads, and one that writes |
| 3 | The watcher's report says when a pass last came to its end and what the last one failed at (BNB Chain, Zcash server, wallet, other). After 60 s without a whole pass `cr-api` admits nobody and names that. A watcher that does not report at all is no longer called a trouble of Zcash | `api.test.ts`: five ways to fail, each with its reason and the way back; one that is gone |
| 4 | PAID and 3 OF 3 are full stamps only when the whole proof is ok. Before that the slip says that the browser found the transaction, and that whose payment it is, is the desk's word | `proof.test.ts`: another output, another opening, no opening, looked at in every state on the way |
| 5 | Tests only: pool that is not shielded; a stranger's look with the lock's receipt silent; transaction, height and hash one by one; which Zcash connection is kept and which closed; `alarmOnce` with another text; `secure_delete` with the bytes already in the database file | `proof.test.ts`, `server.test.ts`, `growth.test.ts`, `api.test.ts` |
| note | `cr-watcher` reads receipts with a client that does not touch the liveness file (`beside`) | `loop.test.ts` |

Each part of the changes, and each of the surviving lines named by the reviewer, was taken out by a script and the tests run: 43 mutants. Three outlived the first version of the tests (going on with an open
reservation while others reserve; the order of turns, in the run tests; the reason when a pass fails after judging) and got a test each; in the end all 43 died. The new tests of finding 1 on the old source: 10 fail.

The reviewer's files on the new code: `queue-late` 3 of 3, the first admitted run served second instead of last, limits 120 to 210 s; `forget` finds neither salt nor name in either file, now and 600 passes later; `fnp2` ends
on its own line that asserted the old fault, status `paused`, "BNB Chain testnet is not answering the desk", and the paid run `SETTLED` afterwards; `lie-zcash` shows PAID and 3 OF 3 as the desk's word in each lie about the payment.

**The open simulation failure of round 1 is explained** by finding 1. The guess written there, a stalled read of the fork, was wrong.

**Failures on the way.** Three new tests were wrong at first, not the code: one waited in real time for a relayer that was made to refuse, one asked for seven runs where at most five can begin at once, one took the lock's receipt from the owner of the run as well.
My first version named BNB Chain when the Zcash server did not answer the question before a release; seen by reading, before any test, and tested now.

**Final rerun, one after the other, 23:52 to 00:28.** Last change: `services/` 23:50:09, `web/` 23:52:18 (`COPY-REVIEW.md`; code 23:51:49; `next-env.d.ts` is written by each build), `protocol/` 20:39:33 on 22 Dec (local).

| Where | Command | Exit | Result |
|---|---|---|---|
| root | `pnpm typecheck`, `tsc -p deploy/tsconfig.json` | 0, 0 | |
| root | `pnpm test` | 0 | 528 of 528 |
| root | `pnpm test:network` | 0 | 8 of 8 |
| root | `pnpm test:sim` twice | 0, 0 | 10 of 10, 10 of 10 (8.6 and 8.5 minutes) |
| web | `pnpm typecheck`, `pnpm test` | 0, 0 | 207 of 207 |
| web | `pnpm e2e`, `check-build` | 0, 0 | 106 of 106 |
| web | `pnpm e2e:joined` twice | 0, 0 | 5 of 5, 5 of 5 |

Key search over 3,230 files against 116 local keys: 0 hits.

**Not verified.** Nothing of this ran on chain 97 or on the live `desk.db`. The checkpoint was tested with two connections in one process, not with the real watcher process beside it. `deploy/` was type-checked against the new code, not run.

### Fixes for package 3, round 1 (22 Dec 2026, builder's report, not yet reviewed)

Rehearsed in the Ubuntu 24.04 container (arm64, simulation, throwaway keys, own Anvil fork). Final runs of `faults.sh` (22:44 to 23:09) and `checks.sh` (23:09 to 23:21, 58 checks) on the
tree as of 22:43:44 local: newest file in `services/` 21:46:21, `web/` 21:12:36, `protocol/` 20:39:33. Same checksum over those folders at 23:31. No live transaction, no owner flag on chain 97, no real machine.

| Finding | Change | Rehearsal |
|---|---|---|
| H1 | `deploy/src/log.ts`: own fields, no sums or addresses in free text | Every line of the deploy tools read back; the only address in the journal is the desk's own public one, from `cr-watcher` |
| H2 | `cr-tool orders [--wait]`; `owner-tx.ts` with `orders`, `expire`, `pause`, `resume`, `--quote-signer`, `--with-open-orders N`; "The way back" and "Keys stolen" in the runbook | Way back with one known and one unknown order: the watcher released the first, the owner expired the second. A thief's two locks: pause, refusal without the number and with a wrong one, new roles, expire, resume; the old key then reserves nothing |
| H3 | `restore` lists and refuses reserved or paid orders, `--forget-open-orders`, `replaced-<time>` as a source; `UNMATCHED` in the runbook | Paid order forgotten on purpose, named by `cr-tool orders`, found again with `replaced-…`, released once |
| H4 | `soak.ts` rewritten; ends by itself; 7-minute block, IPv4 and IPv6, confirmed first | `soak-report.ts`: a clean day passes, 26 planted cases, each of the 18 rows failed at least once. A 30-minute soak: outage told after 6 minutes, killed client counted, timer off at the end |
| M1, M2 | `client --yes` on the live chain; `push.sh` stops when site and contract limits differ | Refused on the live facts; refused with limits as after the cut-over |
| M3 | `deploy/env.sh`, `fetch-copy.sh`, `send-copy.sh` | zsh and bash; broken connection, cut-off and damaged tar: nothing kept or sent |
| M4 | `keys import` and `unpack` keep what is the same, refuse what is not, repair owner and mode | Machine killed with a paid order; a second container rebuilt from the two files; a new run released, the lost order named |
| M5, M6 | Failed copies removed; `pnpm desk:owner --action sweep`, with a dry run | Three failed copies left nothing; sweep on a stand-in wallet |
| Low | Folder of a refused import removed; payments looked for before a second one; `zwallet` check as `cr-build`; seed phrases by checksum; copy before a switch; wording | Each tried: a payment broken off after sending, and one whose answer was lost, were each sent once; `/bin/true` refused as zwallet; 0 hits in this repo's 340 files, 1 with a planted phrase |

Stop limit, asked by the coordinator: `cr-watcher` stopped after 35 s in a pass with a silent Zcash server; a halted one after 144 s. A pass with many questions can outlast the 140 s and is then
cut off like a crash. Both runs were released.

**Failures on the way.** The first scan for seed phrases took twelve list words of TypeScript for one. The first planted-failure run leaked lines from one case into the next (the test's fault, not the report's).
**Not verified.** Real x86-64 hardware, OVH, the real 24 hours, Vercel, the real wallets in sweep and `fund-payer`, every live owner transaction.

### G2 code review, round 3 (23 Dec 2026, Fable 5.2, high, read-only): PASS for hosting on testnet

All findings of round 2 confirmed fixed (45 mutants, 42 killed; TRUNCATE checked beside a real second process; one stack in simulation). One low finding, F1: a second
call for a reservation could follow the next run's transaction and leave its own run no time to read the lock. Fixed by the coordinator in
`services/src/desk/quoteService.ts` as the reviewer proposed, with a test that fails without it; the reviewer's twelve stories pass on the fixed code; unit 529/529.
The simulation project ran again after this change: 10/10, exit 0, 503 s (23 Dec, done 01:12 local).
Coordinator's rerun before that change: unit 528/528 and 207/207, network 8/8, `verify` 0 on 11 files, key scan of 706 own files: 0 hits.
For later: L1 a run waits without a stated reason while the RPC gives no receipt; L2 `Outbox.#serve` has no try/finally; L3 two surviving mutants; L4 two sentences beside
a failed check; L5 bare numbers in the log scrubber, connection cap, no per-visitor limit on `/api/zcash/*`.

### G2 package 3 review, round 2 (23 Dec 2026, Fable 5.2, high, read-only): CHANGES REQUIRED, narrow

All ten findings of round 1 confirmed fixed by the reviewer's own reproductions. One new medium finding (N1: the soak report passes days that failed) and eleven low
ones (N2 to N12: runbook lines, the lost-machine wallet height, pause depending on the order search, option texts, `$HOST` in zsh, old copies, restore details). Sent to the builder.
Zcash fee, asked by the reviewer: read by the coordinator from the raw data of nine real testnet payments (v6, two actions): value balance 2,000 zat each. `FEE_ZAT = 2_000` is right;
the 5,000 per action in `deploy/cutover/send-zec.ts` is an upper bound, not the fee.

### Fixes for package 3, round 2 (23 Dec 2026, builder's report, not yet reviewed)

Rehearsed in the Ubuntu 24.04 container (arm64, simulation, throwaway keys, own Anvil forks). No live transaction, no owner flag on chain 97, no real machine, no real wallet opened.
No file in `contracts/`, `services/`, `web/`, `sim/` or `evidence/` was changed.

| Finding | Change | Rehearsal |
|---|---|---|
| N1 | `deploy/src/soak.ts`: starts counted by systemd (`restarts`) as well; memory fails at 0 or no number; new rows "all three services run at the end" (last line of cr-doctor, not older than 3 minutes), "no trouble told by cr-alert outside the 15 minutes after each fault", "the soak lasts 24 hours" (else `SHORT` in the title). Exit code 0 only for a finished soak without a failed row. IPv6, the bot's token and seed phrases by checksum (`deploy/src/phrase.ts`, shared with `scan.ts`). cr-doctor writes `active` for each service, and 0 MB for one that is stopped: until now it wrote the memory of the whole machine then (`machine.ts`), so the memory row could not have failed in life | `soak-report.ts`: clean day passes; 37 planted cases right; each of the 21 rows failed at least once. The reviewer's `rv-soak.ts`, unchanged: control exit 0, its six bad days exit 1. A stopped cr-payer on the machine: `"payer":0` in both fields |
| N2 | Runbook: the two timers start again in step 1 of the way back; `cr-doctor.service` once in "Keys stolen" | Target off, watcher and timers on: `cr-check` 34 s old after 65 s, before that older facts |
| N3 | `keys import` starts the viewing wallet 100 blocks before the oldest payment, or the last scan, of a database that is there; refuses when the database does not say; `--from-height N`. The runbook restores the databases before `copy-keys.sh` | Lost machine: the copy had read to 4,800,563, its oldest payment was at 4,800,037, 4,799,937 was handed to `import-ufvk`. Two payments made after the copy were listed `UNMATCHED`. The stand-in wallet now honours the birthday |
| N4 | `pause` goes on when the search for open orders fails, and prints that; every other action still stops | Search made to fail with one open order: `pause` sent, `orders` and `resume` refused |
| N5 | `owner-tx.ts` names `--owner-said-yes 97`; the other scripts already name what they accept | Used as printed: `owner-tx.ts`, sweep, `fund-payer`, the copy scripts, `restore`. `client.ts` and `soak start` only by reading |
| N6 | Only `/run/cipherramp-incoming`, no folder as an argument | `/run/other` still there after the call |
| N7 | `CR_HOST`; `push.sh`, `copy-keys.sh`, `fetch-copy.sh`, `send-copy.sh` refuse a target without `@` | Each refused |
| N8 | `send-zec.ts`: see below | `deploy/test/earlier.ts`; sweep and `fund-payer` on stand-in wallets |
| N9 | The hourly job deletes `replaced-*` after 48 h, by the time in the name; a line in the runbook to delete the laptop's copies | 49 h old: gone, 47 h: kept |
| N10 | cr-alert asks the chain about each `UNMATCHED` order and keeps the Settled ones; cr-doctor and cr-alert leave those out, `cr-check` says how many. Two payments for one order both stay | In `checks.sh`: Reserved keeps `LOOK`, Settled gives exit code 0 and "1 more left out" |
| N11 | `restore` starts only what ran; after a failure the old files come back | Planted: `chown` fails after both files were moved, `mv` fails halfway: same inodes, same services as before |
| N12 | Runbook, each line named by the reviewer | "Keys stolen" step by step on a new container, twice moving the signer aside: `preflight` complained of nothing but the pause |

**N8, what the states mean** (zwallet/README.md, zingolib 1b088d2, `services/src/zcash/payer.ts`). `calculated`: signed, not known to be sent; a kill right after sending leaves it so. `failed`: also set when the server's answer was lost.
Both can still be mined until their last block. So `earlier()` does not wait for them, and does not send either: it names the transaction and the block after which to call again. Only when that block is read and the server does not know the transaction is it over.
**The fee.** `MOST_PER_ACTION = 5_000` is what is set aside, not the fee; the comment says so. Sweep of 6,110,000 zat on the stand-in (9 actions, 45,000 set aside): fee 9,000 leaves 36,000 behind, fee 45,000 leaves 0, fee 45,001 is refused by the wallet and nothing is sent.

**Failures on the way.**
The planted day emptied the journal so fast that journald dropped lines from about the 30th case on; the test restarts journald between cases now.
My first `restore` could leave the desk stopped when two restores fell into one second, and deleted a file whose `mv` had failed; both seen in the rehearsal of N11 or while reading it, both fixed and tried.
The first run of `faults.sh` stopped at 02:08: the made-up Zcash network on the Mac ended when it answered a caller that had just been killed (`sim/zcash.ts`, left as it is; `deploy/test/sim-host.ts` now survives it). All was started again on a new fork.
`checks.sh` failed once, because it had stopped the desk before a restore and expected it to run afterwards; it now checks that it stays stopped, and starts it.
The stopped service with 300 MB was seen in the last run but one; so the last run was started once more from the beginning.

**Final runs, one after the other, on one fresh container, 03:33 to 04:15** (tree of 03:30:18; same checksum over `services/src`, `web/lib`, `web/app`, `web/components`, `protocol`, `deploy`, `scripts` and `docs/DEPLOY.md` before and after).
Newest in `services/` 01:03:03 (23 Dec), `protocol/` 20:39:33 (22 Dec).

| Command | Exit | Result |
|---|---|---|
| `deploy/test/faults.sh` | 0 | 21 checks |
| `deploy/test/checks.sh` | 0 | 51 checks |
| `deploy/test/soak-report.ts` | 0 | clean day, 37 cases, 21 of 21 rows made to fail |
| the reviewer's `rv-soak.ts`, unchanged | | 0 for the clean day, 1 for each of the six others |
| `deploy/test/earlier.ts`, sweep and `fund-payer` on stand-ins | 0 | |
| `pnpm typecheck`, `tsc -p deploy/tsconfig.json`, `pnpm test` | 0, 0, 0 | 529 of 529 |

The lost machine and "Keys stolen" were rehearsed at 03:05 to 03:21, before the last change to `machine.ts` and `checks.sh`.

**Not verified.** Real x86-64 hardware, OVH, the real 24 hours, Vercel, every live owner transaction, the real wallets in sweep, `fund-payer` and `import-ufvk` with an old birthday (how long the real wallet needs for the blocks is not measured), `failed` as a real wallet reports it, a real `/revoke`.
In this round the way back to the laptop was rehearsed only for step 1.

### Coordinator's check after the fixes for package 3, round 2 (23 Dec 2026, 04:18 local)

On the laptop: shell syntax, both type checks, unit 529/529, `deploy/test/earlier.ts` and the key scan (708 own files, 0 hits) pass. `owner-tx.ts` and `copy-keys.sh` without the yes send and copy nothing;
targets without `@` are refused. Nothing outside `deploy/` and `docs/` changed. `soak-report.ts`, `faults.sh` and `checks.sh` only run inside the machine or container: not rerun by the coordinator,
handed to the reviewer (round 3).

### G2 package 3 review, round 3 (23 Dec 2026, Fable 5.2, high, read-only): PASS

N1 to N12 confirmed fixed by the reviewer's own runs; nothing stands against renting the machine or the cut-over. Two points to settle before `soak start`, both done by the coordinator:
- S1, a planned reboot could use up the allowance of two failed runs: with `--visitor auto`, `deploy/src/client.ts` waits up to three minutes for `/api/status` and logs `waited-for-desk` with the seconds.
  Tried on a simulated stack on the Mac whose door opened 25 s after the client started: waited 25 s, then SETTLED with every check green. `soak start` refuses while `/run/reboot-required` exists (read, not run).
  Not rerun after this change: `faults.sh`, `checks.sh`, `soak-report.ts` in the container.
- S2, the runbook said services stopped by hand stay stopped after a restore; section 4 now says what happens.
For later: the 15 minutes after a planned fault excuse any alert text; no row notices that cr-alert did not run; a seed phrase with one word per journal line; `alert.ts:99-107` second payment for a settled order
the database does not know, and no cap on calls; `send-zec.ts:51`; `preflight.ts:22` does not look for the viewing wallet; `DEPLOY.md:62` the 6 M zat; `sim/zcash.ts:158-166` throws when the caller has gone.

### Container tests again after S1, and the real cause of S1 (23 Dec 2026, 08:50 to 09:50 local, coordinator)

On a fresh Ubuntu 24.04 stand-in (arm64, simulation, throwaway keys), from a copy of the tree of 08:50: `faults.sh` 0, `checks.sh` 0, `soak-report.ts` 0 (every one of the 21 rows was made to fail).
`soak start` with `/run/reboot-required` present: refused, exit 2, no timer (now run, not only read).
A planned reboot in a short soak: the run it cut off is lost, as planned, and the next run was released. Three rows of that report failed: SHORT (0.1 h); 2 of 3 runs (the one cut off; 24 hours allow two);
and "silent about: reboot", because a container keeps the `boot_id` of its host, so `alert.ts` cannot see a restart there. **The message about a reboot is still unproven until the real machine.**

S1 had another cause than the one written above. The refusal the reviewer saw was `open`: the visitor's address was made from the minute, both runs began in the minute 22:00, and the run that was cut off is still open for its visitor.
Waiting for the desk does not help against that. `--visitor auto` now takes a random address. Tried on the stand-in: a client killed after `admitted`, the next one started in the same second. Before: refused `open`, exit 1; now: SETTLED, every check ok, exit 0.
The wait of up to three minutes stays; in this reboot it was not needed (the desk was up in under 5 s). Deploy type check 0. The change of the address came after the three scripts, and has not been seen by the reviewer: for the final review of G2.

### Leftover findings, measurements, README, CI (23 Dec 2026, 14:00 to 15:00 local; built by Opus 5.6 high)

**Fixed.** The points left "for later" by the last two reviews: a job that throws at once no longer stops the outbox; decimal amounts of three digits or more are hidden in logs; the slip says that a refused receipt is
only the desk's word and that a reservation is slow; the soak report excuses only trouble that fits the planned fault and ends within 20 minutes, and has a row for the silence of `cr-alert`; `preflight` looks for both
wallets; `alert.ts` caps its calls; `send-zec.ts` with a transfer that has no height. New: `pnpm measure` and `docs/MEASUREMENTS.md`, `README.md`, `LICENSE`, `.github/workflows/ci.yml`, `docs/VIDEO.md` (draft).

**Ran, before the review:** type checks 0; unit 530/530; web 209/209; simulation 10/10; browser 106/106; joined 5/5; network 8/8; contracts 81/81; web build and `check-build` 0; `verify` 0 on all 11 live files; key scan over
350 files, 111 keys, 0 hits. The unit, web, contract, build and `verify` steps ran in a copy of only those files that git would publish, without `cipherramp-local`: that is what CI does.

**Review (Fable 5.2 high, fresh, read-only), round 1: PASS for the fixes and for the random visitor address; CHANGES REQUIRED for README and CI.** The simulation needs `contracts/out`, which neither the README nor the
`slow` job built; the README was unfair to zec-desk about encrypted amounts; "Try it" promised a button that is not hosted; three sentences of the video draft said too much; the desk's cost left out the gas it gives
away. All taken. Not taken: bare integers and two-decimal numbers in logs, which look like heights and durations.

**Found while following the README in a fresh clone:** `pnpm local --chain sim` failed when the folder's path is long, because macOS cuts the path of a socket off after about 100 bytes. Fixed; it then started in 54 s,
answered `live` and stopped cleanly.

**Review, round 2 (same reviewer): PASS for all three.** Four small points, all taken: what `POST /api/runs` also requires, the registry (read on chain: `cUSDCMock` is the registered token of `USDCMock`), a test for the
block an order is read from, one word of the video draft. Afterwards unit 531/531 and web 210/210.

**Stand-in Ubuntu machine** (arm64, simulation, the tree of 14:15): `faults.sh` 0, `checks.sh` 0, `soak-report.ts` 0; each of the 22 rows was made to fail. The later change of `alert.ts` is run separately, see below.

**The later change of `alert.ts` and `chain.ts` on the same stand-in, 15:06 to 15:23:** `checks.sh alert` exit 0. `checks.sh backup` exit 1, one line: `and it says so: '0', wanted '1'`. The desk said "2 more left out: UNMATCHED here, but
Settled on chain", which is right: this was the second run on one machine, and the first had left one such payment. The check wanted exactly 1; it now takes any number above 0. The new pattern was tried on the line above, the whole
`backup` part was not run again.

**Not verified:** CI on GitHub itself; the native x86-64 build of `zwallet`; a payment from a wallet that is not ours; everything that needs the hosted machine.

## Any provider, not only one: the first look at a machine (23 Dec 2026, built by Opus 5.6, reviewed by Fable 5.2)

The first rented machine reached Cloudflare and Google, and not the Zcash server, Amazon or Ubuntu's archive (three tries each, 09:31 UTC); an hour later all of them. The runbook would have found that out in the middle of the setup.

- `deploy/machine/first.sh`: run over ssh before anything of ours is on the machine. System, size, clock, the servers the machine needs, three tries each, and services and programs that no Ubuntu package brought. Changes nothing.
  Two are easily forgotten because only the Zama library calls them: the public key for encryption on Amazon S3 in Ireland, and a Sepolia RPC.
- `first.sh --user`: makes the user `ubuntu` with root's SSH key, for providers that give only `root`.
- `setup.sh` wrote its SSH rules to `10-cipherramp.conf`. sshd takes the first value it reads, and this provider has `01-permitrootlogin.conf`: root and passwords would have stayed open (`setup.sh --check` would have said so). Now `00-cipherramp.conf`.
- `docs/DEPLOY.md` names no provider any more.

**Review, round 1 (Fable 5.2, a fresh agent, read-only): CHANGES REQUIRED.** It planted a shell script as a service and `first.sh` called it fine; "this machine will do" stood over open questions; the Sepolia RPC was missing and Ubuntu's
servers were guessed instead of read from the machine's apt sources; `setup.sh` did not load its SSH rules again when an earlier run had stopped between writing and loading them, and `--check` read only the files; five gaps in the runbook; one
false sentence here. All taken. The row for vercel.com is gone: the machine never calls it. The reviewer also ran the two things that had not been run (`--user` without a user `ubuntu`, the whole `setup.sh` beside the provider's file): both good.

| Ran after that | Result |
|---|---|
| `first.sh` on the rented machine, 10:45 UTC | every server reached; `look` twice for the provider's program |
| `first.sh` in the test container: clean; with a script as a service and a loose program; without a network | nothing foreign; both named; exit 1 |
| `--user` where `ubuntu` has another key, twice | both keys stay, listed, once each; exit 0 |
| `sshd -T` beside a provider's `01-` file that allows both | with `10-`: root yes, passwords yes; with `00-`: no, no |
| The whole `setup.sh` beside that file, in the test container | exit 0 in 2 min 2 s, every row `ok`, both SSH rows among them |

**Review, round 2 (same reviewer): CHANGES REQUIRED, two points in `first.sh`, both taken and both cases run again:** without `apt-get update` it tried no package server and called every package foreign; `--user` glued a key to a last line
without a newline. Nothing left in `setup.sh` and the runbook. Not reviewed: these two last changes, and `kernel_updates` in `setup.sh` below.

## The rented machine (23 Dec 2026, x86-64, Vietnam, 4 vCPU, 8 GB, Ubuntu 24.04)

| Step of DEPLOY.md section 1 | Result |
|---|---|
| Network, 40 rounds in 18 minutes, 8 servers each | 319 of 320 connections; the one missed was the relayer, in the first round |
| `first.sh`, then `--user` | every server reached, `look` for the provider's own program; `authorized_keys` of `ubuntu` holds only our key |
| `push.sh --setup`, 11:09 UTC | the laptop lost the connection after 95 s; `setup.sh` went on by itself to the end. `--check`: every row `ok` |
| Kernel | it was 6.8.0-31 of April 2024, with no package that brings newer ones. done here by hand: `linux-image-virtual`, now 6.8.0-155. `setup.sh` has got a step and a `--check` row for it since; neither has run on a machine |
| `install.sh`, started on the machine itself (`systemd-run`), so that the laptop may sleep | exit 0; the wallet program built in 536 s: the first native x86-64 build |
| `cr-release switch` | `20261223T110900Z-f59eef53`; no service runs |
| `cr-tool trial --minutes 10` (T-O1), 15:12 UTC | exit 0. Throwaway wallet made in 0.6 s, first reading of the chain 4.5 s; followed it for 10 minutes, 0 problems, 21 MB; encryptions 21.8, 7.4, 7.3 s (limit 12 s for the later ones), Node stood still for up to 5.0 s, 237 MB |

## The cut-over (23 Dec 2026, 15:17 to 15:33 UTC). The desk runs on the machine

The owner said yes to six things in words ("Dong y"): three key files to the server, new limits, new roles, at most 0.1 test ZEC, 0.15 test BNB, one real run. The provider had not yet said what its root program `sshd-telemetry` is for; the owner
was told that it could read the three keys, and that only testnet keys may ever be there.

| Step of DEPLOY.md section 2 | Result |
|---|---|
| 1 | 0 open orders, no other process on the wallets |
| 2, 3 | RESERVER `0xd3071F212BE6a97E1eCA573Db5959b2a9BA2dB06`, SETTLER `0x2FB9042EF16df8d3e6A6F591265B4d1DA98ab9F1`; payer wallet, birthday 4776496 |
| 4 | three files taken, owners and modes read back; viewing wallet birthday **4776614**, "it cannot spend" |
| 6, 7 | `setLimits(2000000, 20, 0.0002, 20)`: `0xa147ba612598ef0fb4d4353faaf11e60356fa549d32af2314834507012da7f78`; website and README follow, `readme.test.ts` 1/1 |
| 8 | `setRoles`: `0x13b4bc0749e0e8a3f8e3a78e1cc5d70fb537e3f2482c667f8b24384260720583`; read back from the chain; `verify` passes on all 11 live receipts |
| 9 | release `20261223T152445Z-0d7ead5b` |
| 10 | 10,000,000 zat in 8 notes, Zcash `fa161252132441212b4392efa3522306b519191f96edc71759b81665240e4774`, mined |
| 11 | new `deploy/cutover/fund-gas.ts`: 0.03, 0.03, 0.0835 tBNB: `0x3d5c8f112d876d3e58796f1cebe059937a823ab8257c4ec57c70744130bd85fc`, `0x35993ba86c58a529c0394d57fbd3ab7969f8808b1b09528ca5b2c68458fe65a8`, `0x119058f69ff40997ec603f664c9065c3154d5691e008fd646c27897386495812`; the owner keeps 0.0358 |
| 12, 13 | inventory 498,892,770 base units; `preflight` exit 0, every line `ok` |
| 14 | three services active; `cr-check` all `ok` (one look fell into a scan and said `LOOK`; a minute later `ok`) |
| 15 | one real run, `ok: true`: lock checked after 32.4 s, paid 39.9 s, mined 106 s, settled **182.2 s** after the start. Order `0x3950db0791e7c551e8adff7096248fed0b5e3e0334c38307d56f3e27a9467a1f`, reserve `0xaefefd724c34ae0304e4325e42b8bd5621f5d2ceac70fdcdfbee00c525c530f8`, Zcash `1f6b84adef490a86eabd2587a1df9d7bcbbb13ed29ab9940f3a90557914f85e4`, settle `0xbf4e79cde215671d2054daadd81db027e17327f39df44f7061371dc787b68da9`; receipt `evidence/g2-2026-12-23T15-33-20Z-server-receipt.json` |

**Not done:** step 16 (copies of the machine's keys to the laptop), section 3 (website), the alarm bot, the 24 hours, `verify` of this run from another machine, the simulation and browser suites after the new limits (unit and website suites: below), a reboot with the services on.

**After the cut-over:** unit 531/531 and website 210/210. One unit test failed at first: `verify.test.ts` took the first set of roles in `97.json` for the one of G1, which is only true until the keys change. It now looks for the set of the order.

## The website (23 Dec 2026, 15:44 to 15:50 UTC): https://cipherramp.vercel.app

The owner said yes ("Dong y") to a new Vercel project, the machine's address and key in it, and a public site. Project `cipherramp`, plan Hobby, no git link; 78 files went up; build about 60 s,
`check-build.mjs`: 281 files read, first load 130 kB.

| Check | Result |
|---|---|
| **[assumed]** in DESIGN-G2: a Vercel function reaches an IP address on port 8443 with a pinned certificate | **ran: true.** `/api/status` answers `"backend":"up"`, `"mode":"live"` |
| `node:http2` to the public Zcash server from a function | ran: `/api/zcash/tip` gives the height |
| Region | the first deployment ran in Washington (`iad1`) although `web/vercel.json` says `hkg1`; set on the project and deployed again: `hkg1`. `/api/status` from Vietnam, warm: 0.2 to 0.4 s |
| Pages `/`, `/pay`, `/recorded` in a browser | shown, no console message, "Live, 15 live runs left this hour" |
| Unknown API path, `/.env`, `/vercel.json` | 404 |

**Later the same day, after a second yes ("Dong y"):**

| Step | Result |
|---|---|
| Firewall rule live | 150 requests in a row to an unknown API path: 120 answered 404, 30 got 429; the page itself 200; `/api/status` 200 a minute later |
| One run through the public site, in a browser, 16:06 UTC | done in **159 s** on the page's own clock: lock checked at 34 s at the latest, three confirmations at 146 s, released at 148 s; the browser decrypted 0.278245 cUSDCMock; no console message |
| "Send 0.05 onward" | the new address paid with the 0.0002 tBNB of the new drip: `0x350ea40d821e8b372e2c5c2ab397295bc1eff22e549e0bb8a490f03a9f8ec366`; 0.228245 and 0.05 decrypted |
| Receipt | `evidence/g2-2026-12-23T16-09-15Z-hosted-web-receipt.json`; `verify` exit 0 |
| The machine afterwards | `cr-check` all `ok`, 0 restarts, 0 open orders |

**Own wallet, through the public `/pay`, 16:17 to 16:21 UTC (definition of done, point 6):** 0.0005 test ZEC to `0x19A3…2bd6`, an address of ours whose key the server does not have. Lock read after 9 s; the `zcash:` link of the page was taken apart as a wallet does it,
and paid by the laptop's test wallet, which is not the server's: `6ffedaf46da024fcd637755eb2e53a08f641e7949fc20bee1f2693fb9ec3bc3a`; seen in the mempool, block 4776758, released `0xe1ef6edaad0bf05f67c2f6238651ad26a7d44627be63c3bdf0f71856d2464071`, 0.3105 cUSDCMock.
Receipt: `evidence/g2-2026-12-23T16-21-36Z-hosted-web-own-wallet-receipt.json`. It is our wallet program, not yet a wallet of others such as Noir.

**The soak began at 16:12:46 UTC and ends by itself 24 hours later.** Planned on the machine with systemd, so that it does not depend on the laptop: cr-api killed (run of 16:53), cr-watcher (18:53), the Zcash server blocked (21:33), a reboot (24 Dec, 02:53),
the burst of 14 and then 12 starts at 15:41. There is no Telegram bot, so messages are judged in the journal of `cr-alert`.

**Not done:** the result of the soak; other browsers and phones on the public site; a visitor's own Zcash wallet (Noir).

**Review by Fable 5.2 (fresh, read-only), 23 Dec, of everything since the last one: nine findings, all low or medium, all taken.** `setup.sh`: started from a root login it would have closed the door for the only user with a key; a failing `apt-get`
was swallowed; a versioned unsigned kernel counted as a meta package (each tried again with stand-ins for the commands, not on a machine). `fund-gas.ts`: does not start while a transaction of the owner is pending. Old limits in `contracts/README.md`.
`measure.ts`: names where receipts come from and groups the gas given away. This log: full hashes, the receipt of the first machine run in `evidence/`, three sentences that said too much. Second look: PASS. The firewall rule, open then, went live the same evening.

## Recorded mode on a real hosted run (23 Dec 2026, 16:17 to 16:37 UTC, built by Opus 5.6, not reviewed, not deployed)

The website replayed the script run e1 and could not decrypt its amount. It now replays a run made through the public site, whose **demo checker key is published on purpose** (allowed by the owner; DESIGN-G2 2.4, D4).

- `scripts/record-run.ts`: one run with the website's own code (`web/lib`), Node in the place of the browser. Without `--yes` it only names the cost; `--check` runs the page's checks on the recorded file.
  The recipient's key and the run secret stay in the process; before writing it searches both files for them.
- `web/public/recorded/run.json` replaces `web/fixtures/recorded-e1.json`. The page (`web/lib/recorded.ts`, `web/components/recorded.tsx`) makes seven checks. New: the locked and the paid amount, decrypted live with the published key, from the handles on chain; and a key made just now is refused.
  A check without an answer for two minutes is "Not checked".
- `web/scripts/keys.mjs`, used by `check-build.mjs` and the tests: derives the address of every 32-byte value in the build and in `web/public`, and refuses any that is the key of an address named there or in `97.json`, and any under a name that says key or secret. Allowed by address: the
  published checker, and two test keys that Zama ships inside `@fhevm/sdk` 0.13.9. A new recording has to be entered there and in the README.

**What the published key can do.** Read in the contract: `reserve` gives the checker `locked`, `settle` gives it `paid`, and no function takes a checker as its caller. Read on chain 97 (`persistAllowed`): yes for these two handles; no for the recipient's balance, the desk's
free stock and the desk's balance. Its address has 0 tBNB, nonce 0 and no token balance. The handle of the recipient's balance after the release
cannot be computed later from `paid` (tried by the reviewer, `eth_call` with state override): `trivialEncrypt(0)` and `add` give another handle in every block, and `add(tokenZero, paid)` reverts for the checker. It would be the same number anyway.
What a holder of the key can do on the access list: pass on the reading of these two handles, or make them public. Nothing more, and it cannot be taken back: there is no revoke.

| Ran | Result |
|---|---|
| The one run, 16:21:49 to 16:24:56 UTC, through https://cipherramp.vercel.app | released 183 s after the start, balance read at 187 s; 50,793 zat, 0.315424 cUSDCMock. Order `0x72f1d9292f939670c209e9355a3eb4f8f9fbafc28ce4623b369c9ec5f2d678ab`, lock `0x12b96082fde3d998c9a2e1212aeeea4d63aff5c7a8de2e0085a6ced2792b1256`, payment `c4f05b1b17d5c23a52f0579d09338b7cfbaa7f9f29414ed062fe7f071ce2665d`, release `0x79dd32dde97dafb89fc373ca9a59d22833a62804e240d28879b9573fcfb1bb02` |
| Receipt | `evidence/g2-2026-12-23T16-24-52Z-hosted-web-receipt.json`; `pnpm verify` exit 0 |
| T-B3: production build on this Mac, no back end, Chromium at 360 and 1280 | recorded mode after 0.1 s; all seven checks hold on the real networks 11 to 13 s after opening the page; nothing of Zama's is asked before the click |
| The same with the relayer blocked | amounts "Not checked", the other six hold |
| Each value of the file altered alone (unit) | a check fails, except for the times, the event names, the texts `source`, `site` and `note`: no public network knows them, and the page says so of the times |
| First build | the new key scan stopped it: the two keys of `@fhevm/sdk`, and Next's own preview keys, which stay on the server and are left out by file name |
| `pnpm typecheck`; `pnpm test`; website unit; Playwright mock and built; `e2e:fhe` | clean; 531/531; 216/216; 108/108; 1/1 |
| `check-build.mjs` | 280 files, first load 130 kB, as before |

**Not done:** the site is not deployed with this, so nothing of it was seen on Vercel; `e2e:joined` and `test:sim` were not run; no browser but Chromium. The recorded slip no longer shows an onward transfer: `g1-…-e1.json` and the hosted run of 16:06 still do.

## Recorded mode, after the independent review (23 Dec 2026, 17:04 to 17:20 UTC, fixed by Opus 5.6, the fixes not reviewed yet, not deployed)

Verdict of the review: changes required, narrow. Publishing the key was found safe.

**Correction: the first load of the front page is 286 kB of script, gzipped, not 130 kB.** The three places above that say 130 (the website's build, its deployment, the recorded mode) counted only the scripts every page shares: the check looked for whole paths in Next's manifest, which puts them together from
pieces, and found none of the page's own. For the same reason its guard against Zama's code in the first load did not look at those scripts. A real Chromium loads the same 15 scripts, 286 kB. No budget in kB is written down for the first load; the rule in DESIGN-G2, no FHE code in it, holds, now checked.

| Finding | Seen before the fix | Now |
|---|---|---|
| M1 the guard | markers planted in a page chunk: exit 0 | takes the file names from the manifest, stops when it finds none; the same plant: exit 1; `KMSVerifier` is no marker any more, our own constants have it |
| M2 "Any other key is refused" | false as written: recipient, desk and token can read some values | "A key made just now is refused", and why: it is not on the access list on BNB Chain, so the request ends before Zama's network is asked. Also in the slip of a live run, which now says "Everyone but you and the desk sees" instead of "Everyone else sees" |
| L1 a missing receipt | one server says null: two checks "Does not hold", in Chromium; drpc said null once in 12 requests for receipts that exist | asks the other servers. None has it: "Not checked", unless the recorded block, which names all its transactions, does not name this one. A server that is behind the release: "Not checked" |
| L1 the live run | a missing receipt was already "not checked"; an order read from a server behind the one with the receipt could have refused an honest order (by reading, not seen) | told as not checked, and asked again |
| L2 Zama's SDK and the first server | first server blocked: amounts and refusal "Not checked" | takes the first server that answers, when the key is opened; all seven hold. The CSP already allowed exactly these three |
| L3 the key search | role addresses came from a file that Vercel does not get; `public/` read by ending; no `.map` | role addresses in `web/scripts/keys.mjs`, a test compares them with `97.json` and its history; all of `public/`; `.map`. A key planted in `public/planted.bin` stops the build check. Allowed besides Zama's two: the first Hardhat account, from a comment in viem's source |
| L4 an order that names the published checker | accepted | the API refuses it as `checker` and as `recipient`; one constant, `PUBLISHED_CHECKER` in `protocol/constants.ts`. **Only when the machine gets a new release**; README and page do not promise it |
| L5 the sentence "not tried" | | replaced above by the reviewer's result |
| L6 a new quote signer | the recorded run would say "Does not hold" | step 8 "Record the run again" in DEPLOY.md, section 2, keys stolen |

`run.json`: only the text `note` was changed, to the words the script now writes; it had promised "can read nothing else".

| Ran | Result |
|---|---|
| root, website and deploy type checks; `pnpm test`; website unit | clean; 534/534; 228/228 |
| Playwright, mock and built, with a new test: first BNB server blocked, all seven hold | 110/110 |
| `e2e:fhe`, a transfer encrypted in the browser, simulated on chain 97 | 1/1 |
| T-B3 again, Chromium at 360 and 1280 | all seven hold after 13 s |
| `record-run.ts --check`, `measure --check` | good; good |
| Production build and `check-build.mjs`, also with only `web/` and `protocol/` as on Vercel | 410 files, no problem |
| Key scan of the repository | 264 files; the published key only in `run.json`; two harmless hits, the scanner's own pattern and a planted value in a test |

**Not done:** no further live run; nothing deployed; `e2e:joined` and `test:sim` not run after these fixes; no browser but Chromium.

**On the public site (23 Dec 2026, 17:27 to 17:36 UTC).** Second review by Fable 5.2: PASS, on one condition: the published address must be refused before or together with the page. The website's forwarder does it now (`web/lib/server/forwarder.ts`, one test, website 229/229); the desk's own refusal follows after the soak.
The first deployment **failed** in `check-build.mjs`: Vercel puts the scripts into `static/immutable/chunks`, so the repaired check found no folder and stopped the build; the old site stayed up. It now looks for scripts by name in both layouts; tried on a copy laid out as on Vercel, with and without a planted chunk (exit 1 and 0).
Second deployment: `/recorded/run.json` 200, an order with the published address 400, region `hkg1`. These two late changes (forwarder, `check-build.mjs`) have not been seen by the reviewer; they are for the review of G2.
**The soak so far:** cr-api killed at 16:54 UTC between reservation and payment; the run was released after 131 s and `cr-alert` said it.
Seen in the console of the built-in browser, from an earlier page load of that evening: four answers 429. Not from our firewall (its only 30 are the test of 16:05). Which server gave them is not known: the log had dropped them. The two runs in that browser went through. To be watched in the runs of 24 Dec.

### The soak after 9 hours (24 Dec 2026, 01:21 UTC): two rows failed

13 of 14 runs of the soak released with every check green; nothing paid or released twice, no alarm. Faults made so far: cr-api 16:53, cr-watcher 18:55, Zcash server blocked 21:34 to 21:41. `cr-alert` told all three and the end of the third.

**1. Run `8ba2f4ec…2957` ended NOT_PAID.** The payer signed `bf1e7db8…000a` at 21:34:16, as the block began: "Transmission error", connection refused. The server answered again from about 21:41. The payer did not send the same transaction again: `payer.ts` marks a transaction as re-sent *before* its first broadcast (`rebroadcast.add`), so within one call it is never sent a second time, and it waited for the expiry instead. The run was ended at 21:54:40, the payer's job at 22:27:46. No money moved and the words on the page were true, but the run was lost although the server was back. By estimate, not measured: 36 blocks of about 25 s are 15 minutes, so some 7 were left at 21:41. To be fixed after a look at what the wallet file says of a transaction whose sending failed (`calculated` or `failed`).
**2. Memory of cr-payer, 92 -> 158 MB** (limit of the row: 20%). One step of 51 MB within the minute 20:53:19 to 20:54:20, while a payment was being built like all others; then 148 -> 158 until 22:17, since then flat for 3 hours over 4 payments. It is in `zwallet` (101 MB of its own), not in Node (60 MB). Limit of the service: 1,200 MB. The cause is not known; a leak that grows with each payment is not what the numbers show. **The reboot at 02:50 UTC starts the payer afresh, so the row can turn green at the end without anything being fixed: it stays a finding.**

### A signed payment that could not be sent is sent again (24 Dec 2026, 01:20 to 01:50 UTC, built by Opus 5.6, not reviewed, not deployed: the soak goes on with the old code)

**The cause was larger than written above.** `rebroadcast` alone did not lose the run. Read in zingolib (`send.rs`, `fail_unsent`): one try that fails marks the transaction `failed` and gives its notes free. The payer only sent `calculated` ones again, and `zwallet broadcast` refused `failed` ones.
And free notes are a second fault: tried on zingolib's made-up chain, two orders signed in one outage spent the same note, so that only one could ever be mined.

| Changed | |
|---|---|
| `zwallet/src/main.rs`, `broadcast`, `reopen` | after a try that failed the transaction is `calculated` again and its notes stay taken, until it is mined or expired; a `failed` one that has not expired can be sent too. (A kill while sending leaves `calculated`; `failed` is left by an older zwallet, a reorganisation, or a kill in the instant between zingolib's `failed` and `reopen`.) New direct dependencies `pepper-sync` and `zcash_primitives`, both in the build before; for tests zingolib's `testutils`, not in the program |
| `services/src/zcash/payer.ts` | sends the same transaction again when the server answers and does not have it mined, at least 12 blocks are left **by the server's height** (after an outage the scan is behind), it has not expired, and no other attempt is alive; at most once per height, also over many short calls. Still one signing or sending at a time |
| `services/src/api/progress.ts` | a job that is `unknown` names a txid; the page took that for "Your payment is sent". It stays "Paying…" now |
| `scripts/outage.ts`, `lossy-proxy.ts` | the live test: nobody listens on the local proxy for a while |

| Ran | Result |
|---|---|
| The fault as a unit test, before the fix | `not_paid` instead of `paid` |
| `pnpm typecheck`; `pnpm test` | clean; 549/549 (15 new) |
| `cargo test` of zwallet, its first tests, on zingolib's made-up chain | 4/4. With `reopen` after a failed try taken out, the first test fails at its check of the status (`failed`, not `calculated`). With that check and the one of the notes taken out as well, the second of two orders is refused: "nullifier was already revealed" |
| Zcash testnet, old then new `zwallet` on one wallet file, by hand | the old one after the outage: "already failed, not sending it again"; the new one sent it: `cf9383cfd543e085483ef4278561439279d6b0a2883e13bcc7c3a321dcac9a14`, block 4778123 |
| Zcash testnet, `scripts/outage.ts`: connections refused for 150 s from just before the signing | sent again 3 s after the server was back, with 27 blocks left; one transaction, `772ee000f6229825d07775942fc662b89cdefbf0ef652ea729453b70fb50cd54`, block 4778140 of at most 4778165. `evidence/zcash/outage.json` |

Both payments: 20,000 zat from the laptop's test wallet to itself.

**Read, not tried on the real server:** an answer "already exists in mempool", or that the server knows the transaction, counts as success in zingolib (`transmit.rs`); the made-up chain does the first. One try takes 3 s when the server refuses at once, up to about 53 s when it goes silent in the middle; other orders wait that long, as for a first try. A silent server is noticed by the payer's own question before that.
**Not covered:** a transaction the server took and then forgot (`transmitted`, `mempool`) is not sent again.

**Memory of `zwallet`.** Not a proving key built each time: `zcash_primitives` keeps one per circuit version for the life of the process (`cached_orchard_proving_key`), and the step came after earlier payments. The list of server attempts is limited to 1,024.
Ran: 18 payments in one process on the made-up chain on this Mac: 129 MB before, 133 MB after. So nothing seen that grows with each payment. Most likely Linux's allocator keeping the working memory of one proof; that is a guess, not measured on Linux. No fix.

`pnpm test:sim` twice on this code: **8 of 10**, then 10 of 10 (680 s). The two failures, "H1: ten reservations" and "takes inventory out", were calls to the local Anvil copy of BSC Testnet that were not answered in time (`eth_estimateGas`, `eth_call`); neither test uses the payer or Zcash. `cargo test`, `pnpm test` and a live wallet ran on the Mac at the same time.
Most likely load or the public RPC behind the copy; not proven. The simulation has its own stand-in for `zwallet`, so it shows only that the ordinary path still works.
**Not done:** nothing deployed; the new `zwallet` was not built on Linux; no outage during a run through the whole desk (payer, API and page together), only in parts.

**Review of the re-send by a fresh Fable 5.2 (24 Dec 2026): PASS**, no way found to pay an order twice; four low findings, being fixed (result below or above this note). It doubted that run `8ba2f4ec…2957` had enough blocks left for the new code. **Measured** from the block times at `testnet.zec.rocks`: quoted at block 4777474, so payable up to 4777510 (to within one block); when the server was back, the chain stood at 4777491: **19 blocks left, 12 are needed**. The new code would have tried again. That the payment would then have been mined in time is likely, not shown.

### The four findings of that review (24 Dec 2026, fixed by Opus 5.6, the fixes not reviewed yet, not deployed)

| Finding | Now |
|---|---|
| L1 killed between zingolib's `failed` and `reopen`: after the restart a new payment could take the note | `run` with a spending wallet reopens first of all, before it reads a command (`reopen_payments`): `failed`, with a memo, not expired by the height in the file, and sharing no note with a transaction that is not `failed`. Of two that share a note, one. A split has no memo and stays `failed`: nobody sends it again, and it would hold every note |
| L1 when the height in the file is old | the note is held until the sync has scanned up to the expiry height, then zingolib (`expire_transactions`) makes it `failed` and frees it; a block that has the payment replaces the record by a `confirmed` one. One without an expiry is never reopened at the start; zingolib builds none |
| L2 two conditions without a test | two tests in `payer.test.ts` |
| L3, L4 wording | corrected above, in the comment and in the README of zwallet |

| Ran | Result |
|---|---|
| `cargo test` of zwallet | 8/8, four new, each on a wallet file read again: the next payment takes another note and both are mined; expired meanwhile; mined meanwhile; what must stay `failed` |
| Without the reopening at the start (and the checks before the sending) | "Ironwood nullifier … was already revealed" |
| Without the comparison of notes | "what must stay failed" fails |
| `payer.ts` without `alive.length === 1`; without `tip < only.expiry` | each time exactly its new test fails |
| `pnpm typecheck`; `pnpm test` | clean; 551/551 |

The tests call `reopen_payments` themselves; that `run` calls it before its first command is by reading. No testnet transaction, `test:sim` not run again.

`pnpm test:sim` once more on the code with the four fixes (24 Dec, 02:28 to 02:36 UTC): **10/10** in 507 s, with a load of 11 on the Mac. The two timeouts of the morning did not come back; their cause stays unproven.

**Second look of the reviewer at the four fixes: PASS.** It also drove the real `run` on a wallet file with a `failed` payment: reopened before the first command. One low finding: without the memo filter in `reopen_payments` all tests stayed green. New test `a_failed_split_gives_its_notes_back_and_a_start_leaves_them_free`: fails without the filter, `cargo test` now **9/9**. The new binary was started on an empty throwaway wallet against `testnet.zec.rocks`: opened, synced, `list`, closed. **Open:** the Linux build, and an outage on the machine itself; both after the soak.

### Soak, second check (24 Dec 2026, 04:54 UTC, 12.7 h): three rows failed

**The check came two hours late**, so the run through the public site was not under way during the reboot; one was made at 04:54 instead (below).
**Reboot, 02:54:40 UTC: good.** All three services `ready` 18 s later. The run under way (`67f2cfd5…0ae8`, job accepted 0.5 s before the reboot) was paid once after it and `SETTLED` at 02:56:23, 132 s after its start. The soak's own client was killed with the machine, so that run is counted as "ended without a result" and is one of the two missing in 18 of 20. The next run, started 34 s after the boot, took 114 s.
**New: services ended themselves three times, not planned.** cr-payer 03:50:06, cr-watcher 04:33:06 and cr-payer 04:33:06: "the wallet does not follow the chain any more". Before each, minutes of `Timeout expired` from `zwallet`'s sync. A restarted wallet was `ready` within 2 s and had caught up; the watcher worked on while the payer timed out (03:46 to 03:50, 04:20 to 04:29). This points to a connection that hangs and is used again, not to a dead server; not proven. The button was paused twice for 9 minutes; no order was lost. Given to the implementer.
**Memory of cr-payer: explained.** After every start it stands at 50 to 70 MB and goes to about 157 MB with the first payments, then stays (02:55 57, 02:56 156; 03:50 70, 04:16 157). A working size, no leak. The first hour of the soak had been measured before that step. The row's threshold stays as it is.

**Run through the public site after the reboot (24 Dec, 04:54 UTC, from the Mac):** `d66edafd…120f`, `SETTLED` after 119.7 s, quote, lock and arrival checked by the client, exit 0.

### The wallet's sync stalls: one silent connection, used for ever (24 Dec 2026)

**Read, in the pinned zingolib.** `LightClient` makes one gRPC channel (`GrpcIndexer::new`) when it opens, and every `sync()` takes a clone of it. The endpoint sets a connect timeout, and no keep-alive. tonic makes a new connection only when the old one reports an error, and one that is silent reports none. A request that runs into its limit does not close it. After a new block the sync asks for three lists of subtree roots, one after the other, with 120 s each.
**Ran, old binary, empty throwaway wallet, `testnet.zec.rocks` behind a local proxy** that lets established connections fall silent while new ones work: `Timeout expired` after 15, 20 and then every 25 s, the rhythm of the journal, for 11 minutes, on one connection to the end. Silent just when the subtree roots are asked for: **360 s without any error**, then one without its line on stderr, then every 25 s.
**The journal fits, and corrects the entry above.** The guard ends a service after 10 minutes in which the wallet is behind *and the Node client gets every answer*: so the server answered other connections from the same machine all the time. Counted back, cr-payer stood still from about 03:40 (cr-api lost its connection at 03:40:39) and cr-watcher from about 04:23, six minutes before their first error. So the watcher did **not** work on from 04:23 to 04:29. Both falling silent at about the same minute points to a common cause between the machine and the server; which one is not known.
**What it does not explain:** the short ones (03:59, 04:19 to 04:21, 04:43, 04:46), after which the old process went on by itself. There the connection came back or was reset, or the server was slow. That the long ones on the machine were silent connections is therefore very likely, not seen on the wire.

**Fix, `zwallet/src/main.rs` only** (`KeepSyncing`; the loop of `run` calls it). (1) After a failed sync the next one gets a new connection. If none can be made the old one is kept and the sync says what is wrong, as before. (2) When a running sync has been incomplete for 20 s, one small request goes over the same connection; no answer in 10 s and the sync is stopped, then (1). No process ends, so a server that is down causes no restarts. It is the one task that also builds and broadcasts, so it never runs during either. `WalletGuard` stays as the last resort.
**Ran, new binary, same three silences:** complete again after **20 s** (idle), **47 s** (fetching blocks) and **38 s** (subtree roots), on connection 2, same process. The button was paused for about 10 minutes before. A broadcast that is itself caught in the silence adds up to about 50 s.
**`protocol/lightwalletd.ts` does not have this weakness:** a request without an answer in 10 s drops the connection, and the retry makes a new one. A test says so now; no change to the code.

**Tests.** `cargo test` **12/12**, three new: a payment broadcast into the silence stays `calculated`, and goes out once over the new connection; silence in the middle of a block; a server that is down and comes back. All three fail without (1). (Corrected after the review: without (2) only the one in the middle of a block fails; in the other two the wallet is complete when the silence starts, so (2) never runs.) `pnpm test` 552/552 (one new), `pnpm typecheck` clean. `pnpm test:sim` was not run. No testnet transaction. **Open:** the Linux build and the real machine, after the soak.

**Review of the new connection by a fresh Fable 5.2 (24 Dec 2026): CHANGES REQUIRED, narrow; the logic was not broken** by silence at five kinds of request, a reorg, a black hole of 120 s, a flapping line and a slow healthy sync. Its three points, done:
- The sentence above on the tests was false; corrected.
- An error status that the server sent (`RESOURCE_EXHAUSTED`) counted as no answer and stopped a healthy sync. It is an answer now; test `a_refusal_is_an_answer_and_does_not_stop_a_slow_sync`, which fails without the change.
- The reason why no new connection could be made was thrown away. The next `sync_error` names it; test `why_no_new_connection_could_be_made_is_told`.
`cargo test` **14/14**.

Re-review of these three: **PASS**, with one note, done: the test of the new error text now checks the text (`KeepSyncing::reason`), `cargo test` 14/14.

### Soak 1 ended early; new release; the outage once more (24 Dec 2026)

**Soak 1** was stopped at 06:27 UTC after 14.2 h, because it could not pass any more: `evidence/g2-soak-1-2026-12-23.md`. 21 of 23 runs good, `verify` passes on 21 of 21 receipts, nothing paid or released twice. Failed rows: the two runs, the unplanned restarts, the two pauses. Its burst was not run.
**Release `20261224T062709Z-e1a014ec`** (re-send, new connection, refusal of the published address): `zwallet` built on the machine in 170 s, the first Linux build of this code; switched at 06:30, three services `ready`, preflight exit 0, `cr-check` fine. The desk's API has therefore refused `PUBLISHED_CHECKER` by itself since then (by code; not tried there). The changes in `setup.sh` were not applied to the machine.
**The outage of 21:34 made again on purpose, on the machine:** Zcash server blocked for 7 minutes the moment a run was being paid. `3240bab7…d1d6` was signed at 06:33:11, its sending failed, the payer said `waiting-to-send-again`; 06:40:08 `sent`, the same transaction; mined 06:41:20; run `5cf531e5…2bb9` `SETTLED` after 559 s, every check of the visitor green. Before the fix this ended NOT_PAID.
**Soak 2** runs from 2026-12-24T06:42:24Z to 2026-12-25T06:42:24Z with the same plan: api 07:17, watcher 09:52, Zcash 12:32, reboot 02:50, burst 06:11 UTC.

### Noir Wallet on testnet (24 Dec 2026, with the owner; the clicks by the owner's Codex session)

Noir Wallet 2.3.0 in a new Chrome profile; Testnet Mode under Developer Settings works, the wallet shows a `utest1fl2…lzvd` address. As a custom Zcash server it refused `https://testnet.zec.rocks` ("RPC GetLightdInfo returned application/grpc content type"): it needs gRPC-web. Ran from here: Noir's own testnet server answers 503, `https://zcash-testnet.chainsafe.dev` answers gRPC-web and stood one block behind zec.rocks (4778920 / 4778921). Funded with 0.005 test ZEC from this Mac's test wallet: `27dd93bd…d594`, mined at 4778922. Open: the custom server in Noir, its balance, and a payment with a memo back to our wallet.

**Result: passed (ran).** Noir accepted `https://zcash-testnet.chainsafe.dev` as its custom Zcash server. The balance stayed "unavailable" for about 14 minutes; "Resync Zcash" from block 4778800 showed 0.005 ZEC after about 20 s (reported by the Codex session). The owner confirmed one payment on the wallet's own screen: 0.0002 test ZEC, fee 0.000024, `19cdb371…cfe1`, mined at 4778974. Read by our wallet program on this Mac: 20,000 zat, status confirmed, the 68-byte memo equal character by character. Limits: the receiver was this Mac's test wallet, not the desk's watcher, and no order was behind it. Decision of DESIGN-G2 4.2: build the button (package N).

### Package N: "Pay with Noir Wallet" (24 Dec 2026)

`web/lib/noir.ts`, `web/components/noir.tsx`, `remember()` in `web/lib/run-session.ts`, `web/components/request.tsx`, setup steps on the `/pay` form. Adapter `@rhea-finance/zcash-wallet-adapter` 0.2.13 from npm (no licence stated; not copied); its three dependencies are left out with pnpm overrides, because `/core` and `/noir-wallet` do not import them. Rules: a `utest1` address or nothing is sent; the request must still be open after the connect window; the order remembers in the browser that the wallet has the payment, before the wallet gets it; only a refusal brings the button back by itself. Ran: web unit tests 242/242, `/pay` browser tests 26/26 with a wallet made in the test. **Not done: a payment through the button with the real extension; not deployed.**

First review (Fable 5.2, high, fresh, read-only): **CHANGES REQUIRED**, no wrong amount, address, memo or network found. Fixed: two tabs on one order (the record is read from storage before a hand-over and before an answer, every click has its own id, the other tab hears of it at once, an order removed in one tab is not paid from the other); a retry after a reload keeps a warning about the earlier request; the deadline stands in the note, the button needs 10 blocks, and a request still open in the wallet is to be declined after that; `finally`; one adapter per page; sentences; the README names the missing licence. The button is behind `/pay?noir` (`NOIR_FOR_ALL`) until the owner has paid a real order with it, so that it can go up for that test. Tests: 5 for the record, 6 browser tests with a wallet made in the test.
**Owner's test, still to do (finding 1), each to be recorded:** (1) pay in time; (2) decline at connect; (3) decline at send; (4) close the send window without an answer; (5) approve and close the window while it proves; (6) reload while the send window is open, then press again.

Re-review: **PASS** for the hidden deploy only, three small notes, done (no hand-over when a storage that held the order refuses to note it; `sent` is shown when the order was removed in another tab; one sentence). Ran: browser suite 122/122 with the production build before these three, then `noir.test.ts` 19/19, root 552/552, the Noir and main-path browser tests 7/7 on the phone size. Deployed at about 15:05 Vietnam time; without `?noir` the public `/pay` shows neither steps nor button. **Before `NOIR_FOR_ALL` is turned on**, record with the real extension: the six cases above, (7) decline at send and press again without a reload, the time from the click to the mined block, and what the wallet answers in cases 3 to 5; if a closed window answers 4001 and the payment is sent all the same, `declined` after the hand-over must become `unknown`.

### Owner's test of the button, first round (24 Dec 2026, 15:55 to 16:09 Vietnam time): not paid

Order `d8b6ceda…4853` on the public site, Noir 2.3.0, clicks by the owner's Codex session. Address, amount and memo in the wallet equal the page's.
- **Decline at connect:** the wallet's error is `User rejected the request`, without a code; the page said "could not do this". **Decline at send, then again without a reload:** `User rejected the transaction`, no code; the page said "handed to Noir Wallet"; the next click worked. Read in Noir's public source (tags v2.3.0 and v2.3.1, `background/dapp-handler.ts`): both sentences are thrown only when the question was not approved, before a transaction is made. They now count as declined, by exact text; 2 tests. Not reviewed yet.
- **No Approve button, only Retry** with a fee of 0.00018: that number is the wallet's fallback, its fee estimate failed. Cause, read in the source: in 2.3.0 the background accepts `ESTIMATE_APPROVAL_FEE` only from the page `/approval`, and in side panel mode the question comes from the panel ("Unauthorized approval fee request"); v2.3.1, tagged today, also accepts the side panel. The Chrome store still named 2.3.0 at 16:11. Way out to try: side panel mode off. Nothing to change on our side but the setup steps.
- Under 10 blocks the page offered no payment any more, as built. Nothing was paid.

### Zama's testnet stopped decrypting new values (24 Dec 2026, from 09:42 UTC, not over at 10:09 UTC)

Second round of the owner's Noir test: Sidebar off, no payment. Both orders (`b4552bb1…`, `69ddba49…`) and the website's soak run `bef4dddb…` ended in `reserve_failed`.
- **Seen:** each reservation was mined and final (`0xa78e9968…`, `0x522a08dd…`, `0xa451f38e…`), then every decryption of the lock timed out after 60 s. Last good one: 09:23 UTC. From the owner's Mac, with another key and network: the desk's current free inventory times out too, while the two values of the recorded run are decrypted in 3 to 4 s. So old values can be read and new ones cannot; the machine is not the cause. Zama's status page said "operational". Why it happens on Zama's side is not known.
- **Our gap:** `WatchedFhe` only watched encryption, so the button stayed "live", three runs failed and `cr-alert` said nothing. First fix the same evening: pause new runs, open again at one success. The review below changed it.
- Failed reservations do not count towards a visitor's three orders a day. Locks of the failed orders end by themselves after half an hour; no one had paid.
- Soak 2: the failed website run above belongs in its report as an outage outside the desk. The watcher fault (due 09:52 UTC) waits for a run with a payment, so it comes when runs work again.
- **12:15 to 12:18 UTC:** the lock of 12:03 (`0xc071b325…`) was decrypted after 12 minutes, and the current inventory from the Mac at 12:17. A new run through the public site at once after that (`e164554d…`, lock mined 12:18:07) still waited for its decryption: new values come through, but far too late for a run. The desk is not called well again until a new run gets past its lock.

### Soak 2, check at 13:13 UTC on 24 Dec 2026 (6.5 h): cannot pass, because of Zama's outage

`sudo cr-tool soak report --no-verify`: 5 of 10 started runs released, the other 5 are `reserve_failed` at the decryption of the lock (10:03 to 12:43 UTC). The rule is that all are released, so this soak cannot pass any more; its other rows hold.
- **cr-api killed 07:23:07:** back in 5 s, told by `cr-alert` at 07:24:22, its run was released.
- **cr-watcher:** not killed. The tool waited 50 minutes for a paid run and gave up at 10:42; there was none.
- **Zcash blocked for 7 minutes:** not made by 13:13. Armed since 12:32, waiting for a run that is being paid.
- No unplanned restart, no payment for a person, no alarm; memory level (watcher 114, payer 172, api 207 MB).
- `sync_error`: watcher 2, payer 4 lines, in two short stalls: 10:50:48 to 10:51:39 (payer only) and 12:19:13 to 12:19:39 (both; "tls handshake eof", "deadline has elapsed"; an SSH connection from the Mac timed out in the same minute). Their exact length is not recorded. In neither was the button paused, and no error came after.
- Still failing at 13:12: the lock of 12:43 (`0x1f667f6a…`) was unread after 29 minutes.
- **Decision:** the reason to keep the fix for the outage off the machine until tomorrow is gone. It goes to review and simulation now, then onto the machine; the 24-hour soak starts anew once Zama's testnet decrypts in time.

### Pause while Zama does not decrypt new values: two review rounds (Fable, fresh, read-only), 24 Dec 2026

- **Round 1, CHANGES REQUIRED:** (1) high: a value read late opened the desk fully, so with a lag of 12 minutes up to seven runs could fail after each late read; (2) medium: a decryption we stopped waiting for went on asking Zama for up to an hour, because the SDK got no signal; (3) low: a value that is never read kept the desk closed for ever. Noir's refusals: PASS, both sentences are thrown only before a transaction is made (v2.3.0 and v2.3.1).
- **Now:** only the value first asked for last counts. Unread for 45 s: new runs pause with "Zama's testnet is not decrypting new values right now", and it is tried every half minute. Read later than 45 s, or given up after 30 minutes: *trial*, one reservation at a time, until a new lock is read in time. Each call to Zama is aborted after 61 s.
- **Round 2, PASS**, with the reviewer's own runs against the real class and the installed SDK. Unit 560/560, types clean.
- **Known limits:** after a restart the desk is open until the first new lock has failed for 45 to 60 s. In a long outage it opens for one run about every half hour, so `cr-alert` says "OVER" and then "PROBLEM" again: read that "OVER" as "trying again".
- **Soak 2** ended early and not passed: 5 of 11 started runs released, all five receipts verify; `evidence/g2-soak-2-2026-12-24.md`. The Zcash fault gave up at 13:22 UTC like the watcher fault: no run was being paid.
- **On the machine since 13:38 UTC:** release `20261224T133637Z-f1a55af4`, after `test:sim` 10/10 (520 s) and all type checks. Soak 2 stopped first, its burst and reboot timers removed. Three services ready, `cr-check` without a FAIL. **Seen on the live desk:** at 13:40:07 the two left-over locks failed, and the public status went from live to "paused: Zama's testnet is not decrypting new values right now" for both kinds.
- **Next:** a loop on the Mac makes one run through the public site whenever the desk is open, 10 minutes apart, 40 at most, until one is released. Then: Noir order A and B, and soak 3 (24 h, four faults) from the start.
- **22:20 Vietnam time:** still not decrypting in time; the trial runs `dc659c95…` (21:12) and `deb96837…` (21:55) ended in `reserve_failed`, and the desk paused again after each. The loop on the Mac was stopped for the night on the owner's word; one check follows on 25 Dec in the morning.

### 25 Dec 2026: Zama's testnet reads new values in time again; soak 3 started

- 08:37 Vietnam time (01:37 UTC), run `50a49dd7…` from the Mac through the public site: lock made and read in 25.7 s, SETTLED in 170.2 s, quote, lock and arrival ok. When it recovered in the night is not known: nobody tried between 15:24 and 01:37 UTC. No service restarted in 12 hours.
- **Soak 3** runs from 2026-12-25T01:40:24Z to 2026-12-26T01:40:24Z on release `20261224T133637Z-f1a55af4`: api 04:45, watcher 07:20, Zcash 10:00, reboot 21:50, burst 26 Dec 01:11:04 UTC. The faults begin three hours after the start, so that the owner's Noir test comes before them.

### First real payment through "Pay with Noir Wallet" (25 Dec 2026)

Noir 2.3.0 with Sidebar off, Zcash testnet, clicks by the owner's Codex session, on `https://cipherramp.vercel.app/pay?noir`.
- **Order A, run `b1cc817b5252b346398759645394eca7`: released.** The wallet's own window showed **Confirm** (not Retry), with the page's address, amount 0.0002 and memo. Confirm pressed 08:51:34 Vietnam time; the desk saw `c6cfd9f6d444428bac0cb149aed81701d8a03989ce8562d1a9ed88ced8387fd8` in the mempool at 08:51:51 (17 s, including the proof), in block 4781621 at 08:52:36, released it on BNB Chain with `0xfa82f6e4…` and was done at 08:53:04: **90 s after the click**, 153 s after the order began. The txid is the same in the wallet, on the page and at the desk. Case 1 done; that turning Sidebar off gives the button is now seen, not only read.
- **Order B, run `66e507b7…`: not paid.** Five seconds after the lock the page said "Do not pay now. Your browser cannot see the current Zcash height", and the test stopped, as told. The endpoint is fine (25 of 25 answers, 0.13 to 0.66 s). **Our fault:** between the lock and the first answer to the first question for the height, the page already showed the sentence meant for a failure. Now it says "Looking up how much time is left to pay…" in that moment, and "Do not pay now" only when an answer did not come or grew old. 2 new tests.
- Cases 4 (window closed), 5 (approve and close while proving) and 6 (reload while open) are still to do, in a new order.
- The website with this was put up on 25 Dec at 09:02 Vietnam time; package N stays hidden (`?noir`).

### Before submitting: MetaMask's site scanner (noted 25 Dec 2026)

`https://dapp-scanning.api.cx.metamask.io/v2/scan?url=cipherramp.vercel.app` answers `recommendedAction: BLOCK` (seen 09:21 Vietnam time). The site never connects to MetaMask; whether a visitor with MetaMask sees a warning was not tested. The owner's other project had the same label, removed on the day of a public report. **To do when the repository is public:** ask the scanner again; if it still says BLOCK, ask the owner before filing a report at MetaMask/eth-phishing-detect.

### Noir Wallet: the other cases, and the button for everybody (25 Dec 2026)

**Order B, run `5b287b07defd4baa8defd3eedec9f4a6`: released.** Noir 2.3.0, Sidebar off, same page and hands as order A.

| Case | What the page said, and what the wallet had |
|---|---|
| 2, 3: declined at connect, at send (24 Dec) | no code, only a sentence; since then "You declined in Noir Wallet. Nothing was sent." |
| 4: send window closed without an answer | "You declined in Noir Wallet. Nothing was sent." The button was there again. |
| 6: page reloaded while the send window was open | "Your payment was handed to Noir Wallet. This page does not know what became of it." The window stayed open; Reject there, no new transaction in Activity; after "The wallet sent nothing: offer the button again" it could be paid. |
| 7: button again after a refusal | the wallet asked anew |
| 5: Confirm at 09:55:01, window closed at once ("Transaction Submitting") | "Your payment was handed to Noir Wallet." The payment went out all the same, once: `345f972a0638316f45fe3917bdb1610f9039d069ce696bca65fdb184515091c3`, in the mempool at 09:55:16 (15 s), block 4781760, done at 09:57:35, fee 0.000024. |

- All seven cases of package N are recorded and no payment was made twice. The switch `NOIR_FOR_ALL` and `?noir` are gone: the button shows wherever the extension is, the setup steps on every `/pay`.
- **Seen on the way:** `/pay` said "full" for 19 minutes after two orders. That is the plan (2 orders at once, then one per hour, from the contract's 20 releases per hour), but it means that a third visitor within the hour is turned away. For the G2 review: may own orders get a larger part?
- The wallet locks itself while it waits; the visitor then has to type the password in its window.
- **Case 4, how "nothing sent" is known:** not looked up in the wallet at that moment; Activity was read after case 6 and had no payment newer than order A, and order B got one transaction only. **Case 5, the end:** while Noir sent, the page said "Your payment was handed to Noir Wallet." (09:55:02); then the desk saw the payment and the page went on with that. The wallet's own answer after its window was closed was not read off the page, so it is not known.
- **Review of showing the button (Fable, fresh, read-only): CHANGES REQUIRED, one line.** The sentence for screen readers still said "Do not pay now." while the first height was on its way; and the note about a handed-over payment said "decline it" in that moment. Both fixed, with a browser test that watches every text on the page. No way to a second payment, a request shown too early or a page stuck was found. The whole browser suite passed before these last lines (122/122).
- Put up for everybody on 25 Dec at 10:14 Vietnam time; `/`, `/pay`, `/recorded` load without a console error, the setup steps show on `/pay`.

### Proposal for the G2 review: more room on `/pay` (25 Dec 2026, computed only, nothing changed)

With the contract's 20 releases per hour as it is: own-wallet bucket 4 at once, then one per 30 minutes (today 2, then one per 60); the one-button bucket becomes 8, then one per 14 minutes (today 10, then one per 12). Most in 80 minutes: 19 of 20, as today. Four visitors can pay by themselves at once instead of two. To do after soak 3, with the table in DESIGN-G2 7.2, its tests and the burst count of the soak.

`pnpm e2e:joined` on 25 Dec 2026, 10:28 to 10:35 Vietnam time, with today's code: 5/5 (simulated chains; the real website, server and browser).

### After an outside evaluation: the quick package (25 Dec 2026)

A session that had not seen our plan evaluated the project and other entries (Fable 5.2, read-only). Its facts were checked here before anything was changed.

| Its point | Checked here |
|---|---|
| Two abandoned orders close `/pay` for up to an hour | true, by the code; fixed below |
| Other entries moved real money on chain 56 | true for the nine transactions of five entries asked for: receipts on chain 56, status 1 |
| MetaMask's scanner says BLOCK | true, but it says so of every unlisted `*.vercel.app`, `*.netlify.app` and `*.pages.dev` name asked for, also of one that does not exist. MetaMask took the label off the owner's other project about seven hours after a public request (eth-phishing-detect 326241) |
| Sentences that say too much | true for four; rewritten in `README.md` and on the front page |
| Zama on chain 56 | its core contracts are there; its docs list no confidential token for that chain; the mainnet relayer answers "Missing or invalid Zama API Key" |

- **Changed:** own-wallet orders 4 at once, then one per 30 min (2 and 60 before); an order that nobody paid gives token and place back about 16 min after it began, once (`given_back`); one-button runs 7, then one per 14 min (10 and 12 before). DESIGN-G2 7.2 and 7.4. **Not on the machine:** soak 3 runs there until 01:40 UTC on 26 Dec.
- **Receipts of the two Noir orders** written from the desk's database, read-only (`source` in the files says so): `verify` exit 0 on both.
- `README.md` begins with the five questions of the track and where to check each answer.
- **MetaMask label:** request sent on 25 Dec with the owner's yes: https://github.com/MetaMask/eth-phishing-detect/issues/326952. Ask the scanner again on 26 Dec.
- **Review of the quick package (Fable, fresh, read-only): CHANGES REQUIRED.** (1) The count for own-wallet orders was no bound: the bucket refills behind tokens that are out, and visitors who never pay could keep all places taken until 8 to 10 paid orders fell in 80 minutes instead of 7; a returned token now leaves room for those still out. (2) Tests did not protect "never for an order that can still be released"; five more do. (3) A failed reservation gave its token back though it can still be mined; no longer. (4) The announced next slot ignored tokens that come back; it now names the earlier time. (5) Numbers in DESIGN-G2 7.2 and 7.4. **Mutations:** each of eight broken rules makes a test fail (two did not at first; their tests were sharpened).
- **Second look: PASS.** Its own simulation: at most 6 own-wallet orders in 80 minutes (the plan counts 7), ten mutations of its own all caught. Three notes taken up: a test that four paid orders do not announce an early slot, one sentence in 7.2, one number in 7.4.
- Website with the new sentences put up on 25 Dec at 11:43 Vietnam time; three pages load without a console error. The machine gets the new admission rule after soak 3.

### Could one order run with real money before the deadline? (25 Dec 2026, reading only)

- **Zama on BNB Chain mainnet is planned for Q1 2027** (its post of 15 December 2026; read here). Its docs list core contracts on chain 56; they answer (ACL v0.5.0, not paused, KMS threshold 7). Whether decryption is served there was not tested: the hosted relayer needs an API key, given after a form and a review, with fees "on a discretionary basis". No confidential token is listed for chain 56.
- **Not planned** for this contest. An order on mainnet without Zama would be an ordinary USDT transfer, which others already do and which drops the one thing this project is about.

### "Pay with it": what the balance is for (25 Dec 2026)

The outside evaluation expects a judge to ask what an encrypted dollar balance is good for. Planned by Fable (read-only), built by Opus.

- **Decision:** the optional last step of a one-button run becomes one confidential payment with a table of who sees what, and the recorded run gets one too. An allowance in Stipend (same token) was compared and not built into the page: the second of its three transactions needs 1.97 million gas units on the address at once, the gift has 1.95 million left by then, and there are two more encryptions and waits. DESIGN-G2 3.6 has the receipts.
- **Changed on the way:** an encryption that Zama never answers is given up after 120 s (before: never) and nothing that comes later is sent; a mined and reverted payment no longer offers a button that cannot work; a public server that lags could make the page say "the two balances do not add up", and is now asked again; the transaction is signed at 1.2 times the asked gas price where the gift covers it.
- **`/pay`:** a block that says what an app needs to use the balance; `README.md` has the calls.
- Receipts of the website name the block and the ciphertext of this payment. `scripts/record-run.ts` makes the payment and "Verify it yourself" gets a check for it. The new recorded run was made later the same day, see below.

- **Review (Fable, fresh, read-only): CHANGES REQUIRED.** No way to a second payment found. Fixed: a second tab with a copy of the run said "Nothing was signed … Try again" although the address had paid (now its own state, also when both tabs sign at the same moment); after a reload the arrival and the downloaded receipt called the order's paid amount a "balance"; "Paid and final" was said before an amount was read; `record-run.ts` gave up after 20 s of a slow server and could waste the live run; the tests would have broken with the first recorded file that has a payment; ten of the reviewer's 25 mutations were not caught, and the rules behind them now have tests. One point not taken: that the Stipend sum is 1.87 million, because the second transaction must hold limit and passed-on gas at once.
- `e2e:joined` 5/5 and the mock browser tests 116/116 before these fixes, on 25 Dec 2026, 13:45 to 13:57 Vietnam time. After them, 14:15 to 14:24: mock 118/118, the one-button simulation 1/1, unit 570/570.
- **Second look: CHANGES REQUIRED, one point.** The fix for the arrival made `/pay` speak for a moment of a balance read "with your key", which that page does not have. Fixed with a test that watches every state of an own order. Its notes taken too: the count of the address is read at the final block, a payment that never happened is not linked, and a copy of a run opened after another tab has paid finds what the order paid instead of refusing.
- **Third look: PASS.** 13 of 13 mutations of the new fixes caught; the three Stipend receipts read again by the reviewer. Its note: two of the three public servers no longer return receipts that are days old, so the recorded run's checks lean on bnbchain.org.
- After the third look: simulation 2/2 (one button, `/pay` with reload), mock browser tests 118/118. Website put up on 25 Dec, 14:44 Vietnam time.
- **Live, through the public site in a real browser (one run, 25 Dec, 07:45 to 07:48 UTC):** 0.248387 arrived after 160 s; the payment was signed 17 s after the click, the page reloaded at once, and "Paid" stood there 34 s after the click with 0.198387 left and 0.05 received; the same transaction before and after the reload. A stranger was refused after 0.9 s, by the real access list. No console error. [`0x5cd973f0…`](https://testnet.bscscan.com/tx/0x5cd973f031c5bea9d637354cd20ff0f6fe17157c228606137b5257bd1ec0f199): 581,914 gas at 0.12 gwei, 0.0000698 tBNB of the 0.0002. Receipt: `evidence/g2-2026-12-25T07-47-41Z-hosted-web-receipt.json`, `verify` exit 0. The run fell into soak 3; its report has to count it.
- The run showed two words without a space in the fine print; fixed, with a check in the browser test.

### Ahead of the plan: recorded run, repository, video draft (25 Dec 2026, 09:07 to 09:32 UTC; the owner: do not wait for the milestone dates)

- **New recorded run with a payment at its end:** `scripts/record-run.ts --yes`, 09:08 to 09:10 UTC, exit 0, eight checks ok. Released 114 s after the start; the new address paid 0.05 in [`0x79e42502…`](https://testnet.bscscan.com/tx/0x79e4250229507b9da57e926a161fecc598373c503adf372d014b0ae8d6403096). New `PUBLISHED_CHECKER` `0x97dB…B413` in `protocol/constants.ts` and `README.md`. The machine refuses the old address until its next release; the website's forwarder refuses the new one already.
- **Tests:** unit 570/570, web unit 278/278, types, `measure --check`. `e2e/built.spec.ts`: 16 of 20 at first; four counted seven checks or one stranger's button where the payment adds one of each; after the change of the test 4/4 (the 16 not run again). Website put up; live: `/recorded` has 12 blocks and 8 of 8 checks ok, no console error.
- **CI rehearsed on a clean copy on this Mac:** the steps of `js`, `contracts` (81/81, format, ABI) and `fork` (4/4 at the second attempt, public server). One timing test of the website failed there once under load (it stood 0 to 1 s before a limit); it has a minute of room now. The step `evidence`: `verify` exit 0 on all 20 live receipts. Not rehearsed: `zwallet`, `slow`, and nothing on GitHub.
- **Before publishing:** the values of 548 local files were compared with the files git would take; no key, seed or token among them. `docs/PLAN.md`, `docs/research/` and `docs/drafts/` are kept out by `.gitignore`. The source rebuilds the runtime code of the live contract byte for byte outside its immutables, so it can be verified; Sourcify has no entry yet. Publishing waits for the owner's yes.
- **Two more live orders by the visitor's way, both inside soak 3** (its report has to count them, with the one of 07:45): the recorded run, and one for the video (`evidence/g2-2026-12-25T09-25-47Z-hosted-web-receipt.json`, `verify` exit 0; arrival 136 s after the click, payment and stranger ok).
- **Video, first draft, 2:00,** in `../cipherramp-media` (not in this repository). The film of the run was taken at half the resolution by mistake; the camera is fixed (1920 pixels, tried on `/recorded`), and the run is to be filmed again. Scene 5 shows the page and the receipts of the two Noir orders, not the wallet's own window.

### Review of milestone G2 as a whole (25 Dec 2026; Fable, read-only)

- **First verdict (10:10 UTC): CHANGES REQUIRED, narrow.** No way found to a second payment, a wrong release, a leaked secret or a bypass of the published address. The soak was not part of it.
- **Required, fixed:** the README described the admission rule of the next release as today's; `DESIGN-G2.md` sent the reader to a file that is not in the repository; the result could be called wrong when a public server answered with the order from before the release (the SDK reads a handle of zero as 0 dollars, and the mock did not); after "declined" in one tab, "Nothing was sent" could stand under a payment handed over in another.
- **Also fixed:** the published address of the earlier recording is refused as well; the first start of the next release gives no tokens back for orders that had ended before it; "Pay with it" sends nothing when a reload would not know of it, and does not send a final payment again; a bare refusal code of a wallet after the hand-over counts as "unknown"; a stale tab cannot undo "sent"; a stored quote is compared again after a reload; the receipt names the state of the onward payment; the test of the forwarder's escape had tested nothing.
- **Left as it is:** the count of blocks at the hand-over comes from the last render (ten blocks of room are asked for); after a reload, three servers that all forgot a final payment would make the page say "another tab".
- **Tests:** unit 573/573, website unit 292/292, mock browser tests 120/120, built browser tests 20/20, `test:sim` 10/10. Eleven mutations that undo the fixes: all caught.
- **Second verdict (25 Dec, the fixes; 30 mutations of its own, 24 caught, none of the other six touches money): PASS.** Kept for later: the seeding of `given_back` happens once, so orders that end during a rollback to the old release may give a token back after the second update (at most four, within 24 hours); `hand()` decides on the tab's own copy when an earlier write was refused.
- **Published** at the owner's yes: https://github.com/kiencx/cipherramp (25 Dec, 11:54 UTC, commit `d044a13`), then the website with the fixes and the link to the source. Live afterwards: `/`, `/pay`, `/status`, `/recorded` without a console error, 8 of 8 checks ok.
- **Contract verified on Sourcify** (11:56 UTC): creation and runtime `match`, [`0x9e19…8eC3`](https://repo.sourcify.dev/97/0x9e1919198FF3810bf88a8aBaee05C949BBaA8eC3).
- **First CI run:** `contracts`, `fork` and `evidence` passed; `js` failed in one test of 573, which waited 10 s for five restarts of 2 s each. The limit of the test was the fault; it is 25 s now.
- **The `slow` job, first time on GitHub (run 51782019442):** `test:sim` 10/10; browser tests 137 of 140. A real fault: on a phone with wider system fonts than a Mac's, the pinned line "Confirmations 0 of 3 | What now | Limits" made the page 33 px too wide. The words may wrap now. Every width check also runs with the text spacing of WCAG 1.4.12, where the old line is 65 px too wide on a Mac as well. Browser tests 140/140 here, and on GitHub after the fix (run 51786678166: all six jobs passed, `slow` with `test:sim` 10/10 and browser tests 140/140).
- **To do when the next release goes onto the machine:** README, "From outside wallets it takes two orders at once…": the new rule becomes today's.

### Soak 3, after 10 hours (25 Dec 2026, 11:38 UTC)

- No row has failed. 15 of 15 runs of the soak itself released with every check green (21 orders released on the machine in that time, with those of visitors and ours); 0 paid twice, 0 released twice, 0 for a person, 0 alarms. Median 139 s to the release, longest 564 s.
- **Faults made as planned:** `cr-api` killed 05:01, `cr-watcher` killed 07:42, the Zcash server blocked for 7 minutes from 10:22. Each during a run, each told by `cr-alert`, both services back after 5 s, no other restart. Still to come: reboot 21:50, burst 26 Dec 01:11.
- One run was given up: locked at 11:18:44, and its browser did not go on within two minutes (`ABANDONED`). It was not one of the soak's own and not one of ours; whether the visitor left or the browser could not read the lock is not known. Nothing was paid, the lock goes back at its deadline.
- `sync_error` appears while the Zcash server was blocked, and twice at 10:15 by itself (a timeout and a reset connection of the public server; over within a minute, no alert). No failed reservation, no pause because of Zama. The button was paused for 7 of 588 minutes. Memory flat, disk 12% full.

### Review of milestone G3, the evidence (25 Dec 2026, 14:53 to 15:18 UTC; Fable, fresh, read-only)

- **Verdict: CHANGES REQUIRED, narrow.** All numbers it counted again agree with the files; the commands of the README work from a fresh public clone; CI green. 52 of its 73 altered files were refused; no way to make a receipt name another payment, order, amount or recipient.
- **Required, fixed:** `verify` accepted a receipt with a false `onward` payment and did not say that it had not looked. It checks that payment now (mined, by the new address, after the release, to the address and with the encrypted amount named; one that failed passes only as failed; one that was only sent is listed as unchecked), adds up its amounts, compares `nullifierComputedHere`, and names every field no check reads. `docs/MEASUREMENTS.md` did not say how many orders have no file here, nor that runs failed: it does now, with the two soak reports.
- **Optional, done:** the trust list, here and on the site: who else sees the visitor's IP address, that no order starts when Zama's network does not decrypt, three hot keys and a wallet on one machine, the release follows the *third* Zcash block; `payTo` has to be compared by whoever uses the API; which wallet paid is our word.
- **Left as it is:** that the release waited for the three confirmations is not checked by `verify` (it says "confirmed by now"); the reviewer found it true for all 16 orders from the public block times. `.rec-stamp { overflow-x: clip }` had no effect the reviewer could see; it does no harm.
- **Counted again here** from the desk's public events up to block 150,557,832: 88 reserved, 68 released, 20 expired, 0 `DripFailed`; 12 of the expired were reserved on 24 Dec from 09:42 UTC on, in Zama's outage.
- **Second look (15:29 to 15:42 UTC): CHANGES REQUIRED, one item.** After a reload the page writes `onward.state: "no"` with a transaction it has not asked for again; `verify` took that for "it happened" and refused an honest receipt when the transaction was not mined. Fixed: only the page's own eleven words are known, and those that do not say it was mined are listed as unchecked. Any other word fails. An assertion the case does not know is named.
- **Tests:** unit 600/600, website 292/292, browser 140/140, types clean, `verify` exit 0 on all 20 live files. Fifteen mutations of the new code: all caught, one only after a test was added for it.
- **Third look: PASS** (25 Dec). G3 is closed; the README and the website's trust list go out together.

### Soak 3, the result (26 Dec 2026)

- **24.0 hours, no row failed** (`evidence/g2-soak-3-2026-12-25.md`: the tool's report, and below it what was judged by hand). 36 of the soak's 37 runs released with every check of the visitor green; the 37th lost its browser program in the planned reboot and was released too. With the burst, the Noir tests and the visitors: 56 released, 1 expired, 1 abandoned. 0 paid twice, 0 released twice, 0 for a person, 0 alarms; `verify` exit 0 on 36 of 36 receipts.
- **Reboot:** planned 21:50, made 22:22:57 UTC, when a payment had just begun; services ready after 16 s, that order paid once and released 103 s after the reboot.
- **Burst:** 14 at once: 3 admitted, 3 queued, 8 told "full", as DESIGN-G2 9.3 says; then one more per 12 minutes. This is the old admission rule; the new one is not on the machine yet.
- **The three live orders of 25 Dec** (07:45, 09:08, 09:23 UTC: runs `1cf2aacd…`, `b3e8fb21…`, `ac67b319…`) are inside the soak and all `SETTLED`. One more released run, `b264c1b9…` at 03:21 UTC, is in no note of ours.
- **Memory of `cr-payer`: DESIGN-G2 9.3 is not met as written.** 108 MB after the first hour, 181 MB in the last minute. The report's row passes on the median of the last hour (35 minutes low, 24 high). It has two levels, 109 and 172 MB, and no growth within a level. The cause was not looked into.
- **Of DESIGN-G2 9.3 and DEPLOY 7 not done:** messages on a phone and an outside monitor (neither is set up), the planted secrets (T-O2), a run through the public website during the reboot (the three were 13 to 15 hours earlier, and none came after it), `verify` on the released runs that left no receipt (the one of the reboot, 13 of the burst, `b264c1b9…`).
- **Found in the burst:** three orders that start together keep `cr-api` from answering anybody for 19 s, while it encrypts. All of them were released, no alert. **To do:** encrypt outside the thread that answers.
- **Public events counted again** up to block 150,643,903 (02:05 UTC): 117 reserved, 97 released, 20 expired, 0 `DripFailed`; the 29 orders since the last count were all released. `docs/MEASUREMENTS.md` made again; `scripts/measure.ts` reads a soak report that ended by itself. Unit tests 600/600, types clean.
- `cr-burst.service` and `cr-burst.timer` deleted from the machine; the three services run.
- **Review (Fable, fresh, read-only, only these changes): CHANGES REQUIRED, wording only.** All counts agree with the journal and the chain. Required: the sentence on the memory was wrong ("both hours on the low one"), and the run missing during the reboot was not named. Both corrected above, with its optional points: the 19 s, the runs without a receipt, `measure.ts` reads only the text above the report's table and names a report whose rows failed.
- **Second look: PASS** (26 Dec). Its two small points, the hours before the reboot and that no such run came after it, are in.

### Second security review, fixed (26 Dec 2026)

An independent review of the code found no way for an outsider to take money, to be paid the wrong amount or to be paid twice. It found two ways to keep the desk busy at no cost, and several places where one wrong answer of a server, or a process that has been taken over, was believed too easily. All are fixed in the code. **Nothing of this is deployed yet, no transaction was sent.**

**What changed, services**
- **A payment that never gets into a block holds nothing for ever.** 100 blocks after the last allowed height, with a complete scan, the order expires. The watcher first asks the public Zcash server about that transaction: no answer means wait, a block in time means an alarm and no expiry.
- **A run that can never become an order is refused with 400 before it takes a token of the shared bucket.** Every quote that is refused later counts for the visitor.
- **What the newest block of BNB Chain says is written down only when a final block says so too:** settled, expired, payment used, and a nonce above our own records.
- **The watcher asks its own wallet for the payment before it signs a release,** computes the hash of the quote itself, and signs a replacement only of a transaction that its own key had signed.
- The first gas price has the limit that replacements had. A badly encoded error text of the Zcash server no longer ends the process. "This hour is used up", read in the first minute of an hour, is asked again. A release that was given up and mined after all is shown with its transaction. `verify` names more fields that it does not read.
- **A stranger with the link of an own-wallet order sees the reservation until the release is on chain,** in no field anything about the payment. What is left of it is in DESIGN-G2 10.1.
- **`cr-api` encrypts on a thread of its own** (`services/src/bsc/encrypt-thread.ts`). It gets the address of the reserver and no key; one encryption at a time; a thread that dies or hangs is replaced.

**What changed, website:** `/pay` keeps the payment request until the payment is in a block. Once one was seen the request is folded, below a warning (DESIGN-G2 4.1 says why).

**The longest time in which the process answers nobody,** `scripts/measure-encrypt.ts`: Zama's real library, the desk's public address, no key, nothing sent. Three encryptions at once, after a first one:

| Where | On the thread that answers (before) | On its own thread | Three are done after | Peak memory of the process |
|---|---|---|---|---|
| Stand-in machine (container with 2 CPUs of the Mac, arm64, Node 22.23.4, the limits of `cr-api.service`), two runs each, and one more on its own thread while other tests ran | 7.86 s and 7.61 s | 0.01 to 0.02 s | before 12.7 and 11.2 s; now 15.6 to 15.9 s | before 240 and 247 MB; now 269 to 321 MB |
| Mac, 11 cores, Node 22.24.0, one run each | 2.54 s | 0.02 s | before 6.1 s; now 10.7 s | before 418 MB; now 500 MB |

The rented machine was not measured; there the soak saw 19 s. The third of three visitors waits a few seconds longer than before.

**Tests:** unit 645 of 645 (600 before; 36 in `hostile.test.ts`, 9 in `encrypt-thread.test.ts`), simulation 10 of 10, types clean, also of `deploy/`. Each fix was undone once in a copy, 39 changes in all, and each time the tests failed. Three of them first went unnoticed; the tests were made stricter. Four old tests read the public view to learn the state of an own-wallet order; they now read the database or use the secret.
Website: 297 of 298; the one that fails compares a sentence of `sections.tsx`, which is being edited at the same time, with DESIGN-G2 3.4. Browser tests 142 of 142; in the run before that one the development server of Next.js crashed (an error inside Turbopack), and the last 5 tests failed for want of it.

**Not done:** a payment that is never mined was not made on the real Zcash testnet; the new `cr-api` ran as a whole only in the simulation, and its encryption alone under the limits of its systemd unit; no independent review yet.

### Review and release of the fixes (26 Dec 2026)

- **Review (Fable, fresh, read-only, all changes of the two sections above and the new wording): PASS.** No way found to let a paid order expire, to release twice, or to release without a fitting payment; 32 of its 34 undo-mutations made a test fail. Of its five optional points, done: two reads at the newest block are now of a final one (2 new tests, both red before), the amount test also looks for the decimal forms, DESIGN-G2 names the rare case in which `/status` still moves, "had never held BNB before". Left: when BNB testnet asks more than 1 gwei, new orders are still taken while paid ones wait (it asks 0.1).
- **Tests after that:** unit 647/647, types clean, browser tests 142/142 (before the last change of two reads and texts).
- **On the machine since 03:47 UTC:** release `20261226T034633Z-2e4d3e9d`, switched with no run under way, databases copied first. All three services ready; the button came back after about 55 s, when the first encryption had loaded Zama's key. The new admission rule is live with it: four own-wallet orders at once, then one per 30 minutes; one-button runs 7, then one per 14 minutes.
- **Three orders at once, on the live desk (03:48:21 UTC):** 79 questions to `/api/status` through the public site in the 48 s after the start: all answered, median 0.19 s, longest 0.50 s (19 s without an answer in the soak). The third encryption was done after 27 s. Memory of `cr-api` at most 276 MB of its 1200.
  All three SETTLED, after 145, 223 and 235 s (`cr-tool client`: runs 3, good 3).
- **Public repository:** `c43ab0b` pushed after the machine and the website had the fixes; CI green in 3 min 58 s.
- **Filmed run (03:51 UTC, public site, one button, 1920 × 948):** arrival after 137 s, then a payment of 0.05, a refused stranger and a receipt that `pnpm verify` accepts. The browser logged one answer 408 during it. It is not from `cr-api`, which closes a late connection without an answer; which server gave it was not recorded, and the run was not affected.

### Noir Wallet on film (26 and 28 Dec 2026)

- The owner recorded one order from the form to the release: Noir 2.3.0, Zcash testnet, 0.0002 test ZEC to `0xf6D4…445c`, an address made for this. Pay button at 48 s after the lock was asked for, confirmed at 57 s, sent at 67 s, released 144 s after the start by the slip. Receipt: `evidence/g2-2026-12-28T01-59-12Z-…`.
- Two tries before it, on 26 December, to the same address: one paid and released (`evidence/g2-2026-12-26T04-16-52Z-…`), its film not used; one locked at 14:36 UTC and never paid, expired. So the address of the filmed order had held dollars before; the video does not say otherwise.
- `pnpm verify` accepts both receipts and that of the one-button run filmed on 26 December (`evidence/g2-2026-12-26T03-53-55Z-…`). Now 23 recorded orders, 19 paid.
- The desk's public events up to block 151,027,584: 124 reserved, 103 released, 21 expired, none open.
- Video, third draft: 2 min 14 s, both real runs, each with its own labelled clock. On YouTube since 28 December, unlisted: https://youtu.be/kH_IQxIDjNs. Review (Fable, fresh, read-only): the files here passed; in the video the filmed Noir order ran over into the slip of the other run, whose words "never held BNB before" are not true of the Noir order's address. The scenes are now in another order.
- One web test failed once in a full run beside others (`own.test.ts`, somebody else's payment before the lock check). In the mock desk that payment came 0.5 s after the lock, which is 8 ms at the test's speed: a question to the desk that fell between the two saw the lock without the payment. Not reproduced in 5 runs at once; the mock now shows both together. The site's code is unchanged.

### Submitted (28 Dec 2026)

- HackQuest, BNB Privacy Hackathon, track Shielded Labs x NoirWallet: https://www.hackquest.io/projects/CipherRamp. Page completeness 100. Read back after the last edit: description whole, video, X, site and repository links, four pictures, contract on BNB testnet.
- X thread, four posts, the video in the first: https://x.com/Kiencx999/status/2137394753838952450.
- Checked the same day: every link in the entry that a script may open answers 200, both cited BNB transactions succeeded, the site is live and its three services run. BscScan pages were not opened by script.

### Spend elsewhere: prepared (28 Dec 2026, built by Opus 5.6; reviewed and run in the next section)

**When this was written no transaction had been sent and no order made.** Whether the dollars of an order can be spent in an app of another team is not shown yet; this is the tool for showing it.

- **`node scripts/spend-elsewhere.ts --app conclave | veilline`** says what it would do and what that costs. `--check` only reads, `--rehearse` simulates the calls on the real state, `--yes --state <folder>` makes the run: one order through the website, then the other app, from an address that has nothing but that order. It writes `evidence/g4-…-spend-<app>.json`, which is the usual receipt with one more section, so `pnpm verify` reads it too.
- **`pnpm verify:spend <file>`** checks such a file without a key and lists what it cannot check, the encrypted amounts among it.
- **Conclave** ([source](https://github.com/SannyDermawan/Conclave)): the new address funds the council, proposes, votes and closes; a helper wallet of ours creates it, votes and hands in the result. Planned gas of the new address: 1,710,183, so 14.5% of its 0.0002 tBNB is left at 0.1 gwei. When less than 5% would be left, the helper closes the vote and the file says so; no gas is ever added.
- **veilline** ([source](https://github.com/PhiBao/veilline)): `openAccount` and `deposit` are open to anyone, and there is no minimum. 1,274,881 gas, 36.3% left.
- **Rehearsed by `eth_simulateV1`** on the real contracts with inputs that Zama encrypted: every call of both runs went through, except `finalize`, which needs a vote result that Zama signs only for a real one. Its gas, 861,593, is from a real transaction of theirs.
- **Website:** "Where the dollars can be spent" on the front page, from the list in `web/lib/spent.ts`. The list was empty, so nothing showed. **README:** a table of the routes from ZEC to BNB Chain, and the trust limits with the four most important first; none was removed or changed.

**Commands and results:** `pnpm typecheck` clean; `pnpm test` 703 of 703; both `--check` runs: all five checks hold, site live; `pnpm verify` on four old files: the same output as at `394c1e8`. Website: types clean, 303 of 303, browser tests 142 of 142.
The 56 new tests under `scripts/test/` drive the real code against a chain, contracts and a Zama that are **simulated in memory**. Killed at every single operation and started again, no run sent a step twice. Twenty changes that break the code were tried in copies: 18 made a test fail; for the other two, both in the check of a file, the tests were made stricter, and now they fail as well.

**Not checked:** the whole run on the public chain, with a real order; `finalize` with a real signature of Zama; the order part of the script against the live desk (its code is the website's own, as in `scripts/record-run.ts`; against the website's mock desk it refused the quote, as it must, because the desk on chain did not sign it); Conclave's factory has no match on Sourcify (its README says that it is verified on BscScan, which we did not open), so its functions were compared with the published source by their selectors and by the rehearsal.

### Spend elsewhere: reviewed and run (28 Dec 2026)

- **Second review (another fresh Fable, read-only), of the fixes, both files and all public words: PASS WITH FIXES**, done: `verify:spend` refuses fields that the script does not write, and two sentences of this log were corrected. It read all 15 transactions with calls of its own and found them as the files say.
- **Review (Fable, fresh, read-only): PASS WITH FIXES**, nothing that blocks a run. Fixed before the runs: an order resumed after its payment no longer goes through the check that belongs before one, which would have refused a good order, and the script no longer advises a new folder then; keys of an order that was refused stay in the folder; `verify:spend` also compares the words about the app, its team and the steps, and a little BNB that a stranger sends later is "not checked" instead of a failure on a node without old blocks; `pnpm measure` counts the g4 files; CI runs `verify:spend` on them; README names what else Underpass's pool route relies on. 4 new tests, and new cases in the old ones. Not covered by a test: the order through the live site, which the two runs below used.
- **Helper wallet:** `0x5307FCdD4696fC4c33e0677560A1Ad90e3d5a21D`, 0.001 tBNB from the desk's owner: `0x68fabf5336fe6d8c3df7403cd3b75cbdb6a5363a3bbc9989ca4fddb52b99dee1`.
- **veilline, 07:02 to 07:05 UTC, first try:** new address `0xE9F729f91C19128bA73Af9250523D84670411013` got 0.324894 and 0.0002 tBNB, opened an account, allowed the pool for 7 days, deposited 0.15. Decrypted afterwards: 0.15 in the pool, 0.174894 left. It used 1,274,857 gas of its 2,000,000.
- **Conclave, 07:05 to 07:09 UTC, first try:** new address `0x5ed9e82C23561DD8B08Acd9CCF8617a041179b29` got 0.191845 and 0.0002 tBNB, paid 0.15 into a council of two, proposed 0.05 to a third address, voted, closed the vote. It used 1,710,203 gas, so 14.5% was left (14.3% was the forecast before it closed the vote). The helper created the council, voted, handed in the result that Zama signed, and asked to read the treasury. Decrypted afterwards: 0.05 at the third address, 0.1 in the treasury, 0.041845 left.
- `pnpm verify:spend` accepts both files (`evidence/g4-2026-12-28T07-05-16Z-spend-veilline.json`, `evidence/g4-2026-12-28T07-09-26Z-spend-conclave.json`) with all of its checks, from the public node. Now 25 recorded orders, 21 paid. The desk's public events up to block 151,067,645: 126 reserved, 105 released, 21 expired.
- **Tests after all of it:** types clean, unit 707 of 707, website 303 of 303. The browser tests found that the new links on the front page were too low for a thumb (9 of 142 red); they are now 44 px high.
- **HackQuest, the same day:** the paragraph "For BNB Chain" now names both runs with four transactions, and the numbers of orders are 25 and 21. Read back on the public page; nothing else was changed, and the entry is still submitted.

### `/balance`: the recipient's own browser wallet (28 Dec 2026, built by Opus 5.6; not committed or deployed by it)

**No transaction was sent and no real wallet was used.** Whoever pays from `/pay` can now read the encrypted balance and send some of it on with the wallet that holds the address. How it works: `docs/DESIGN-G2.md` 4.3; every sentence: `web/COPY-REVIEW.md` 15.

- **Stand-ins:** the wallet (`web/test/support/wallet.ts`, `web/e2e/wallet.ts`), and in the mock the token and Zama (`web/mock/ledger.ts`).
- **Real, read-only** (`pnpm e2e:fhe`, 2 of 2): with one signature of the published checker key, given through the page's own code, Zama decrypted the 0.277996 that the token moved in the recorded run; the balance of another address was refused; chain 97 estimated a transfer of 0.05, encrypted that way, at 593,487 gas. Two more tests read chain 97 through the page itself: the balance handle of the recorded run's address, up to the signature, which the stand-in declines, and an address that never held the token.
- **Breaking the code on purpose:** 20 changes in `web/lib/holding.ts` and `web/lib/wallet.ts`. In the first round 18 turned a test red. One of the other two changed nothing, because a second check does the same; the other showed a missing test (a wallet that changes its account and tells nobody), which was added. Then 20 of 20, with that first change made to remove both checks. After the reviews 31 more, for the code that they changed and for gaps that they named: 51 of 51.
- **Found by the browser tests:** on a phone the footer's links lay over each other once there were four; they wrap now.
- **First review (Fable 5.2, medium, fresh, read-only): CHANGES REQUIRED.** It found no way to send wrongly, to show a former account's balance or to say "sent" too early. It found three defects where the wallet changes while a read is under way: the reader opened for the former account was kept for the new one, so that a new reading failed and a transfer that had gone through was called "not confirmed"; a late signature of the former account went on to a decryption; and a wallet's failure on the second try was blamed on Zama. All three were reproduced by tests that failed, then fixed.
- **Found by the builder while fixing these:** when the one-day right to read had ended, Zama's SDK could ask the wallet for a new signature in the middle of a transfer, without a click. It cannot now.
- **Second review (another fresh Fable 5.2, medium, read-only): PASS WITH FIXES.** 61 changes of its own to the code, 8 of them without a red test. Fixed: failures of two former accounts could count against a third one; an unforeseen error after the wallet had sent could have ended in "nothing was sent" (no way to it is known); some words. Tests added for the six of the eight that change something.
- **Third review (another fresh Fable 5.2, medium, read-only): PASS WITH FIXES.** 41 changes of its own to the code, 6 without a red test, one of which mattered: nothing tested a change of account while the amounts of a transfer
  are being decrypted. The code was right; tests for each wait after a transfer were added. The real check now runs the page's own session, which it did not before.
- **Fourth review (another fresh Fable 5.2, medium, read-only): PASS WITH FIXES.** 42 changes of its own to the code, 9 without a red test. Fixed: a stall while the right to read is prepared had no end; a sentence that is not true of a wallet that has
  allowed the site before; three words missing in `web/COPY-REVIEW.md`. Tests added for the switch without an event, the slip's link when the receipt cannot be read, and two late or unclear answers.
- **Fifth review (another fresh Fable 5.2, medium, read-only): PASS WITH FIXES.** 88 changes of its own to the code, 11 without a red test, four of them harmless. Fixed: after a declined signature the page did not say again, before the next click, that the
  wallet will ask; the limit for Zama ran on while the visitor read a signature question that came during a decryption. Tests added for the rest.
- **Sixth review (another fresh Fable 5.2, medium, read-only): PASS.** 49 changes of its own to the code, 7 without a red test, four of them harmless. Nothing was changed after it but this line. Left as it is, with its words "low, optional": a wallet that changes its account
  and sends no event is noticed at the next signature or transfer, not at "Read it again"; until then the page shows the former address with that address's balance.
- **Results:** website types clean, unit 419 of 419, browser 182 of 182; root types clean, unit 707 of 707, `pnpm measure --check` clean.
  For an hour one root test (`local.test.ts`) failed, and it failed on `5ce069d` without this change too: macOS had mounted an iPad app that was open on this computer, `lsof` warns about such a mount, and `usersOf` in
  `scripts/local-process.ts` takes any warning as "cannot be asked". After a restart of the computer it passes again. Not fixed; `pnpm local` uses the same function.
- **MetaMask's scanner** answers `recommendedAction: NONE` for the site now (28 December, 08:30 UTC). The request of 25 December said that the site never connects to MetaMask and never asks for a signature. Once this page is published, that is no longer so.

**Not checked:** MetaMask or any other real wallet; a transfer sent from this page on the real chain; a phone.

**Checked again before publishing (28 Dec 2026, another Opus 5.6 session that did not build it):** read all of the new code and every changed file, and found nothing to change. Run again by it: website types clean, unit 419 of 419, browser 182 of 182; root types clean, unit 707 of 707, `pnpm measure --check` clean; `pnpm e2e:fhe` 2 of 2 (one signature, 0.277996 decrypted, the other address refused, 593,475 gas estimated). Then pushed and put on the website. A real wallet has still not been tried.

### `/balance` with a real MetaMask (28 Dec 2026)

Done on the live website by a Codex session that worked the owner's mouse, with the owner's yes for these steps; the owner unlocked the wallets. Chrome 159.0.8154.113, MetaMask 13.61.1, Noir Wallet 2.3.1, two new accounts made for this test. Its report and pictures stay outside this repository, because the pictures show other tabs of the browser.

- **The order:** 0.0002 test ZEC from Noir Wallet to account A, `0x3B8ad78f718e2B675732636BaEc295f2AeCC8f8A`. Shielded payment `2dad75e30fa36c2376ed61698c7a085a3e27d152faeba5ea10a3a45df802da76`, release `0xfc4f0b5064a3a0df4edc4713e8b5f415801419fb793d07f989ca7dcd60dbcba1`. Receipt: `evidence/g2-2026-12-28T13-35-36Z-hosted-web-own-wallet-noir-receipt.json`. The link on the receipt opened `/balance`.
- **Reading:** MetaMask asked nothing before the click. On Sepolia the page offered only the switch. The signature showed `UserDecryptRequestVerification`, the token as the only contract, one day, no fee. Declined: no number. Signed: 0.1242 cUSDCMock and 0.0002 tBNB, 6 to 14 seconds later.
- **Another account:** A's number went at once; B was told that it never held the token, without a signature; back on A the wallet had to sign again.
- **Sending:** MetaMask showed one `confidentialTransfer` to the token on BNB testnet. Declined: "Nothing was sent." Confirmed once: `0x29ce01755829b31b9c3c2e0f6e7098a3ac8cc449ed6561ddc2e67c08f794c532`, final, "Sent 0.05 cUSDCMock", 0.0742 left. B, `0xc146094883Dc9aE3B881Ab93FA6d4d16f3F93F52`, then read 0.05.
- **Reload while MetaMask was asking** about another 0.01: the page sent nothing, said that it had handed a transfer to the wallet, and asked the visitor to look there first. That request was declined.
- **Not as expected, and no fault:** the switch to chain 97 showed no question, because MetaMask knew that network already. Adding the network was therefore not tried.

**Checked on chain afterwards, from here:** both transactions succeeded; the transfer came from A, went to the token with 0 tBNB, names B, and used 581,890 gas at 0.12 gwei (MetaMask made it an EIP-1559 transaction). A has sent exactly one transaction and has 0.0001301732 tBNB; B has sent none. `pnpm verify` accepts the receipt. **Not checked from here:** the amounts, which only A and B can read. **Not tried:** other wallets, a phone, a person from outside.

**HackQuest, the same evening, with the owner's yes:** five orders from Noir Wallet, 26 recorded orders and 22 paid, and one new line about `/balance` with the MetaMask transfer. Read back on the public page; nothing else was changed, and the entry is still submitted.

## 29 December 2026: the first minute of the site and the README

An independent review (Fable 5.2, in another app, read-only) compared 38 entries and advised no new feature: the front page never named Noir Wallet, showed "07:06 UTC" without its day, and hid the check of a real order on another page. It also advised against a time-limited right for others to read a balance, which was our idea: by its simulation on chain 97 that right opens every amount of the token, old ones too, and entries of the Zama track have it already.

**Changed, only `web/`, `README.md` and documents:** Noir Wallet and the check are on the first screen; a table shows what the chains show of the recorded order; a made-up example, marked as such, replaces "Who is it for"; five rows of "Who can see what" and four limits are open, the rest is one click away and opens by itself once a run has begun; `/balance` without a wallet shows our own try as an example; the README explains an order before it compares routes. No limit was removed. Limit 4 now points to `/pay`, because the link that it quoted has another name.

**First look:** three agents without knowledge of the project saw the old and an early new first screen, in different orders. All three named the wallet and what outsiders see from the new one, none from the old one, and all three found the new one easier. They are not judges; this is a rough check.

**Independent review of this change** (Fable 5.2, read-only, not the builder): first CHANGES NEEDED with five findings, among them limits still folded after a run and a column "Everyone sees" over an order whose amounts we publish. All five fixed. Second round: PASS.

**Browser tests found two faults that the review could not see**, as it ran none: at 360 px the new table made the page 10 px too wide, and four links were too small for a finger. 47 of 186 failed. The table lost its units and got smaller letters on a phone; the links stand on a line of their own.

**Ran on the final code:** types clean, web 421, `measure --check`, browser tests 186 of 186. Root tests, 707, ran before the last changes, which touched only `web/` and documents.

**On the live site afterwards:** seven checks of the pages, none bad. One one-button run: dollars arrived 116 s after the click, [release](https://testnet.bscscan.com/tx/0x05df53101c3ca5e782fd1802586155459f81172dcab2674b5f91ce29d622157f), all eleven limits open under it; its receipt was not kept, so it is not in the count of recorded orders. "Check it now": eight of eight in about 12 s, by the new link and by the address. A click made before the page's code ran was lost, in 2 of 6 tries by a program that clicks at once; the button now waits for the code. After that fix: web 421, and the 28 browser tests of the pages concerned.

**HackQuest, the same day, with the owner's yes:** two additions, the made-up example as the first paragraph and a link to the check of a real order as the first line of the evidence. Read back on the public page; nothing else was changed, and the entry is still submitted.

### Noir Wallet with its own choice of Zcash server, and the icon

Done by a Codex session that worked the owner's mouse, with the owner's yes for one payment. Chrome 159.0.8154.113, Noir Wallet 2.3.1, the wallet used since 24 December. **Passed.**

- Server changed from `https://zcash-testnet.chainsafe.dev` to Auto, which "Starts with DeltaRPC" (`zcash-wallet-grpc-testnet.deltarpc.com`). About 7 s after reopening, the wallet showed 0.003656 test ZEC that could be spent. No resync.
- One order of 0.0002 test ZEC to `0xc146094883Dc9aE3B881Ab93FA6d4d16f3F93F52`, confirmed once: shielded payment `56e5169986f3ddab2441523ffd64c9b5f2b7ff83db0501c34d8b00a9a74b3661`, release `0x9f3107eb8c84e8b58f1914f7c741a52f5da704ba2d531b94e9226d907ed15f5c`, 148 s for the whole order by the page. Receipt: `evidence/g2-2026-12-29T03-15-14Z-hosted-web-own-wallet-noir-receipt.json`; `pnpm verify` accepts it (checked from here).
- **What this does not show:** which server answered each request, since Auto does not say; and a new wallet on Auto, since this one had been synced through the other server. So the page keeps the other server as the way out.

**Changed:** the setup steps on `/pay` no longer ask everybody to change the server; recorded orders are 27, 23 of them paid and released, six from Noir Wallet; the desk's events were counted again up to block 151,228,343; the icon in the browser's tab is now the logo of the entry.

**HackQuest, after that order, with the owner's yes:** only the counts: six orders from Noir Wallet, 27 recorded orders and 23 paid. Read back on the public page; the entry is still submitted.

### A private receipt for one order (29 December 2026)

The second item of the same outside review, opened because its two conditions held: the first minute was done before 3 January, and the rough check of the new first screen was clear. Design: `docs/DESIGN-G2.md` 4.4. Only `web/` and documents changed; the contract, the services and the machine did not.

**What it does:** the browser that made an order can make one link. Whoever opens it reads what that order paid, to which address and on which day, without a wallet, a signature or gas. The link carries that order's checker key behind the "#". It does not show who paid, and it cannot be taken back; the page says both.

**Independent review** (Fable 5.2, a fresh agent, read-only, 21 changes of its own to the code in a copy). First round: PASS WITH FIXES. It found no way for the key to reach a server and none for a link to show a false amount. Fixed: the page said that the key stays in the browser, but the browser's history keeps the link; it linked a transaction that no server had confirmed; it said "not the balance" where a new address's balance is that amount; Back left the example standing, and "Skip to content" took the receipt out of the address; a screen reader did not hear the amount; three behaviours had no test. Second round: PASS.
Left as it is: in a rare order of clicks (skip link, Back, Forward) Next.js reloads the page and it reads again; no unit test notices if the release link is shown without a confirmed release, or if the text for screen readers goes.

**Ran on the final code:** types clean, web 449, root 707, `measure --check`. Browser tests: 190 of 192 in the full run. The other two were one test at two screen sizes, "verify it yourself" on the real networks: seven of its eight checks held and one was not answered. The log of the test server has `zcash: Error` at that time, so the public Zcash server is the likely cause; which check it was is not in the log. That test then passed four times out of four, and so did the example of a private receipt, which opened in about 7 s. No request carried its key, and a key made just then was refused. The full run before the review's fixes: 192 of 192.

**On the live site afterwards:** the seven checks of the pages, none bad. One one-button run, done 117 s after the click, [release](https://testnet.bscscan.com/tx/0x00c15e8e665e0becf772f59aa252ad64cd6e448c3ce6d53776b48e85d7317361). Its private receipt link, opened in a second browser of phone size without any storage, showed the same amount as the slip after 6.9 s; no request carried the key, none went to this site's API, and a key made just then was refused. Both browsers were driven by a program of ours. The run's receipt file was not kept, so it is not in the count of recorded orders. **Not tried:** a real phone, and a person from outside opening a link.

**HackQuest, the same day, with the owner's yes:** one new line about the private receipt, after the one about `/balance`. Read back on the public page; nothing else was changed, and the entry is still submitted.

**On phones, the same day:** the owner opened the example on an iPhone 14 Pro Max; a screenshot shows the public side read and the decryption under way, and the owner says the amount then appeared. How long it took was not measured. In Safari on a simulated iPhone 17 Pro (iOS 26.3) the amount was there at the first look, about 12 s after the tap. **Still not tried:** making a link on a phone, and a person from outside opening one.

**T-B5, a full run on a real phone, the same day:** the owner ran one order from the front page on the iPhone 14 Pro Max, in a private tab, and reports the whole flow without a problem. The desk's status lists one run finished at that time, 07:07:43 UTC, 124 s by its own clock, [release](https://testnet.bscscan.com/tx/0xef8aec9d14fb898da6265a273877f8260c385c429a65a3620bb8d1986ae2a244); that this is the run from the phone is inferred from the time. Not noted: Wi-Fi or mobile data, and the time as seen on the phone. **Still not tried:** an Android phone, and a person from outside.

### A new video (30 December 2026)

2 min 24 s, unlisted, uploaded with the owner's yes after a preview: https://youtu.be/eBFomTOEgf0. It replaces the 2:14 video in the README and on HackQuest (both video fields and the link in the text; nothing else was changed, and the entry is still submitted). The old video stays online, so older links keep working.

**What is new in it:** a one-button run filmed on 29 December ([release](https://testnet.bscscan.com/tx/0x5755d6548bcc77d5d4e026d28a34efed39eb219bb44f0eacc784c62eb729279b)), its private receipt opened in a second browser, the balance read with MetaMask, and the check of a recorded order. The Noir Wallet order is the same as in the old video. The orders are our own, waiting time is cut with clocks on screen, and the voice is AI-generated, as the description says.

**Checked:** a speech recogniser heard all 26 sentences in order; pictures from every sentence were looked at; the owner approved the preview. The uploaded file is a smaller encoding of that preview (same sound, picture similarity 0.999), because the upload tool takes at most 10 MB. A signed-out request gets the video, 144 s, up to 1080p. **Not done:** an independent review.

**HackQuest pictures, the same day, at the owner's request:** the four pictures were replaced by four frames of the new video: the dollars arriving, what the public sees, the private receipt, and Noir Wallet asking to confirm. Read back on the public page; the entry is still submitted.

### T-O2, planted secrets in the logs (30 December 2026)

Seven requests to the public site carried made-up secrets: a 32-byte key in a body, in a bearer header (twice) and in a path; twelve seed words and a viewing key as a body; test addresses (IPv4, IPv6) in the forwarding headers. None could start a run: three got 400, three 404, and the status request 200. Then the logs were counted, not printed; the same counter found all six values in a control text.

| Log | Lines | Planted values | Our own keys (148) | Seed-like phrases | IPv4 addresses |
|---|---|---|---|---|---|
| The desk's units, 30 minutes around the test | 274 | 0 | 0 | 0 | 0 |
| `cr-api`, `cr-payer`, `cr-watcher`, all that is kept | 4,592 | 0 | 0 | 0 | 0 |
| The whole machine, 30 minutes | 616 | 0 | 0 | 0 | 79, not from the desk's units |
| Vercel, what our code writes | 1 | 0 | 0 | 0 | 0 |
| Vercel's own request list | 96 | 1: the key in the path | 0 | 0 | 1 |

**Vercel records the path of each request,** whatever our code does. So a secret must never be part of a path. The private receipt link carries its key behind `#`, which a browser does not send. **Limits:** the Vercel plan shows only the last 30 minutes; the errors of the wallet program were not provoked here, their cleaning is covered by unit tests of `safeText` only.

### A full run on an Android phone (30 December 2026)

One one-button order on a Samsung Galaxy A71, reported by the owner with a screenshot: "Done in 98 s", released at +87 s, 0.252995 cUSDCMock decrypted on the phone. The desk's status lists the run as finished at 04:23:12 UTC after 98 s, and its [release](https://testnet.bscscan.com/tx/0xfaaa9705a0049e565f32f85c016d3d78c9659ee16ac89c9ea64131c33677d736) (block 151,428,689, succeeded) names the balance ciphertext that the screenshot shows, `0x67ae…0500`. So this is that run, not only one of the same time. With the iPhone of 29 December, T-B5 is done on both platforms. Our own wallet paid, as in every one-button run, so this is not a payment by an outsider. Not noted: the browser and its version, Wi-Fi or mobile data, and who held the phone.

### The video in the owner's own voice (30 December 2026)

2 min 46 s, unlisted, uploaded with the owner's yes after a preview: https://youtu.be/93hmcXhT-Vk. It replaces the 2:24 video with the AI voice in the README and on HackQuest (both video fields and the link in the text). The pictures and the orders are the same as in that video. The older videos stay online.

**What changed:** the owner reads the text. The recording is played 12% faster, rests are shortened, words read twice are cut, and a few words come from another take by the owner. Sentence 8 now says "nothing is paid" instead of "no ZEC moves". Zama's mainnet plan and the site's address are shown, no longer spoken.

**A mistake on the way:** a 2:53 version (https://youtu.be/wk2ncawMxRQ) was on YouTube and HackQuest for less than an hour the same evening. It still had words read twice in six sentences. The check had missed them, because a speech recogniser leaves repeats out of its text. The final version was checked sound by sound and with a second method that does show them: none left in 25 sentences.

**Checked:** pictures from every sentence, subtitles, loudness, and the masked addresses. The uploaded file is a smaller encoding of the approved preview (picture similarity 0.999). **Known:** the recogniser still mishears some names, such as Noir; the captions show them. **Not done:** an independent review.

### The first order paid by a person from outside (30 December 2026)

Someone the owner knows, asked by the owner, paid one order through the public website from their own computer and a Noir Wallet (2.3.2) made for it that day. They are not a technical person: we guided them with written steps, and they had help with the clicks; the password and the twelve words were left to the person. They agreed that the receipt is published. **Passed.**

- 0.0003 test ZEC to `0xF04226E40E791B98f5A700Fa73051Ea90B4f1012`: [lock](https://testnet.bscscan.com/tx/0xd6cd8e110a6f6a2579c236c3521452d4d2a1fe4be19d700085de2022e60f9bd7), shielded payment `fcd6a43045fac74cf1060e106251bc93141fa67e6728c34d6d71ac925fa8bfb1` (Zcash block 4,804,305), [release](https://testnet.bscscan.com/tx/0xb8e6542c97a9dcab7d8d3600fd2e6a41034f948ae79aa40b15ab7e24419c4b33) 3 min 25 s after the lock. The receipt says 0.1863 cUSDCMock, and 0.0002 tBNB arrived.
- Receipt: `evidence/g2-2026-12-30T16-16-17Z-hosted-web-own-wallet-noir-receipt.json`. `pnpm verify` accepts it (run here): all it can check without a key is right, also that the release carries the nullifier of exactly this payment.
- As reported from their side: the wallet's server stayed on Auto from the start, 0.125 test ZEC from a faucet could be spent after about 4 minutes, and no Resync was needed. So a new wallet on Auto works too; until now only a wallet used before had been tried.
- **What this does not show:** interest in the product, since the person was asked; and use without help. That the wallet was theirs is our word.

**Changed:** recorded orders are 28, 24 of them paid and released, seven from Noir Wallet. The desk's public events were counted again up to block 151,584,676: 135 reserved, 113 released, 22 expired, 0 `DripFailed`, none open.

**The amount field on `/pay`:** it comes filled in with 0.0005, and what was typed after a click was joined to that number (`0.00050.0003`). A click or Tab into the field now selects the number, so typing replaces it; a second click still places the cursor. The new steps in the browser test failed before the change and pass after it. That test runs in Chromium only. A first version passed there but not in WebKit, Safari's engine, which drops the selection when the mouse button is let go; two versions that waited for the next frame were wrong in other cases (a digit lost after Tab, a click of normal length). Now the release of the click that enters the field is kept from doing that. Tried by a script in WebKit, Firefox and Chromium with clicks of 0, 80 and 250 ms, typing at once, and a click after Tab: all right. Not tried on a real iPhone.

**Ran on the final code:** types clean, root 707, web 449, `measure --check`, browser tests 192 of 192.

**HackQuest, 31 December 2026, with the owner's yes:** the counts (28 recorded orders, 24 paid and released, seven from Noir Wallet), this order with its two transactions, and the sentence about payments from outside. Read back on the public page; nothing else was changed, and the entry is still submitted.

### An order paid by a second person from outside (31 December 2026)

Another person, asked by the owner, paid one order through the public website from a Noir Wallet (2.3.2) made for it that day. They and the first person know each other. We guided them with written steps, and they had help with the clicks. Their report says that they confirmed both requests in the wallet themselves. They agreed that the receipt is published. **Passed.**

- 0.0003 test ZEC to `0x70A229B461F1dbD79b0f3dD048FD783EA7F62Cbb`: [lock](https://testnet.bscscan.com/tx/0x84320330c8cfa04dfce32ec547749129654e3968020b7664a8c0a6a015cd2f55), shielded payment `1676fe6a8b7af7e47cdb7b11148e7c44fcb803f427dac820275e27a62ae4781c` (Zcash block 4,806,268), [release](https://testnet.bscscan.com/tx/0xe5ad1c080e252ea18309870e69a636af62d3a6e5bc54495258c8c8b2a7bb621a) 2 min 4 s after the lock. The receipt says 0.1863 cUSDCMock, and 0.0002 tBNB arrived.
- Receipt: `evidence/g2-2026-12-31T05-59-30Z-hosted-web-own-wallet-noir-receipt.json`. `pnpm verify` accepts it (run here): all it can check without a key is right, also that the release carries the nullifier of exactly this payment.
- As reported from their side: the wallet's server stayed on Auto, 0.125 test ZEC from the faucet could be spent after about 4 minutes, and no Resync was needed.
- **A snag before it:** the faucet pays once per network in 24 hours, and the first person had used it from the same network the evening before. The second person asked again over their own phone's connection, and got it.
- **What this does not show:** interest in the product, since the person was asked; and use without help. That the wallet was theirs is our word.

**Changed:** recorded orders are 29, 25 of them paid and released, eight from Noir Wallet. The desk's public events after block 151,584,676 were counted up to block 151,633,972 and added to the count before: 136 reserved, 114 released, 22 expired, 0 `DripFailed`, none open.

**Ran on the final code:** types clean, root 707, web 449, `measure --check`, browser tests 192 of 192.

**HackQuest, 31 December 2026, with the owner's yes:** the counts (29 recorded orders, 25 paid and released, eight from Noir Wallet), this order with its two transactions, and the sentence about payments from outside. Read back on the public page; nothing else was changed, and the entry is still submitted.

### README after an independent look at the track (31 December 2026)

Text and one picture only; no code changed.

- The status line now says that the two people from outside were asked and guided by us. Until now only a line far below said so.
- "In short": five of its rows carry the names of the track's five judging criteria.
- "Other routes": two new rows, Zecline and Nestegg, from their READMEs, which we read today. We looked up one payment of each on BNB Chain (2 and 5 USDT, both succeeded and public) and Nestegg's Zcash transaction (0.00619642 ZEC to a transparent address). We ran neither project.
- `docs/img/front.png`: the live front page again, 1280 × 720, taken today.

### One order that is open at both ends (31 December 2026)

**Why.** `pnpm verify` could not check the shielded half of any order: amount, receiver and memo need a viewing key, and we publish none of the desk or of a wallet in use. So we made one order for which we can publish everything. No change to the contract or to the machine.

**The order.** `scripts/open-order.ts --yes`, 09:49 to 09:52 UTC, exit 0: it made a new Zcash wallet, sent it 50,000 zat from our test payer (`e1c73b79e21a82518851bc32fe24e6bee36f5550e5a610102f2a0b7a27dba648`), and made an own-wallet order through the public website with the website's code.

- 0.0004 test ZEC to `0x820dbD26791Ec0A96d3c3eca723d87DE06f8c85B`: [lock](https://testnet.bscscan.com/tx/0xdfd1725528687fa58c83e726c7dbf24cdbaaf665fad0f7292856073558dcd697), shielded payment `c67fce0349a25e730519d234909543a3b1a73187d36aa2f14482937eeb411d9d` (Zcash block 4,806,856), [release](https://testnet.bscscan.com/tx/0xb0df5bb88f4405cbbfe2ccb82e0c98c39257b50afb578d341b9d6ec9d2650e0c) 2 min 27 s after the lock. 0.2484 cUSDCMock. The key of the receiving address was not kept.
- Receipt: `evidence/g2-2026-12-31T09-52-47Z-hosted-web-own-wallet-open-receipt.json`. Under `publicOnPurpose` it holds the viewing key of that wallet and the checker key of that order. The wallet's spending key stays outside the repository; 8,000 zat of change are left in it, and nothing else was ever paid from it.

**The check.** `services/src/zcash/openNote.ts` (new; `@noble/ciphers`, `@noble/curves` and `@scure/base` are now direct dependencies, in versions that were installed already through viem). `pnpm verify` uses it only for a receipt with a viewing key:

1. the release on BNB Chain fixes the Zcash transaction id (check d); the id is computed again from the bytes a public server gives, so that server is not believed about the content, only about the block;
2. the outgoing key, derived from the viewing key, opens the output: amount, receiver, memo;
3. the note commitment is computed again from the opened values and must be the one in the transaction. Without this step a payer could encrypt any number for the reader.

And with the checker key Zama's network decrypts the locked and the paid amount.

**Ran:** ten of ten official Orchard test vectors; an amount changed inside the encryption, with everything else right, is found out only by step 3 (test). Version 6 and the Ironwood pool have no official vectors in the crate that we used, so there the evidence is this live transaction: id and commitment equal those on chain. `zwallet import-ufvk` with the published key, in an empty folder, then `once`: the same 40,000 zat, address and memo, read by zingolib.

**What this does not show:** use by anyone, since the order is ours; anything about the other orders; less trust in the desk for a visitor's own payment.

**Changed:** recorded orders are 30, 26 of them paid and released. The desk's public events after block 151,633,972 were counted up to block 151,664,371 and added to the count before: 137 reserved, 115 released, 22 expired, 0 `DripFailed`, none open. The new checker address is in `PUBLISHED_CHECKERS`, so the website, deployed again with this change, starts no order that names it; the machine refuses it from its next release on.

**Review:** a fresh agent, read-only, compared the reader with the sources of the crates, tried 12 odd or hostile files and removed 18 checks one by one in a copy. It found no way to make a false payment pass, and no secret besides the two published keys. It asked for changes, all made: tests for the receiver, the memo and each of the two dollar amounts (those checks were right, but no test would have noticed their loss); `open-order.ts` pays only while the website's own rule says that the order may still be paid; fields of `publicOnPurpose` that no check reads are now listed; silence of Zama is no longer worded like a false amount; four inexact sentences.

**After the push (`6ae6c8e`):** CI passed, with all 30 live files checked in the `evidence` job; the website was deployed again. The HackQuest page was edited with the owner's yes on 31 December: thirty recorded orders, twenty-six paid and released, and one line about this order with a link to the README. Read back on the public page.

### Corrections after a second look at the track (2 January 2027)

An independent, read-only assessment (Fable 5.2, in its own session) found 50 entries in the track and some mistakes of ours. Checked here before the change, all true:

- **HackQuest, the submission form.** It is separate from the project page, and its "Video pitch URL" still named the first video (2:14). So "both video fields" in the entry of 30 December was wrong: there are three. Now it is the 2:46 video, and "Custom Track" names Shielded Labs × NoirWallet. Sent again with the owner's yes, reopened and read back. The description got three lines on top: what it does, how to see it, the proof.
- **Website.** "Only the receiving address can read" the balance was too strong: the payer and the desk know the amount, and the same page says so. Now: "the public cannot read". "Only the desk's viewing key can show" what a shielded payment carried was wrong too: the payer's can. Two new links on the front page, to the video and to the recorded run, for whoever does not have three minutes.
- **README, other routes.** Zeckout is new in the table. Looked up on 2 January: its three transfers of 1 USDT in `0x1b63b7be…`, `0x6362fd78…` and `0x48eb178c…` succeeded on BNB Chain mainnet; its two Zcash payments (`e7275bbe…`, `a31be345…`) have no transparent input or output. The statement that a proof released the second order is theirs; we did not check the proof. Its site's own status said that day `proofOnlyNewOrderAllowed: false`.

**Checks:** web unit tests 450, browser tests 192, then the 22 about the front page and the recorded run again after the last wording. **Review:** a fresh agent, read-only, looked up every statement about Zeckout. No sentence was false, but the row left out what speaks for them: a desk where visitors can try it with 0.25 USDT since 1 January, orders that the seller releases, payment in BNB. It also linked the release where it spoke of the proof. All corrected.
