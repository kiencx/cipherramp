# CipherRamp: design for milestone G2 (public website and one-button live run)

Written 22 Dec 2026 by the planner (Fable 5.2). Audience: the two implementers and the independent reviewer of G2.
Read `AGENTS.md`, `docs/PLAN.md` (both internal, not in this repository), `docs/DESIGN.md` (G1, still binding for contract, quote, nullifier and watcher
rules) and `docs/PROGRESS.md` first. This file adds everything G2 needs and changes nothing in the contract.

**G2 in one sentence:** a judge with no wallet, no ZEC and no explanation opens a public page on a phone, presses one
button, and within about three minutes has watched a real shielded test-ZEC payment become an encrypted dollar
balance at an address made in that browser, with every claim linked to a public explorer; and a judge who arrives
when the live run is unavailable gets a recorded real run that their own browser can verify.

Dates: G2 working 29 Dec 2026, entry submitted 3 Jan 2027, features frozen 10 Jan, judging until about 22 Jan.
The hosted system must therefore run unattended for about 26 days.

Labels:

- **[ran]** executed by me on 22 Dec 2026. Scratch files: `/private/tmp/claude-503/s/741691970963/scratchpad/design-g2/`
  (may be gone after a reboot; appendix A repeats what matters).
- **[g1]** recorded in `docs/PROGRESS.md` or `evidence/` by the G1 builder or reviewer. Not re-run by me.
- **[docs]** stated by a provider's own page, a specification or package source, read on 22 Dec 2026.
- **[stipend]** measured in the owner's `../stipend` project with the same SDK version. Not re-run by me.
- **[assumed]** not verified. A named test in section 9 or 10 must settle it.

Never call the idea the first of its kind. Every public page credits [Himess/zec-desk](https://github.com/Himess/zec-desk).

---

## 0. Decisions in this design

| # | Decision | Why |
|---|---|---|
| D1 | The visitor's browser makes the recipient and checker keys, runs the taker's checks against chain 97 directly, decrypts the lock and the balance itself, and only then tells the server to pay | The page then proves something. A server that says "trust me, it arrived" proves nothing |
| D2 | Web front end on Vercel; all state, keys and wallets on one small Linux machine; the browser talks only to the Vercel origin, which forwards to the machine over TLS with a pinned certificate and an HMAC header | No domain to buy, no CORS, the machine's address is not in the page, and the recorded run stays up when the machine is down |
| D3 | Progress by polling (2 s), not by a held-open stream | Works on every phone network and through the Vercel forwarder; every request is a plain idempotent GET |
| D4 | Recorded mode is a first-class screen, not an error page. It replays a real run and lets the visitor's browser re-check both chains and decrypt the recorded amount with a deliberately published demo key | A judge who arrives at a bad moment must still be able to verify a real flow alone |
| D5 | Change the desk's limits once with `setLimits`: order cap 10 → 2 cUSDCMock, settlements 12 → 20 per hour, gas drip 0.0005 → 0.0002 tBNB | Stolen-key bound falls from 120 to 40 per clock hour while capacity rises by two thirds and cost per run halves. Section 7 |
| D6 | New reserver and settler keys are generated on the server and installed with `setRoles`; the laptop's keys lose their power | Two machines with the same hot keys would fight over nonces, and the laptop keys have been handled by many agent sessions |
| D7 | The random demo amount is chosen in the browser | If every run paid the same amount, "the amount is hidden" would be an empty claim |
| D8 | Second path ships as "your address + ZIP-321 link, QR code and copyable fields". The Noir adapter button is built only if a 15-minute owner test passes on 27 Dec | Noir's testnet endpoint was down on both reads; nothing on this path may block the judge's path |
| D9 | Host: Hetzner Cloud CPX22 in Helsinki | Smallest size with room to build the wallet and run two FHE processes; cheapest 4 GB plan of those compared. Section 5 |

**Superseded the same day: VPS-1 was out of stock; the host was to be OVH Public Cloud `b3-8`, whose order was not approved in time. It runs on a rented x86-64 server with 4 vCPU and 8 GB in Vietnam, see PROGRESS.md.**

**D9 replaced by the owner on 22 Dec 2026: OVHcloud VPS-1** (2 vCores, 4 GB, 40 GB NVMe, weekly backup included), paid monthly
without commitment, USD 5.35 a month before tax (OVH public price list, 22 Dec 2026). Google Cloud was dropped because its trial
asked for a VND 800,000 prepayment. Read "Hetzner" below as this machine; disk is 40 GB, not 80 GB. The account is to be created
by the owner; nothing is ordered yet.


Needs the owner's explicit yes (none is covered by `AGENTS.md` today): hosting; the `setLimits` and `setRoles`
transactions; copying three files to the server; the Vercel project; publishing one demo checker key (D4). Listed
with exact steps in section 5.7.

---

## 1. What already exists, and the numbers this design uses

Desk `0x9e1919198FF3810bf88a8aBaee05C949BBaA8eC3` on chain 97, token `cUSDCMock`, limits 10 cUSDCMock per order,
20 open orders, 12 settlements per clock hour, drip 0.0005 tBNB **[g1]**. Free inventory 499.6274 cUSDCMock **[g1]**.
Payer wallet about 11.5 million zatoshi **[g1]** (11,650,354 before the five live cases).

| Quantity | Value | Source |
|---|---|---|
| Gas price on chain 97 | 0.1 gwei | **[g1]** |
| `reserve` | 668,150 gas = 0.0000668 tBNB | **[g1]** e1 |
| `settle` | 579,864 gas = 0.0000580 tBNB | **[g1]** e1 |
| `expire` | 162,969 gas = 0.0000163 tBNB | **[g1]** e3 |
| Recipient's own confidential transfer | 581,878 gas = 0.0000582 tBNB | **[g1]** e1 |
| Zcash fee per payment | 2,000 zat | **[g1]** |
| Click to decrypted balance, script on a laptop | 151 s (e1), 200 s (e4) | **[g1]** |
| Of that: quote to lock decrypted by the taker | 24 to 40 s | **[g1]** e1 to e4 |
| Of that: payment broadcast to 3 confirmations | 95 s (e1), 126 s (e4); G0: median 116 s, worst 172 s | **[g1]** |
| Zcash block interval | about 25 s on average, 1 to 103 s seen | **[g1]** |
| FHE encryption in Node, 11 cores | first 17.4 s, then 3.7 s; 381 MB peak memory | **[ran]** |
| FHE encryption in a browser tab with a page-made key | first 13.6 s (downloads a 4.6 MB reference string), then 4.2 s | **[ran]** |
| Refusal of a decryption the key has no right to | 1.1 s, `NotEntitledError`, decided from the on-chain access list | **[ran]** |

Carried into G2 by the G1 review, and therefore part of the definition of done (section 9): admission control; two
concurrent `pay()` calls pay twice; concurrent `reserve()` fails and one stuck transaction blocks all;
`RESERVE_SENT` never expires; the taker trusts fields of the quote; two stalls.

---

## 2. The judge's path

### 2.1 Before the click

The page loads without any chain call blocking the first paint. In the background it (a) asks `GET /api/status`,
(b) downloads the FHE code so that the first decryption is not slowed by it. The button is enabled as soon as the
status says `live`. If the status cannot be fetched within 4 s, or says anything but `live`, the page switches to
recorded mode (2.4) and says why in one line.

### 2.2 Second by second (expected times; the page shows real elapsed time, never a fake bar)

The whole run is drawn as one paper slip that gets printed and stamped from top to bottom (section 3.4). Each row
below is one block of the slip. A block appears when its event is real, and stays.

| Time | What happens | On screen (exact words in 3.2) | Claim it proves, and the link |
|---|---|---|---|
| 0 s | Browser makes two keys (recipient, checker), a random amount between 30,000 and 60,000 zat, a run secret; `POST /api/runs` | "Made in this tab: address `0x71…c4e`. Its key never leaves your browser." | The receiving address is new and the server never holds its key (the network tab shows no key leaving) |
| 1 to 3 s | Server signs a quote | Quote block: "0.000437 test ZEC → 0.271377 cUSDCMock to `0x71…c4e`, plus gas. Signed by the desk." | The desk committed to a price before anything moved. The browser recovers the signer and compares it with `quoteSigner()` read from chain 97 |
| 3 to 15 s | Server encrypts the payout and sends `reserve`. The hash is shown the moment it exists | "Locking your dollars **before** anyone pays…" then stamp **LOCKED** | BscScan link to the `reserve` transaction: recipient and expiry are public, the amount is a ciphertext handle |
| 15 to 25 s | Browser waits for 20 blocks on top, reads the order from the chain itself, decrypts the lock with the checker key | "Your browser asked Zama's network to decrypt the lock: **0.271377**. Everyone but you and the desk sees `0x4d12…0500`." Button: "Try to read it as a stranger" | The quoted amount is set aside for this address and cannot be taken back before the stated time. The stranger button makes a third key and gets a real refusal in about a second |
| 25 to 30 s | Browser sends `POST /api/runs/:id/pay`. The server's payer wallet builds a shielded transaction (1.4 s median) and broadcasts | "Paying 0.000437 test ZEC from our test wallet, shielded, with your order number in the encrypted memo." then stamp **PAID** | Zcash explorer link. The explorer shows a shielded transaction: no amount, no sender, no receiver |
| 30 to 130 s | **The wait.** Three Zcash confirmations. See 2.3 | Block tape, and three explanation blocks released by events | See 2.3 |
| 130 to 142 s | Watcher sends `settle`; 20 blocks on top | "The desk saw 3 confirmations and released your order." Stamp **RELEASED** | BscScan link to `settle`: a confidential transfer event with no amount, and an internal transfer of 0.0002 tBNB |
| 142 to 152 s | Browser decrypts the recipient's balance with the recipient key and reads its tBNB balance | "**0.271377 cUSDCMock** arrived at your address, with 0.0002 tBNB for gas. Decrypted here, by your key." | Exactly the quoted amount arrived; the address can pay for its own transactions |
| optional, +20 to 60 s | "Pay with it": the browser encrypts 0.05, signs a confidential transfer from the fresh address to a payee (a second fresh address), pays gas from the drip, then decrypts both sides | "Paid. This address never held BNB before this run, and it paid its own gas.", then who sees this payment: payer, payee, desk, anyone (3.6) | "Gas included" is true: BscScan link to a transaction sent by the fresh address |
| end | Receipt block | Links to all transactions, "Download receipt (JSON)", "Verify without us: `pnpm verify receipt.json`", run time, and the limits block | A third party can re-check the run with no key |

**What the desk says and what the browser has checked.** Every stamp starts as the desk's statement: dashed, thin, with
"the desk says" above it. It becomes a full stamp when this browser has read the fact itself (6.5). LOCKED: with the
decrypted lock. PAID and 3 OF 3: together, after the release, when the whole check of 6.5 has passed: the release names this
very payment, and a public Zcash server, asked through our site and not through the desk, has it in the block the desk named,
deep enough. Before that the browser can find the transaction, but not whose payment it is: it says so in the row "What Zcash
shows the world" and leaves both stamps as they are. RELEASED: when the browser has read the final
receipt on BNB Chain for this order. After the release the slip adds "The release names exactly the Zcash payment above:
your browser computed its number from the payment and found it in the receipt on BNB Chain."

The FHE encryption code and reference string for the optional step are loaded during the wait, so the step itself
takes about 4 s plus the transaction.

### 2.3 The wait (about 95 s, sometimes 3 minutes) explains the product

The wait is driven by real events, not by a timer.

**Block tape.** A narrow strip that prints one line per Zcash block as the server reports it:

```
4,772,311   your payment is in this block      1 of 3
4,772,312   ·                                  2 of 3
4,772,313   ·                                  3 of 3   → releasing
```

Above it, one line that is always true: "Zcash testnet aims at a block every 25 seconds; in our measured runs
three confirmations took 90 to 182 seconds. The desk waits for 3 because a fresh block can still be replaced."

**Three explanation blocks**, each printed when its event happens, each with this run's real values:

| Printed at | Title | Content |
|---|---|---|
| payment seen in the mempool | "What Zcash shows the world" | The txid; "shielded"; fee 0.00002. Then the same row again with black bars where amount, sender, receiver and memo would be. Link to the explorer. Under it, until the browser has looked: "So says the desk. Once it is in a block, your browser looks it up itself." or "So says the desk. Your browser has not found the transaction itself yet."; then: "Your browser found this transaction in block N, through a public Zcash server. Which order it pays for is the desk's word, until this browser has checked the release."; the second sentence goes when the whole check of 6.5 has passed. If that check refused: "So says the desk. Your browser does not confirm it." |
| 1 confirmation | "What BNB Chain shows the world" | The `reserve` transaction as an observer reads it: your address (public), time (public), amount `████` (a handle). "The public knows that this address is being funded by the desk. Not with how much." |
| 2 confirmations | "What you are trusting right now" | "Nothing on BNB Chain can see a shielded Zcash payment. The desk watches with a viewing key and releases by hand of its own software. If it did not, this one payment would be lost. The lock rules out the other two ways to be cheated: an empty desk and a smaller payout." |

Under the blocks, the control "View as: Public · The desk · You" (3.4) is live during the wait, so a visitor with
90 seconds to spare can flip between the three views of their own run.

If 3 confirmations take longer than 150 s the tape adds: "Still waiting for block N. Slow blocks are normal on this
testnet. Your dollars stay locked for you until hh:mm UTC and the desk will release after that time too."

### 2.4 When the live run is not available: recorded mode

Reasons and the one line shown:

| Status | Line above the slip |
|---|---|
| `full` (queue at its cap, or no run budget) | "Live runs are full right now. Next free slot in about mm:ss. Below is a recorded real run that you can verify yourself." plus a button "Hold my place" when the queue has room |
| `paused` (a dependency is down or funds are below a floor) | "Live runs are paused: {reason in plain words}. Below is a recorded real run that you can verify yourself." |
| backend unreachable | "The live desk is not answering. Below is a recorded real run that you can verify yourself." |
| visitor's own limit reached | "You have used today's 3 live runs from this network. Below is a recorded real run." |

Rules for recorded mode:

1. A red stamp **RECORDED · {date} UTC · not happening now** sits at the top of the slip and is repeated in the
   sticky bar on every scroll position. It cannot be dismissed. The primary button reads "Replay the recorded run",
   never "Run".
2. The replay plays the stored events of one real hosted run at 4× speed (about 40 s), with the original
   timestamps printed beside each block.
3. "Verify it yourself" runs in the visitor's browser, now, and shows each check with its source:
   - chain 97 through a public RPC: both receipts succeeded; the order is `Settled`; recipient, checker, expiry,
     drip and `quoteHash` on chain equal the stored quote, with the hash computed locally; the signature recovers
     to the desk's signer; the `Settled` event carries the nullifier recomputed from the published opening;
   - Zcash through `GET /api/zcash/tx/:txid`, a Vercel function that asks the public lightwalletd directly and
     does not touch our machine: the txid is mined at the stored height in a block with the stored hash;
   - Zama: the browser loads the **published demo checker key** of that one order and decrypts its `locked` and
     `paid` handles. The numbers appear because Zama's network returns them, not because we stored them. Next to
     it the stranger button shows the refusal.
4. The words under the verification: "This order's checker key is public on purpose, so that you can decrypt it.
   It reads the two amounts of this one order, and no money of ours is on its address. For a real order only the payer has it, and whoever gets a private receipt from the payer." (4.4)
5. Explorer links are the same as in a live run and are real.

The recorded run is a JSON file in the web bundle (`web/public/recorded/run.json`), so recorded mode needs neither
our machine nor Zama's relayer to render; the relayer is needed only for the decrypt button.

If the owner does not allow publishing the demo checker key: the decrypt button is left out, the stored numbers are
labelled "decrypted when recorded", and the stranger refusal stays live.

---

## 3. Pages, words, and the look

### 3.1 Pages

| Path | Purpose |
|---|---|
| `/` | Headline, the button, live status line, then the slip of the current run in place. Below: three claims, "Who can see what", "What you still have to trust", credits, links |
| `/run/[id]` | The same slip, addressable. With the run secret in this browser: full view. Without: public view (no amounts), which is what anyone given the link sees |
| `/recorded` | Recorded mode (2.4), also reachable directly |
| `/pay` | Second path (section 4) |
| `/balance` | The recipient's encrypted balance, read and sent on with their own browser wallet (4.3) |
| `/receipt` | What one order paid, for whoever has its private receipt link (4.4). Without a link: what that is, and an example |
| `/status` | Health of each dependency, budget left this hour and today, public balances of the role addresses and the desk's gas, count and median time of finished runs, the last 20 runs with links. No secret, no visitor data |

No docs page: the README on GitHub is the documentation, linked from the footer.

### 3.2 The main screen, exact words

```
CipherRamp                                              testnet · test ZEC, test dollars

Pay shielded ZEC.                                 |               The chains show   The payer sees
Receive an encrypted dollar balance               | ZEC paid      ██████████        0.00044766
on any BNB Chain address. Gas included.           | Test dollars  ████████          0.277996
                                                  | Received by   0x75f9…E6C4       0x75f9…E6C4
Pay from Noir Wallet, or let our test wallet      | tBNB for gas  0.0002            0.0002
show you. Neither blockchain shows the amount.    | A recorded real run on two testnets, 25 Dec 2026.
                                                  | The desk that sells the dollars reads the amounts
[ Run a real testnet payment ]                    | too. For this order we published them, with its
No wallet and no ZEC needed. About 3 minutes.     | key, so that you can check them.
Our test wallet pays; your browser checks every   | Payment on Zcash     Release on BNB Chain
step and decrypts the result. The seller, “the desk”, is our server and
a contract on BNB Chain. It sells Zama’s confidential test dollars at a fixed demo rate.

Live · last run 28 Dec 2026, 14:02 UTC, released after 148 s · 9 live runs left this hour

Pay with Noir Wallet (testnet) →        Check a real payment yourself →
```

The first sentence under the title is left out when no run can start. Changed on 29 December 2026, after an outside review: Noir Wallet is named, the day stands beside the time when it is not today, the second
link goes to the checks on `/recorded`, and the table shows what is hidden. Its numbers come from the recorded run. Three readers
without other knowledge named the wallet and what outsiders see from the new screen, and could not from the old one.

Below the fold, in this order:

**An example** (three paragraphs, in place of the two sentences on whom it is for): "You hold ZEC. A designer asks to be paid in dollars on BNB Chain. The routes
we know that do this with real money end in a public token transfer: whoever looks up the designer's address sees how much you paid." "Here
you pay from Noir Wallet. The designer's address gets an encrypted balance, and enough BNB to move it. You, the designer and our desk can
read the amount. Everyone else sees that the address was paid, and when. If somebody has to see the amount, a bookkeeper for example, you
send a private receipt, one link that opens this payment and no other. Zama's key holders could decrypt
the amount too, but only by acting together." "Made up to show the use: no customer has paid a designer this
way, and today it works with test money only."

**Three things a run shows**

1. "Locked before you pay. The desk sets your dollars aside on BNB Chain first. Your browser decrypts the lock and
   checks the number before any ZEC moves."
2. "Paid in shielded ZEC. The Zcash transaction shows no amount, no sender and no receiver. Your order number
   travels in its encrypted memo."
3. "Arrives encrypted, with gas. The balance is a ciphertext on BNB Chain that the public cannot
   read. A little BNB arrives with it, so a brand-new address can spend at once."

**Where the dollars can be spent** (added on 28 December, two runs; not shown when the list in `web/lib/spent.ts` is empty). One item
for each run in which the address of an order used an app of another team: the app, whose it is, what the address did, the
transactions, the day, the evidence file. It says that this is a testnet, that anyone can make these dollars, and that the
other teams do not work with us. An entry is added only after such a run. The words are in `web/COPY-REVIEW.md`, part 14.

**Not the first of its kind.** "[zec-desk](https://github.com/Himess/zec-desk) swaps shielded ZEC for confidential
USDC on Ethereum Sepolia and replaces the trusted desk with a zero-knowledge proof of payment. CipherRamp is
narrower: BNB Chain only, one desk at a fixed rate. It is hosted, needs no EVM wallet or gas, and shows the payout
before payment. A proof like theirs is the next step, not something we have. On BNB Chain
[Zeckout](https://github.com/sidecoo/zeckout) has one, and has released real USDT with it; there the amount in
dollars is public." (the last sentence since 2 January 2027)

### 3.3 Honest limits, exact words ("What you still have to trust")

Shown on `/`, at the end of every run, and in the README. On `/` lines 5 to 11 are behind one click, whose label names what they are about, and open by themselves
once a run has begun there; on `/pay` and on the page of a run all are open. Each line is one sentence in bold and one in plain type.

1. **You trust the desk for one payment.** If the desk never releases, that payment is lost: at most 2 test dollars
   here. The lock removes two other risks: a desk with no funds, and a payout smaller than quoted.
2. **The desk sees your order.** Amount, receiving address, the Zcash payment and your IP address. The amount is
   hidden from the public, not from the desk. Zama's relayer, a public BNB Chain node and the website's host see your
   IP address as well, next to the addresses your browser asks about.
3. **Timing can pair the two transactions.** The release follows the third Zcash block within seconds, so it comes
   a few minutes after the payment. On a quiet testnet an observer can guess which Zcash transaction paid which order.
   Neither one shows an amount.
4. **In the one-button run our server pays itself.** It is a real shielded payment between two separate wallets,
   and it shows the machinery, not a customer. To be the customer, pay from your own wallet on /pay.
5. **Keys made in this tab die with it.** Close the tab and the demo balance is unreachable. It is test money.
6. **Test money, demo rate.** cUSDCMock is Zama's test token. The rate, 621 per ZEC, is a fixed number, shown and
   signed before payment. Both networks are testnets.
7. **Zama's network is trusted for the encryption.** Its key holders could decrypt together, and the token's
   administrator can pause the token, upgrade it and add observers. When the network does not decrypt, no order can
   start: on 24 December 2026 its testnet was out for hours.
8. **One public Zcash server.** The desk, the demo payer and this page read Zcash through `testnet.zec.rocks`. If it
   lied, the desk could release without being paid; that is the desk's loss. If it gave too low a height, you could pay
   your own order too late; that is yours.
9. **A stolen desk key is bounded, not harmless.** It could release at most 40 test dollars per clock hour, 80 in any
   60 minutes, until the owner replaces it. In this hosted demo the desk's three hot keys and the demo payer's wallet
   are on one machine.
10. **Demo amounts come from a small range.** Every one-button run pays between 0.19 and 0.37 test dollars. An
    observer knows the range, not the number.
11. **Exceptions are handled by hand.** A payment that is too small, too late or sent twice is not refunded
    automatically. A shielded sender has no return address.

Line 9 uses the limits after D5. If the owner declines D5 it reads "120 test dollars per clock hour, 240 in any 60
minutes" and line 1 reads "at most 10 test dollars".

### 3.4 "Who can see what"

On `/` five rows are open (ZEC amount, dollar amount, that X is funded, and the two on which payment paid which order); the other eight and the text about the
IP address are behind one click. This table is also the data behind the "View as" control. It must stay true: any change to the contract, the
token or the hosting changes it. The reviewer checks each cell against `docs/DESIGN.md` 4.6 and 8.

| Fact | Anyone, on Zcash | Anyone, on BNB Chain | The desk | You | Zama, and the token's administrator |
|---|---|---|---|---|---|
| A shielded Zcash transaction happened, when, and its fee | yes | – | yes | yes | – |
| ZEC amount | no | – | yes | yes | – |
| Who paid (Zcash sender) | no | – | no for your own wallet; yes in the one-button run, where the desk's operator also runs the payer | yes | – |
| The desk's Zcash address as receiver of this transaction | no (the address itself is published on this site) | – | yes | yes | – |
| The memo, which names the BNB Chain order | no | – | yes | yes | – |
| That address X is being funded by this desk, and when | – | **yes** | yes | yes | yes |
| Dollar amount locked and paid | – | no: a ciphertext handle | yes | yes: checker and recipient keys, and whoever you send a private receipt | Zama's key holders could, acting together. The administrator could add an observer for the payment receipt and balances, not for the lock |
| X's balance afterwards | – | no | not from the chain; it knows what it paid in | yes: recipient key only | as above |
| A payment X makes later | – | payer, payee, time and gas; the amount is a ciphertext | the same as anyone | yes, and so can the payee read what it received | as above |
| The gas amount, 0.0002 tBNB | – | **yes**, the same for every order | yes | yes | yes |
| Upper limit of any payout (2 cUSDCMock) | – | **yes** | yes | yes | yes |
| Which Zcash transaction paid which order | no identifier in common; timing can suggest it | same | yes | yes | – |
| The same, for one-button runs | **yes: the desk publishes the link for demo orders** so that anyone can check them | same | yes | yes | – |

Under the table, on the page: "Your IP address is seen by Vercel and by the desk. The desk keeps only a salted
hash of it. It deletes the salt soon after midnight UTC, or when a run that is still open then is over, and with it
the hash. Hourly backups hold both for up to two more days, and the hosting provider's own backups of the disk
possibly longer. Your browser also reads from public servers, and each of them sees your address: up to three of
BNB Chain (publicnode.com, bnbchain.org, drpc.org), one of Sepolia (publicnode.com), Zama's relayer when you decrypt
or encrypt, and Zama's key store on Amazon S3 when it loads the encryption keys. The public Zcash server sees it only if you
broadcast from your own wallet; for what this page asks it, it sees Vercel's."

Footnotes on the page: "If X later unwraps to public USDC, that amount becomes public." "A leaked desk viewing key
would reveal every past payment's amount and memo."

### 3.5 Visual direction

**A transfer slip with redactions, not a dashboard.** The product hides one number from the public and shows it to
one person. The page does the same thing visibly.

- **One object.** The run is a single paper slip, full width on a phone, 560 px wide and centred on a desktop,
  that grows downward as blocks are printed. No cards in a grid, no sidebar, no tabs, no hero illustration, no
  icons from a library, no gradients, no glass, no rounded panels with shadows.
- **Redaction bars.** A value the current viewer may not read is a solid black bar of the value's width with its
  ciphertext handle in small type under it. For "You" the bar lifts when the browser has really decrypted the
  value, and the number sits on a yellow highlighter stroke. "View as: Public · The desk · You" redraws the same
  slip with the bars in different places, from the table in 3.4. On a phone the control is a bar fixed to the
  bottom edge.
- **Stamps as proofs.** LOCKED, PAID, 3 OF 3, RELEASED are rubber stamps (2 px border, rotated 3 to 5 degrees, slightly
  uneven ink). A stamp appears only when its transaction is final, and each stamp is the explorer link. A stamp
  this browser has not checked yet is dashed and says "the desk says" (2.2). RECORDED
  is the same stamp in red, larger.
- **Colour.** Paper `#F3EFE6`, ink `#141414`, stamp red `#C3301C`, highlighter `#FFE14A`. Nothing else. Light only.
- **Type.** Headline in a serif (Fraunces, OFL), chain data in a monospace (IBM Plex Mono, OFL), running text in
  the system sans. Fonts are self-hosted through `next/font`; no request leaves the site for them.
- **Motion.** A block is printed in 200 ms; a stamp lands in 120 ms. With `prefers-reduced-motion` both appear
  at once. Nothing loops. No spinner: a waiting step shows elapsed seconds in the monospace.

**Mobile first, checked at 360 px.** One column; the button is 56 px high and inside the first screen; hashes are
shortened in the middle (`0x6099…a93e`) with the full value on copy; every tap target is at least 44 px; no
horizontal scroll; step changes are announced through an `aria-live` region; contrast at least 7:1 for text on
paper. The slip must be readable with styles off.

### 3.6 "Pay with it": what the balance is for

Added on 25 December. A visitor who has received an encrypted balance asks what to do with it. The last block of a
one-button run answers with one real confidential payment; the recorded run ends with one too. It stays one
transaction, from nonce 0, stored before it is sent, so no reload and no second click can make another.

- Why not an allowance in Stipend (`0xBe8293BCe85F65208AbDe0F28611B377a4A7fDeA`, built with the same token): `setOperator`
  uses 51,198 gas ([`0x4878aa5f…`](https://testnet.bscscan.com/tx/0x4878aa5ff38a8675e156e8081d77dee65c43c9924922f88a25cb89c2f669c665)), `createAllowance` 613,625 ([`0x9def9862…`](https://testnet.bscscan.com/tx/0x9def9862e149535a71661cfd9bf53dec853e7452e59790dfb8efb18ed1ce4232)) and one `pay` 900,117 ([`0x1ee96c22…`](https://testnet.bscscan.com/tx/0x1ee96c22e65a75fa6e3fdff6bd0dbb5408e1e599df945de851642fbe51f4d7e7), on an earlier version
  of that contract). The second one also has to pass the agent its gas. To be sent, it needs its own limit and that amount on the
  address at once: with the 1.3 rule 798,000 + 1,170,000 = 1.97 million units, and at 0.1 gwei the gift has 1.95 million left by then.
  Tighter limits would fit, but only while the gas price does not rise. It also adds two more encryptions and two more waits for
  Zama. The page names Stipend in one line.
- Gas: the transfer uses 581,900 units; signed with 1.3 times the estimate, at 1.2 times the asked price, or at the
  asked price when the gift does not cover that. The gift pays for it up to an asked price of 0.259 gwei (0.216 with the 1.2 of the first rule).
- The amount is always 0.05, and the page says that it can therefore be guessed here.

| What happens | What the block says | Again? |
|---|---|---|
| The gift does not cover the gas; the encryption takes more than 120 s; a server fails | "Not paid: {reason}. Nothing was sent, and your balance is there." | "Try again" |
| No receipt within 90 s | "Signed and sent, not confirmed yet. This page sends the same transaction again, never a second one." | "Look again" |
| Final, amounts not readable within 90 s | "Mined and final on BNB Chain. Your browser cannot show the numbers yet: Zama's testnet or a public server is not answering." | "Read again" |
| Mined and reverted | "The token refused this payment. Nothing moved; a little gas was used. This address cannot try again in this run." | no |
| The payee received an encrypted zero | "Mined, but the token moved an encrypted zero. It does that instead of failing when a balance does not cover the amount. Your balance is unchanged." | no |
| Another tab with a copy of this run has sent the address's one transaction | "This address has already sent its one payment, from another tab or window. This page does not make a second one." | no |
| Other numbers | "Your browser does not confirm this payment: the two balances do not add up." | no |

A public server that lags still shows the balance from before the payment. A handle of zero, or "the payee has it and
the payer still has all", is therefore asked again and never shown as a result.

On `/pay` the page has no key for the visitor's address, so the block "Using this balance" says so and what an app needs.

---

## 4. The second path: a real ZEC user

### 4.1 What ships by 29 Dec

`/pay`: the visitor enters **any BNB Chain address** as recipient (their own wallet, a hardware wallet, a friend)
and an amount between 20,000 and 300,000 zat (0.0002 to 0.003 test ZEC; at the demo rate at most 1.863 cUSDCMock,
under the 2 cUSDCMock cap). The checker key is still made in the browser. The flow is the judge's flow up to the
lock check, then the page shows the payment request in three forms at once:

1. a ZIP-321 link `zcash:<unified address>?amount=<decimal ZEC>&memo=<base64url of the memo, no padding>` **[docs]**
   (amount in ZEC with at most 8 decimals; memo at most 512 bytes; a memo is allowed for a unified address);
2. the same link as a QR code, drawn in the browser (`uqr` 0.1.3, MIT, no dependencies **[ran]** registry);
3. three copyable fields: address, amount, memo, and the one-line command for `zingo-cli`.

Then: "Pay before Zcash block N (about 15 minutes). Pay the exact amount, in one shielded payment, with this memo.
Less, later or without the memo is not released and not refunded automatically." The page keeps polling; the
release arrives at the recipient whether or not the tab stays open. The checker key and the signed quote are kept
in `localStorage` until the visitor removes them, so a returning visitor can decrypt the receipt. The balance
itself can only be decrypted by the recipient's own wallet; the page says so and shows the BscScan link.

**A payment that is seen and in no block** (26 December 2026). Anybody can send a payment with the number of an order, and one
that never gets into a block, so the desk having seen one does not mean that the visitor paid. Before, the page then took the
request away. Now, until the payment is in a block, the page says first: do not pay again if you have paid or approved a payment;
if you have not, somebody else sent it. The request stays below that, folded, without the button for Noir Wallet. Why folded: nearly
always the payment is the visitor's own, and a second one is lost to them, while a hidden request only costs this order, whose
dollars go back by themselves. If this browser's wallet named that very transaction, there is no request at all. With the first
block the request is gone, as before.

Decrypting the recipient's balance with their own EVM wallet was not in G2. It was the first stretch item of section 10, and has been a page of its own since
28 December: 4.3.

### 4.2 Noir Wallet: one cheap test decides

Facts: adapter `@rhea-finance/zcash-wallet-adapter` 0.2.13 exposes `NoirZcashWalletAdapter({ network: 'testnet' })`,
`connect()`, and `signAndSendTransaction({ to, amount, memo, fundingSource: 'shielded' })` with `amount` a decimal
ZEC string and a memo of at most 512 bytes **[docs]** package source. The `network` option does not switch the
wallet **[docs]**. Noir's own testnet endpoint `zcash-wallet-grpc-testnet.deltarpc.com` answered 503 again today
**[ran]**; on 29 December it was up, and the wallet paid with its server setting on Auto; on 30 and 31 December two new wallets did too. The wallet's documentation describes a global Testnet mode and custom nodes, and the adapter's README
says mainnet and testnet are separate builds **[docs]**: the two disagree. The package has no licence yet, so it
is installed from npm and never copied into the repo.

**Cheapest test (owner, about 15 minutes, 27 Dec at the latest).** In a spare Chrome profile install Noir Wallet,
create a new wallet (no real funds), switch to Testnet in Settings → Developer Settings, set a custom Zcash node
`https://testnet.zec.rocks`. Pass = the wallet shows a `utest…` address and a balance after our payer sends it
0.005 test ZEC, and a payment of 0.0002 test ZEC with a memo, sent from the wallet's own screen to the desk's
address, is seen by the watcher with the memo intact. No web page is involved.

- **Pass:** build the "Pay with Noir Wallet" button on `/pay` (work package N, section 10): shown only when the
  extension's provider is present; `connect()`, then `signAndSendTransaction` with the request's three values;
  the returned txid is shown and the normal polling takes over.
- **Fail or not done by 27 Dec:** no button. `/pay` and the README say in one sentence what was tried, on which
  date, and what answered 503. The ZIP-321 link and QR remain the wallet-neutral route. The adapter is then not a
  dependency of the project at all.

### 4.3 `/balance`: the recipient's own browser wallet

Added on 28 December. Whoever paid from `/pay` has dollars at an address whose key only their wallet has. This page reads that
balance and sends some of it on. Code: `web/lib/wallet.ts` (the wallet), `web/lib/holding.ts` (what happens when),
`web/components/balance.tsx` (the words; `web/COPY-REVIEW.md` 15).

- **What a wallet is asked.** Nothing before a click. Wallets are found by EIP-6963, or as `window.ethereum` when none announces
  itself. Seven methods, all through one function that refuses every other: accounts (2), chain id, switch and add chain 97, one kind
  of signature, one kind of transaction. The signature must be Zama's permit for the token alone, for one day (the least it can name;
  the SDK's default is 30), by the connected account. The transaction must be `confidentialTransfer` of the token on chain 97 with no
  tBNB. No approval and no operator right.
- **Right before each signature and each transaction** the wallet is asked again for its chain and account. Another one stops it.
- **Another account, another network, a disconnect:** the number goes in the same moment, and every answer that comes later is dropped.
  The permit lives in the memory of the tab and is forgotten with it. So is the reader itself, also one whose code was still loading.
- **No signature without a click.** Zama's SDK asks for a new permit by itself when the old one has ended. The page lets that through only
  while a click that says so is at work; at any other moment it stops and says that the balance has to be shown again.
- **A balance that was not read is never 0.** The page tells apart: signature declined, Zama or a public server silent, address not on the
  access list, and a handle of zero, which means that the address never held the token. That last one needs no signature.
- **"Sent" is said only of an amount that was read.** The token moves an encrypted 0 when a balance is too small, and the transaction still
  succeeds. After the transaction is final the browser waits for a balance handle that differs from the one before, and decrypts it with
  the amount in the transfer's event. What cannot be read is called not confirmed.
- **No second transfer by accident.** From the moment the wallet gets a transfer until it is settled there is no form. After a wallet that
  gives no clear answer, a reload, or a transaction that does not become final, the visitor first says that they have looked in the wallet. For the reload
  the tab keeps one mark in `sessionStorage`, without address, amount or transaction; `localStorage` is not used. If the browser
  does not keep the mark, nothing is sent.
- **Before the wallet opens** the gas is estimated, and compared at 1.3 times the estimate with the tBNB of the address, as in 3.6.
- The link on the slip of a paid order carries nothing: no address, no amount, no order.

Against the mock and on the local simulation no real wallet is offered. **The tests use stand-ins only** (one real wallet, MetaMask 13.61.1, was tried once by hand on 28 December, see `docs/PROGRESS.md`): `web/test/support/wallet.ts` and `web/e2e/wallet.ts` play the wallet,
`web/mock/ledger.ts` plays the token and Zama. Real, and only reading: `pnpm e2e:fhe` runs the page's own session with a stand-in that signs with the
published checker key, decrypts an amount the token really moved, is refused another address's balance, and has chain 97 estimate a transfer encrypted
that way. Two `@network` tests read chain 97 through the page.

### 4.4 `/receipt`: a private receipt for one order

Added on 29 December. Whoever made an order can show what it paid to one person, without a wallet, a signature, gas or a change of
the contract. Code: `web/lib/share.ts`, `web/components/share.tsx` (the button on the slip), `web/components/receipt.tsx` (the page;
its words are in `web/COPY-REVIEW.md` 16).

- **Why it can be this simple.** Each order names a checker address, whose key this browser made for that order alone. The contract
  lets it decrypt that order's `locked` and `paid`, and nothing else (`docs/DESIGN.md` 4.6). The link hands that key on.
- **The link:** `/receipt#1.<order id>.<release transaction>.<checker key>`, each 64 hex digits. Browsers do not send the part behind
  the `#` to a server. It holds no amount and no address: both are read from the chain. The transaction is only shown when the chain confirms
  that it released this order.
- **Who gets the button:** the browser that made the run, one-button or own, once it has itself read that the order paid the quoted amount.
- **What the page does:** reads the order at a final block, compares its checker with the address of the key, checks that the named
  transaction released this order, takes the day from its block, and has Zama decrypt `paid`. It asks this site's API nothing. A link that does
  not fit is called wrong; silence is called silence, and never 0. If no public server shows the transaction, the amount
  and the address still hold and the day is left out.
- **What it does not prove:** who paid, who sent the link, or that ZEC was paid. The page says so. Whoever knows the fixed rate
  can work out the ZEC amount. The Zcash transaction is not named, although its time can suggest it (limit 3).
- **It cannot be taken back.** The access list on chain has no way to remove a reader. Whoever sees the link, also in a chat, can read these two amounts.
- **The example** is the recorded order with the published key (2.4). A receipt whose checker key is public is marked as an example,
  so that nobody can pass it off as a payment of their own.
- **Not new:** Tearoff, another entry of this track, shows one Zcash payment to a treasurer. This is the same need on the BNB Chain side.

---

## 5. Architecture and hosting

### 5.1 Processes and who holds what

```
 visitor's browser ──HTTPS──> Vercel: static pages, /api/* forwarder, /api/zcash/* direct reader
   │  (directly, read-only: chain 97 public RPCs, Zama relayer and key bucket)      │ HTTPS :8443, pinned cert, HMAC
   │                                                                               ▼
   │                                              Linux machine (one disk)
   │                                              ├─ cr-api      Node  reserver + quote-signer keys, admission, run state
   │                                              ├─ cr-watcher  Node  settler key, K_desk  ── child: zwallet (watch-only, UFVK)
   │                                              ├─ cr-payer    Node  no chain key         ── child: zwallet (payer seed)
   │                                              └─ cr-doctor   timer: liveness, balances, backups, alerts
   └─ never: any private key of the visitor, any decrypted value
```

| Process | Unix user | Secrets it can read | Talks to |
|---|---|---|---|
| `cr-api` | `cr-api` | `reserver.key`, `quote-signer.key`, forwarder HMAC key, TLS key | chain 97 RPC, Zama relayer, lightwalletd (tip only), `desk.db`, `cr-payer` over a Unix socket |
| `cr-watcher` | `cr-watcher` | `settler.key`, `kdesk.key`, watch-only wallet directory | chain 97 RPC, Zama relayer, lightwalletd, `desk.db` |
| `cr-payer` | `cr-payer` | payer wallet directory | lightwalletd, `payer.db` |

`desk.db` is group-writable by `cr-api` and `cr-watcher` (group `cr-desk`); it is the only channel between them, as
in G1. `cr-api` derives a run's progress by reading the order, payment and settlement rows the watcher writes.
`cr-payer` accepts a job only if its `payTo` equals the desk address it was configured with, the amount is at
most 60,000 zat, the memo has the `CR1:` form, and fewer than 30 jobs were accepted in the last hour: a
compromised `cr-api` cannot send the float elsewhere.

The desk's Zcash spending key and the BSC `owner` key never reach the machine.

### 5.2 Hosts compared

Prices from each provider's own page on 22 Dec 2026 **[docs]**; taxes not included. The machine needs 2 vCPU and
4 GB: two Node processes with the FHE library (about 400 MB peak each **[ran]** for one), two wallet processes
(22 MB each **[g1]**), and a Rust build of the wallet on the machine itself. The build must happen there or on
another x86-64 Linux, and the only Linux at hand is an arm64 container (5.4).

| Host and plan | vCPU / RAM / disk | Price | Notes |
|---|---|---|---|
| **Hetzner Cloud CPX22, Helsinki** | 2 shared AMD / 4 GB / 80 GB NVMe | **€16.99 a month**, €0.0272 an hour; €19.99 in Germany | IPv4 and 20 TB included. Hetzner's cheaper lines (CX23 at €5.99, Arm CAX11 at €6.49) are listed as "currently unavailable" |
| DigitalOcean Basic | 2 / 4 GiB / 80 GiB | $24 a month | 1 vCPU / 2 GiB / 50 GiB is $12. Backups +20% weekly or +30% daily |
| AWS Lightsail | 2 / 4 GB / 80 GB | $24 a month | 2 GB / 60 GB is $12. Burstable CPU. Snapshots $0.05 per GB-month. The hackathon lists AWS credits with terms "forthcoming"; do not plan on them |
| Fly.io | shared-cpu-2x, 2 GB + volume | $13.39 + $0.15 per GB-month (US east) | Not a plain machine; restarts and volume placement are the platform's. Rejected |

Oracle's free tier page refused my read (403) and is not considered: free capacity that may be reclaimed is the
wrong base for 26 unattended days.

**Choice: Hetzner CPX22 in Helsinki, with backups: €20.39 a month before tax (€16.99 + 20%; the page lists backups
from €1.098 for its €5.49 plan); about €22 for 26 Dec to 22 Jan, billed by the hour in two calendar months.**
Reasons: cheapest of the three at the needed size; Europe, close to Zama's relayer and key storage (the key
bucket is in AWS eu-west-1 **[ran]**); hourly billing, so the Linux test in 5.4 costs cents and the machine can
be deleted if it fails. Risk **[assumed]**: a new Hetzner account may be held for an identity check. If the
account is not usable within 24 hours, take the DigitalOcean 4 GiB plan; nothing else in this design changes.

### 5.3 How the web reaches the machine

- `cr-api` serves HTTPS on port 8443 with a self-signed certificate made on the machine (subject alternative name
  = the machine's IP address, valid 2 years). The certificate (public) is stored in Vercel as `BACKEND_CERT_PEM`.
- The Vercel route handler `web/app/api/[...path]/route.ts` forwards an allow-list of method and path pairs with
  `node:https`, `ca: BACKEND_CERT_PEM` and normal host verification, an 8 s timeout, and the header
  `x-cr-auth: t=<unix seconds>,mac=<hex HMAC-SHA256(BACKEND_HMAC_KEY, method ‖ path ‖ t ‖ sha256(body) ‖ client ip)>`
  plus `x-cr-client-ip` (Vercel's own `x-forwarded-for`, first entry). `cr-api` rejects a wrong MAC or a `t` more
  than 60 s off with 404 before doing any work.
- Set the Vercel function region to one in northern Europe so that a poll adds tens of milliseconds, not a
  transatlantic round trip.
- A domain is not needed. If the owner later adds one, replace this with Caddy and a public certificate; the
  browser-facing API does not change.

**[assumed]**: a Vercel Node function may open TLS to an IP address on port 8443 with a custom `ca`. Test T-H4.

### 5.4 Zcash wallet software on Linux: the cheapest test

It has never run on Linux **[g1]**. Two steps, the first free and possible today:

1. **In a container on the Mac** (Docker is installed: linux/arm64, 2 CPUs, 4 GB **[ran]** `docker info`). Mount
   the repo read-only and **only** the zingolib source checkout (`../cipherramp-local/src/zingolib`), never the
   rest of `../cipherramp-local`. In an image with Rust 1.99, `cmake`, `protoc` and `clang`: build `zwallet` in
   release mode with `-j 2`; create a throwaway testnet wallet inside the container; run `zwallet once`, then
   `zwallet run` for 4 hours against `testnet.zec.rocks` with the watcher's settings; run `pnpm test:network`
   with `ZWALLET_BIN` pointing at the Linux binary (8 tests: lightwalletd byte order and the process rules of R2:
   file lock, end on stdin EOF, end when nobody reads stdout). Record build time, peak memory, sync errors.
   This proves Linux and glibc. It does not prove x86-64.
2. **On the rented machine, before anything else is installed**: the same build and the same three runs, plus
   `scripts/measure-zwallet.ts`, plus three FHE encryptions in Node to learn the real time on 2 shared vCPUs
   (17 s then 3.7 s on 11 laptop cores **[ran]**; expect several times the warm figure). This also shows whether
   the public Zcash server treats a data-centre address differently.

If step 1 fails for a reason that is not specific to arm64, stop and report before renting anything. Last resort:
run the back end on the owner's Mac under `launchd` behind the same Vercel forwarder; it works there today, and it
needs the Mac to stay on for 26 days.

If warm encryption on the machine takes more than 12 s, the quote step will feel broken. Then let `cr-api` keep
four encrypted inputs for four random amounts ready and offer the visitor one of those amounts instead of taking
the browser's (**[assumed]** that an input proof stays valid for hours; measure before relying on it).

### 5.5 Deployment, restarts, backup, monitoring, logs, keys, access

**Access.** Ubuntu 24.04 LTS. SSH with one ed25519 key, `PasswordAuthentication no`, `PermitRootLogin no`, a
sudo user `ops`. Provider firewall and `ufw`: inbound 22 and 8443 only. `unattended-upgrades` for security
updates, automatic reboot at 04:30 UTC when required (the services survive it, test T-O3). The agent works
through the owner's terminal with that key; it is never copied into the repo.

**Layout.**

```
/opt/cipherramp/releases/<id>/      code of one release (no secrets)
/opt/cipherramp/current -> …        symlink
/var/lib/cipherramp/                0750
    keys/   reserver.key quote-signer.key settler.key kdesk.key hmac.key tls.key   each 0400, owned by the one user that needs it
    wallets/watch/  wallets/payer/  0700, one owner each
    db/     desk.db payer.db        desk.db: group cr-desk
    backup/ hourly copies
/etc/cipherramp/config.json         addresses, URLs, limits; no secret
```

**Deploy.** `deploy/push.sh <host>` on the laptop: makes a tarball of the files git would track (the repo may
still be private and uncommitted), copies it, runs `deploy/install.sh` there: `pnpm install --frozen-lockfile`,
`cargo build --release` for `zwallet` with the pinned toolchain if its sources changed, `pnpm typecheck`,
preflight, switch the symlink, restart the units one at a time, wait for each to report ready. Rollback: point
the symlink back and restart. A deploy while a run is in flight is safe by construction (section 8, "server
restart"); the script still waits up to 4 minutes for in-flight runs to finish and sets the status to `paused`
meanwhile.

**Restarts.** One systemd unit per process: `Restart=always`, `RestartSec=5`, `StartLimitIntervalSec=0`,
`NoNewPrivileges=yes`, `ProtectSystem=strict`, `ReadWritePaths=` its own directories, `PrivateTmp=yes`,
`MemoryMax=1200M`. Each Node process touches `/run/cipherramp/<name>.alive` every 10 s from its main loop.
`cr-doctor` (systemd timer, every minute) restarts a unit whose file is older than 90 s; that is the answer to
the two stalls of the G1 review at the process level. Each network await in the run loops also gets its own
timeout (9.1, H6).

**Backup.** Every hour `cr-doctor` runs SQLite's online backup of `desk.db` and `payer.db` into `backup/` and
keeps 48 copies. The provider's daily machine backup covers disk loss. Once, after setup, the owner pulls
`kdesk.key` (already on the laptop), the payer wallet's seed file and the two new BSC key files to
`../cipherramp-local/server/` with one `scp` command; they do not change afterwards. Losing the machine loses at
most the orders in flight; the cold owner can appoint a new settler and release them from a restored `desk.db`.

**Monitoring.** Three layers.

1. `cr-doctor` sends a Telegram message (bot token in `/var/lib/cipherramp/keys/telegram`, owner creates the bot)
   on: unit restarted; a balance under its alarm line (section 7.4); any row in `pnpm exceptions`; an alarm row
   in `desk.db` (`UNDERPAID`, a paid order that cannot be released); a dependency failing for 5 minutes; disk
   over 80%; and once a day a heartbeat with runs, balances and the median time.
2. Outside the machine: one free uptime monitor on `https://<site>/api/status` that requires the text
   `"backend":"up"` and mails the owner. The machine cannot report its own death.
3. `/status` on the site, for judges and for us.

**Logs.** One logger for all three processes (`services/src/core/loop.ts`): JSON lines to journald, fields from one
allow-list (event name, run id, order id, transaction hashes, heights, states, durations, known codes). An id is written
only when it is shaped like one. Free text (an error message, the wallet's stderr, a crash) is shortened and scrubbed of
what looks like a key, a seed, an address, a memo or an amount before it is written. An error nobody caught gives one
clean `fatal` line and exit code 1. `cr-doctor` and the soak client write their own fields without the list,
because the soak report reads them back. Never: keys, seeds, viewing key,
`K_desk`, `payKey` of an order that is not a demo order, IP addresses or their hashes, request
bodies, decrypted amounts. journald `SystemMaxUse=300M`, 21 days. The Vercel forwarder logs method, path and
status only. Test T-O2 plants secret-shaped values and greps the journal.

### 5.6 Cut-over from the laptop to the machine (ordered; each line is checked before the next)

1. Laptop: `openOrders()` on the desk is 0. The zero-lock order of case e2 must be expired first **[g1]**.
2. Machine: generate reserver and settler keys in place; print the two addresses only.
3. Owner, from the laptop with the cold owner key: `setLimits(2000000, 20, 200000000000000, 20)`, then
   `setRoles(newReserver, newSettler, <unchanged quote signer>)`. Update `contracts/deployments/97.json`
   (limits, roles, both transaction hashes, a `history` entry with the old values).
4. Owner: copy three files to the machine with one `scp`: the desk's viewing-key file, `kdesk.key`,
   `quote-signer.key`. The quote signer stays the same on purpose: `pnpm verify` checks a quote against the
   desk's current signer, so replacing it would make the G1 evidence files fail. `K_desk` stays the same because
   `docs/DESIGN.md` section 7 forbids rotating it under a live desk.
5. Machine: import the viewing key into a watch-only wallet whose birthday is the current Zcash height, and give
   the watcher a `startHeight` below which it ignores notes: the new database is empty, and the payments of G0
   and G1 must not show up in it as unmatched exceptions. Create a new payer wallet; laptop payer sends it
   10,000,000 zat in one shielded payment; split into 8 notes (7.5).
6. Owner: send tBNB: 0.03 to the reserver, 0.03 to the settler, 0.09 to the desk (7.4).
7. Machine: preflight, start the units, one run through the forwarder, `pnpm verify` on its receipt.

After step 3 the laptop's `pnpm g1 --chain live` refuses to start ("this key is not the desk reserver"). That is
intended: one set of hot keys, one machine. Later evidence runs go through the public API.

### 5.7 What the owner must do personally, and what an agent can do

| Step | Owner | Agent |
|---|---|---|
| Say yes to hosting, to `setLimits` and `setRoles`, to copying three key files, to publishing the demo checker key | all four decisions | – |
| Hetzner account, payment method, identity check if asked; create the server (CPX22, Helsinki, Ubuntu 24.04, backups on) with an SSH public key | yes | writes the exact click path and checks the result |
| SSH key for this machine | creates it or approves its creation | uses it from the owner's terminal |
| Harden, install, build, test on Linux, deploy | – | everything, by script |
| `setLimits`, `setRoles` | approves; the cold key is on the laptop | runs `pnpm desk:owner` with the new actions, as for the deployment |
| Copy viewing key, `kdesk.key`, `quote-signer.key` to the machine | runs one given `scp` command, or allows the agent to | – |
| tBNB: 0.15 in total to three addresses; later top-ups on alarm | yes (faucet: 0.3 tBNB a day, needs 0.002 BNB on mainnet **[docs]**) | computes amounts, verifies arrival |
| Test ZEC: faucet claim when the alarm says so (0.125 a day per IP **[ran]** status) and a sweep of the desk's received ZEC back to the payer | yes: the desk's spending key is cold | prepares the command |
| Vercel: new project, three variables (`BACKEND_URL`, `BACKEND_CERT_PEM`, `BACKEND_HMAC_KEY`), firewall rule of 120 requests a minute per IP on `/api/` | yes, or allows `vercel` CLI use from the laptop | builds, deploys with the CLI (no public repository needed before G5) |
| Telegram bot and a free uptime monitor | creates both (5 minutes) | wires them in |
| Noir Wallet test (4.2); one full run on a real phone in a private tab (9.3) | yes | prepares the checklist, reads the result |

---

## 6. API, progress, retries, and what the browser holds

### 6.1 Browser to backend (all under `/api/` on the site, forwarded 1:1; JSON; `cache-control: no-store` unless noted)

| Method and path | Body or query | Answer |
|---|---|---|
| `GET /status` (cached 3 s at the edge) | – | `{ backend: "up", mode: "live" \| "full" \| "paused", reason, nextSlotAt, queue: { running, waiting, cap }, budget: { hourLeft, dayLeft }, limits: { minZat, maxZat, demoMinZat, demoMaxZat, maxOrder, drip, usdMicrosPerZec, minConf }, desk, token, payTo, zcashTip, lastRun: { finishedAt, seconds }, serverTime }` |
| `POST /runs` | `{ clientRunId, runSecretHash, mode: "demo" \| "own", recipient, checker, zatoshi, wantsGas }` | `201 { runId, view }`; the same `clientRunId` again → `200` with the same run; `429 { scope: "visitor" \| "global", retryAt }`; `409 { queueFull: true }`; `503` |
| `GET /runs/:id?after=<seq>` | header `authorization: Bearer <runSecret>` optional | `{ view }`: full with the secret, public without |
| `POST /runs/:id/pay` | bearer secret; `{}` | demo mode only. `202`; repeated calls → `200` with the same job. Refused unless the server's own reading of the order is `RESERVED` |
| `POST /runs/:id/leave` | bearer secret | leaves the queue before admission |
| `GET /zcash/tx/:txid`, `GET /zcash/tip` (Vercel function, not forwarded; cached 5 s) | – | `{ height, blockHash, tip }` read from lightwalletd by the function itself |

```ts
interface RunView {
  runId: string; mode: 'demo' | 'own'; seq: number; serverTime: number; zcashTip: number;
  state: 'QUEUED' | 'RESERVING' | 'RESERVED' | 'PAYING' | 'PAID' | 'CONFIRMING' | 'RELEASE_QUEUED' | 'SETTLING' | 'SETTLED'
       | 'NO_INVENTORY' | 'NOT_PAID' | 'ABANDONED' | 'EXPIRED' | 'FAILED';
  queue?: { position: number; etaSeconds: number };
  orderId?: Hex; recipient?: Address; checker?: Address;          // public
  reserve?: { tx: Hex; block: string; final: boolean };            // public
  payment?: { txid: string; pool: string; index: number; height: number | null; blockHash: string | null; confirmations: number }; // public for demo runs, secret-only otherwise
  received?: { zat: string; txid: string; code: 'payment_short' | 'payment_late' }[]; // own runs, secret-only: arrived and cannot release
  settle?: { tx: Hex; block: string; final: boolean; nullifier: Hex; dripFailed: boolean };  // public
  releaseAt?: number;                                              // RELEASE_QUEUED: start of the next clock hour
  opening?: { payKey: Hex };                                       // demo runs: public after SETTLED; own runs: secret-only
  signedQuote?: SignedQuoteJson;                                   // secret-only: it contains the amounts
  problem?: { code: string; text: string };                        // plain words, section 8
  events: { seq: number; at: number; code: string; data?: Record<string, string | number> }[]; // only those after `after`
}
```

A public view never contains an amount, the quote, the salt or the memo. The run id is 128 random bits.

The browser never asks the back end for anything it can read itself: order state, receipts, balances, the signer
and the token come from chain 97 through viem's `fallback` over three public RPCs that all answer cross-origin
requests **[ran]** (`bsc-testnet-rpc.publicnode.com`, `data-seed-prebsc-1-s1.bnbchain.org:8545`,
`bsc-testnet.drpc.org`). The exception is the Zcash tip: the public lightwalletd cannot be called from a browser
**[ran]** (no CORS headers, preflight answers 404, and a gRPC-web request is answered as native gRPC), so the tip
comes through our site. Say so on `/pay`, where it matters.

### 6.2 Progress

The page polls `GET /runs/:id?after=<last seq>` every 2 s (every 5 s while `QUEUED`, every 10 s when the tab is
hidden). Events carry a sequence number per run; the page applies them in order and ignores repeats, so a lost or
doubled answer changes nothing. Event codes: `queued, admitted, quoted, reserve_sent, reserve_final,
pay_accepted, pay_broadcast, seen_mempool, mined, confirmation, release_queued, settle_sent, settle_final, done`
and the failure codes of section 8. Elapsed time is computed from `serverTime`, not the visitor's clock.

### 6.3 Idempotent retries

- The browser stores `clientRunId` before the first `POST /runs` and sends the same one on every retry. The server
  has a unique index on it. A reload continues the same run.
- `POST /runs/:id/pay` creates at most one payer job per order (primary key `order_id` in `payer.db`); the payer
  itself is the G1 payer, which pays an order at most once whatever fails.
- The forwarder retries a failed GET once. It never retries a POST; the browser does, with the same body.
- Every chain transaction still goes through the G1 outbox.

### 6.4 What the browser holds

| Item | Where | Leaves the browser? |
|---|---|---|
| Recipient private key (demo), checker private key | memory and `sessionStorage` (demo); checker in `localStorage` on `/pay` until removed | the recipient key never; the checker key only inside a private receipt link that the visitor makes and passes on (4.4), which the history of every browser that opens it keeps |
| Key of the second address ("Pay with it") and the signed payment | memory and `sessionStorage` until the run is removed | the signed payment, to BNB Chain |
| `runSecret` (32 random bytes) | same | as a bearer header to our API only; the server stores its SHA-256 |
| `clientRunId`, chosen amount, signed quote, run id | same | yes, they are the request |
| Decrypted values | memory only | never |
| FHE transport keys and decryption permits | the SDK's `MemoryStorage` | permits go to Zama's relayer |
| `/balance`: "this tab handed a transfer to a wallet", as the single character `1` | `sessionStorage`, until the transfer is settled or the visitor has looked | never |

### 6.5 The checks in the browser

`web/lib/taker.ts` implements `docs/DESIGN.md` section 5 with these additions, which close the G1 finding "the
taker trusts fields of the quote". Before any chain read, the quote must equal what this browser asked for and
what the site pins:

- `recipient`, `checker`, `zatoshi` equal the request; `drip` equals `desk.gasDrip()` read from the chain when gas
  was asked for, else 0; `token` equals `desk.token()`;
- `payTo` equals the desk's Zcash address **compiled into the web bundle**, not one taken from the API;
- `memo` is `CR1:` plus the order id; `minConf` is at least 3; `payByHeight − tip` is at least 12 and at most 60;
  `expiry − now` is at least 20 minutes and at most 2 hours;
- `payout` equals `floor(zatoshi × rate / 1e8)` for the rate shown on the page before the click, and is at most
  `desk.maxOrder()`.

Then the five conditions of section 5, unchanged: final reservation, order equals quote with a locally computed
digest, signature by `quoteSigner()`, time left, and the decrypted lock equal to the payout. Only then does the
page call `pay` (demo) or show the payment request (`/pay`). A failed or unavailable decryption is never a pass.

After the release `web/lib/run-session.ts` (`checkProof`) checks what the desk said about the payment, as recorded mode
does (2.4): the final `settle` receipt on chain 97 releases this order; its nullifier equals the one computed in the browser
from the payment and the opening; and Zcash, through `GET /api/zcash/tx/:txid`, has the transaction in the named block with
the named hash, deep enough. It tries for 20 seconds. A contradiction is a failure of the run on the page. A server that is
silent or behind is "Not checked", with a button to try again, never a failure. During the wait the browser looks the
payment up at most every 5 seconds, from the first confirmation on, only to say that it found the transaction; no stamp changes by it. Another answer than the
desk's proves nothing at that point, because a block may still be on its way. For an own order the payment comes only from the view given
to the holder of the run secret. Whoever else has the link is told nothing about it, and their browser asks nothing: it
checks the lock's and the release's receipts only. The lookup of an own payment tells our site and the public Zcash server which
transaction is of interest, not the order.
The code that both sides share (quote digest, nullifier, ABI, constants) lives in one package, `protocol/`, with
no Node-only import (work package 0).

### 6.6 Zama's SDK in the browser

- `@zama-fhe/sdk` 3.9.2 with `web()` from `@zama-fhe/sdk/web`, `MemoryStorage`, a viem wallet client over a local
  account made with `generatePrivateKey()`. **[ran]** in Chromium from a plain static page: construction, the
  on-chain access check, download of the public key and reference string, and two encryptions through Zama's
  relayer all worked with a key made in the page. A successful user decryption by a page-made key that never sent
  a transaction is **[stipend]** (demo agent and Leak Lab) and **[g1]** from Node (the checker in e1); it is
  re-proved by test T-B2.
- **Cross-origin.** The relayer answers preflights for any origin (`access-control-allow-origin` echoes the
  origin, methods include POST, header `content-type`) **[ran]** for `/v2/keyurl`, `/v2/input-proof`,
  `/v2/user-decrypt`. The key bucket answers `access-control-allow-origin: *` **[ran]**. The three chain-97 RPCs
  and the Sepolia RPC the SDK reads answer `*` **[ran]**. Nothing has to be proxied.
- **Headers the site sends.** They worked together in my run **[ran]**:

  ```
  Content-Security-Policy: default-src 'self'; script-src 'self' 'nonce-…' 'strict-dynamic' 'wasm-unsafe-eval';
    worker-src 'self' blob:; connect-src 'self' data: <three chain-97 RPCs> https://relayer.testnet.zama.org
    https://zama-mpc-testnet-public-efd88e2b.s3.eu-west-1.amazonaws.com https://ethereum-sepolia-rpc.publicnode.com;
    style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; object-src 'none';
    base-uri 'self'; form-action 'self'; frame-ancestors 'none'
  Cross-Origin-Opener-Policy: same-origin
  Cross-Origin-Embedder-Policy: credentialless
  ```

  (My run used `script-src 'self' 'wasm-unsafe-eval'` on a static page; the nonce form is what Next.js needs and
  is **[stipend]**: port `lib/csp.ts` and `proxy.ts` from there with attribution.) The two isolation headers are
  optional: they let the encryption use threads. Safari ignores `credentialless` and encrypts on one thread
  **[stipend]**; decryption does not depend on them.
- **Size.** Build output **[ran]**: SDK chunk 173 kB gzipped, key-management client 236 kB, TFHE 1.31 MB, and a
  worker file of 4.87 MB before compression that encryption uses; encryption also downloads a 4.6 MB reference
  string. Which of these a decryption alone loads was not measured. Load all of it with `import()` after first
  paint, and the encryption worker only during the wait. None of it may be in the landing page's first load.
- **[assumed]**: the same on iOS Safari and Android Chrome with 3 to 4 GB of memory. Test T-B5 on a real phone.

---

## 7. Admission control

### 7.1 Limits change (D5)

| Limit | Now | Proposed with one `setLimits` | Effect |
|---|---|---|---|
| `maxOrder` | 10 cUSDCMock | 2 cUSDCMock | Largest order on `/pay` is 0.003 test ZEC. Inventory a requester can tie up: 20 × 2 = 40 instead of 200 |
| `maxSettlesPerHour` | 12 | 20 | Room for 12 one-button runs and 7 own-wallet orders in 80 minutes (7.2) |
| `gasDrip` | 0.0005 tBNB | 0.0002 tBNB | Still 3 confidential transfers at 0.1 gwei; saves 0.0003 tBNB per order |
| `maxOpenOrders` | 20 | 20 | – |

**Stolen-key bound.** A thief with the settler key can release reserved orders without payment; the on-chain
limit is `maxSettlesPerHour × maxOrder` per clock hour and twice that in any 60 minutes around the turn of an
hour. Now: 12 × 10 = 120 and 240. Proposed: 20 × 2 = **40 and 80**. Against 500 of inventory that is at least 12
clock hours to empty the desk instead of 4. On the hosted machine the reserver key sits beside the settler key,
so assume the thief has both and needs nobody's help to create orders; the on-chain rate is the only bound that
counts, and it is why raising the rate must come with lowering the cap. `setLimits` does not touch open orders
(they keep their drip) and costs one owner transaction.

If the owner declines: nothing breaks. `cr-api` reads the limits from the chain and derives its own from them
(7.2); capacity is lower and each order costs about twice as much gas money.

### 7.2 The rule, and why the hourly limit is not hit in normal operation

Let `S` be `maxSettlesPerHour`. A paid order is normally released within 20 minutes of its admission (36 Zcash
blocks to pay in, about 15 minutes; 3 confirmations; slack), so the releases of one clock hour come from
admissions in a window of at most 80 minutes. Slow Zcash blocks can stretch that; the last paragraph of this
section covers the rest. Two token buckets: demo with capacity `Cd` and one new token every `Td` minutes, own-wallet with `Co` and
`To`. In any 80 minutes they admit at most `Cd + floor(80/Td) + Co + floor(80/To)` orders. Choose them so that
this is at most `S`.

| | With D5 (`S` = 20) | Without (`S` = 12) |
|---|---|---|
| Demo bucket | capacity 7, one token per 14 min: 7 + 5 = 12 | capacity 6, one per 20 min: 6 + 4 = 10 |
| Own-wallet bucket, counted over 100 min | capacity 4, one per 30 min: 4 + 3 = 7 | capacity 1, one per 60 min: 1 + 1 = 2 |
| Sum, must be ≤ `S` | 19 | 12 |
| Demo runs: burst, then per hour, per day | 7, 4, 109 | 6, 3, 78 |

**Changed on 25 December 2026.** Before, own-wallet orders had capacity 2 and one token per 60 minutes, and two visitors who
only looked closed `/pay` for up to an hour. Now an own-wallet order gives its token and its place back, once, when the
watcher's complete scan is past its last allowed height and no payment that could release it was seen (about 16 minutes), or when
the desk had no dollars for it or never made its quote. A reservation that failed is not such a case: it can still be mined.
A bucket refills behind the tokens that are out, so a returned token goes only up to the capacity **less the orders that still
have theirs**. Together they are then never more than one capacity plus what refills while a token is away, which is why this
bucket is counted over 80 + 20 minutes. The tests let visitors who never pay hold all places for hours before buyers come. A failed run whose
reservation may still be mined is not counted as out; its token stays away until the last height is past. If Zcash
is slower than that, the limit of the contract still holds, and a release over it waits for the next clock hour.

A bucket, not a daily counter: a burst can empty it, but a visitor who arrives later waits at most 14 minutes for
a live slot instead of until midnight.

A start request has three outcomes: **admitted** (it takes a token and one of the running places), **queued**
(no token or no place; it holds a queue position while its page keeps polling) or **refused** as `full`. A token
is taken at admission, not at the request.

Other limits, all enforced in `cr-api` (the Vercel firewall rule is only the outer wall):

| Limit | Value | Reason |
|---|---|---|
| Demo runs between "admitted" and "payment mined" | 3 at a time | 8 spendable notes; one reservation at a time takes about 15 s; three runs start within 45 s |
| Queue | 3 waiting; beyond that `full` | With an empty bucket position 3 waits 42 minutes; more is not a queue any more |
| Own-wallet orders that can still be paid | 4 at a time | Each holds one of 20 open slots for up to 30 minutes; about four more can be past their last height and wait for their expiry; the demo path keeps 12 |
| Per visitor (salted hash of the IP address; a /64 for IPv6. The salt is deleted after midnight UTC and the hash with it; a visitor with a run still open keeps yesterday's until it is over) | 1 active run; 3 demo runs and 3 own-wallet orders a day; 120 API requests a minute | A judge may want to run it twice and show a colleague |
| A queued visitor who stops polling for 30 s | loses the place | No dead entries |
| A reserved demo run whose browser does not call `pay` within 120 s | `ABANDONED`; the lock expires after 30 minutes | Costs one `reserve` and one `expire` |
| Amounts | demo 30,000 to 60,000 zat; own 20,000 to 300,000 zat | Minimum covers the gas given away; maximum stays under `maxOrder` |

Queue time shown to the visitor: the later of "next token" and "expected end of the run that frees a slot"
(admission time + 150 s), rounded up to half a minute, with the word "about".

If a release is refused with `RateLimited` anyway (for example after `S` was lowered), the watcher already waits
for the next clock hour **[g1]**; the run becomes `RELEASE_QUEUED` with `releaseAt` (section 8).

### 7.3 Cost of one order (0.1 gwei)

| | tBNB | Test ZEC | cUSDCMock |
|---|---|---|---|
| Demo run, released | 0.0000668 + 0.0000580 + 0.0002 = **0.0003248** | 30,000 to 60,000 zat to the desk (comes back with a sweep) + 2,000 fee (gone) | 0.1863 to 0.3726, mean 0.2795, gone to the visitor |
| Own-wallet order, released | 0.0003248 | the visitor's | up to 2 |
| Abandoned or unpaid | 0.0000668 + 0.0000163 = 0.0000831 | 0 | 0 (returns at expiry) |

### 7.4 Daily budget and refill rules

Worst case per day with D5: 109 demo + 52 own-wallet orders, all released. Unpaid own-wallet orders come on top: 0.0000831 tBNB each, three a day per visitor network, and since tokens come back about 350 a day in all, if some 117 networks take turns. That is 0.029 tBNB, 0.023 of it from the reserver, which starts with 0.03: the alarm comes first, then the floor pauses the desk.

| Resource | Worst day | Normal day (30 runs) | Start with | Alarm (owner acts) | Floor (status `paused`) | Refill |
|---|---|---|---|---|---|---|
| Reserver tBNB | 161 × 0.0000668 = 0.0108 | 0.002 | 0.03 | < 0.010 | < 0.0007 (10 reservations) | anyone can send tBNB to the address |
| Settler tBNB | 161 × 0.0000580 = 0.0093 | 0.002 | 0.03 | < 0.010 | < 0.0012 (20 releases: every open order can still be released) | same |
| Desk tBNB for drips | 161 × 0.0002 = 0.0322 | 0.006 | 0.09 | < 0.030 | < 0.002 (10 drips) | same (`receive()`) |
| **tBNB in all** | **0.052** | 0.010 | **0.15** | | | Expect 0.25 for 26 normal days; a worst-case week is 0.37 |
| Inventory (cUSDCMock) | 109 × 0.3726 + 52 × 2 = 144.6 | 8.4 | 499.6 | estimate < 150 | estimate < 4, or one `NO_INVENTORY` | owner mints, wraps, deposits (cold key; the mint is open) |
| Payer test ZEC | 109 × 62,000 = 6.76 M zat, of which 0.22 M is fees | 1.41 M zat | 10 M zat | spendable < 4 M zat | spendable < 0.5 M zat, or no note ≥ 62,000 | owner sweeps the desk's received ZEC back (cold key), or one faucet claim = 12.5 M zat |

The server cannot decrypt the desk's free inventory (only the owner can). It keeps an estimate: the figure in
`config.json` when it was last set, minus the payouts of orders reserved since, plus those expired. The truth
check is the reserver's decryption of each lock: a zero means the desk is empty, the status turns `paused` and the
alarm fires. The visitor in that run sees the honest outcome of section 8 and has paid nothing.

Without D5 the worst day is 78 + 25 orders at 0.0006248 = 0.064 tBNB: lower capacity for more money.

### 7.5 Payer notes

A payment spends one note and gets its change back as a new note that is spendable after 1 confirmation (51 s
median **[g1]**). So the wallet needs at least as many notes as runs can pay within a minute. Keep 8.

- After the float arrives, and after every refill: one transaction to the payer's own address with 8 equal
  outputs (the driver's `send` takes several outputs **[g1]**). The split of G0 took 52 s to confirm **[g1]**.
- Split again when fewer than 5 notes of at least 62,000 zat are spendable, and only while no run is between
  "admitted" and "payment mined" and the queue is empty. While a split confirms, new runs wait in the queue.
- `cr-payer` builds and broadcasts one payment at a time (a mutex over build and broadcast, a few seconds); waiting
  to be mined is concurrent. This closes the G1 finding that two concurrent `pay()` calls pay twice.

---

## 8. Abuse and failure table

"Money" means test assets. In every row the rule is: the page says what is true, and names where the money is.

| Event | What the visitor sees | What happens to the money |
|---|---|---|
| **Bots** start runs from many addresses | Others see "Live runs are full right now. Next free slot in about mm:ss" and the recorded run | Bounded per day by 7.2: at most 0.047 tBNB, 44.7 cUSDCMock given away, 0.24 M zat of fees. The ZEC itself lands in the desk's wallet and is swept back |
| A bot names a stranger's address as recipient | – | The stranger gets test tokens and a public mark "funded by this desk". Accepted on testnet; stated in the README |
| **Tab closed** before the browser's check (demo) | On return within the session: the run continues. Otherwise nothing | No ZEC paid. The lock returns after 30 minutes; cost 0.0000831 tBNB |
| Tab closed after `pay` (demo) | A reload in the same tab resumes with the keys. The link `/run/id` elsewhere shows the public view | The release completes. If the session is gone, the balance sits at an address nobody can use |
| Tab closed on `/pay` after paying | Returning: status from the server, receipt decrypted with the stored checker key | The release goes to the visitor's own address regardless |
| **Server restarts** during reservation | The step takes longer; no error unless it exceeds the limit (10.1), then "The reservation did not complete. Nothing was paid. Start again" (does not count against the visitor's limit) | The outbox resends the same signed transaction or finds it mined **[g1]** T-W12. A reservation left in `RESERVE_SENT` for 10 minutes with no receipt and a consumed nonce is closed as failed (H3) |
| **BNB Chain does not confirm the reservation** for a minute after it was sent | "The desk has sent the reservation, but BNB Chain testnet has not confirmed it yet. Nothing was paid, and nothing will be until your browser has checked the lock." | Nothing paid. The outbox goes on with it, 10 minutes at most while the chain answers |
| Restart between `pay` accepted and broadcast | "Paying…" continues after the restart | The job is in `payer.db`; the payer rebroadcasts the same signed transaction or builds one, once **[g1]** R3 |
| Restart while confirmations are counted, or between `settle` signed and mined | The tape pauses, then continues | One release, from the outbox and the database **[g1]** e4 |
| **The Zcash server goes away just as the payment is sent** | "Paying…", then "We cannot see new Zcash blocks right now. The desk goes on as soon as it can; your dollars stay locked for you". Not "Your payment is sent", also when the payer answers `unknown` after 15 minutes. Then the run goes on by itself | Signed, perhaps not sent. Once the server answers, the payer sends the **same** transaction again, at most once per block, as long as 12 blocks of the pay window are left by the server's height; its note stays taken meanwhile. A payment mined up to the last allowed block is released as usual. Otherwise the next row |
| The payer cannot be sure whether a payment left, and too few blocks remain | "This run was not paid: the payment could not be sent in time. Nothing was lost. Start again" | Nothing paid, or (if it does get mined late) classified `LATE` and listed for the owner; in a demo both sides are ours |
| **Public Zcash server down** before payment | Status `paused`: "the public Zcash testnet server is not answering" | Nothing paid |
| Zcash server down after payment | "Your payment is sent. We cannot see new Zcash blocks right now. The desk releases as soon as it can; your dollars stay locked for you" | The watcher never expires an order while its scan is incomplete **[g1]** 9.6; release after recovery, also after the lock's stated time |
| **Zama relayer down** before the lock check | "Your browser could not decrypt the lock (Zama's testnet relayer is not answering). Nothing was paid." Retry button for 60 s, then the run is abandoned | Nothing paid. New runs pause: the server cannot encrypt either |
| Relayer down after payment | "Released on BNB Chain (link). The decryption service is not answering, so your browser cannot show the number yet." Retry button | The release is a normal transaction and does not need the relayer. The balance is there |
| **Zcash reorganisation** within 3 confirmations | The tape strikes the block through: "That block was replaced. Counting again from the new one" | The count restarts; a vanished payment becomes `ORPHANED`, and `LATE` if it returns too late **[g1]** T-W11, synthetic only |
| **A payment with the order's number is seen and never mined** (anybody can send one) | On `/pay`: "A payment for this order was seen on Zcash. It is in no block yet", whose it may be, and the request below it (4.1). If nothing else comes, the order is over | Locked until 100 blocks after the last allowed one, about 40 minutes, then back to the desk (10.1) |
| Deeper reorganisation after the release | Nothing | The desk's loss, at most one payout; found by the re-check at 100 confirmations and reported |
| BNB Chain reorganisation | Nothing: every step waits for 20 blocks. That an order is settled or expired, or a payment used, also counts only from a final block | – |
| **Payer wallet empty** | Status `paused`: "our test wallet is out of test ZEC". `/pay` still works | Nothing at risk |
| Reserver without gas | Status `paused` for both paths | Nothing at risk |
| Settler without gas, orders paid | "Paid and confirmed. The release is delayed by a problem on our side. Your dollars stay locked for you." Alarm to the owner | Locked for the recipient; no order is expired by the watcher once paid **[g1]**; released when anyone tops the address up |
| Desk has no tBNB for the drip | "Your dollars arrived. The desk had no gas left to add, so this address cannot send yet" | Tokens delivered; `DripFailed` on chain |
| **Inventory empty** | "The desk cannot fill this order right now. Your browser saw a lock of 0 and did not pay." | Nothing paid. Status `paused`, alarm |
| **Paid order hits the hourly limit** | "Paid and confirmed. The desk's on-chain release limit for this hour is used up. It is a safety limit against a stolen key. Release at hh:00 UTC, in mm:ss." A countdown; the lens and links stay live | Locked for the recipient. `settle` has no deadline; the watcher sends it in the first minute of the next hour |
| Recipient blocked by the token after the quote | "The token's administrator has blocked this address; the release cannot go through" | Locked; needs the owner by hand (DESIGN section 10, point 4) |
| **The token moves less than was locked** (`UNDERPAID`) | "The release went through, but it moved less than the quoted amount. This run failed. The fault is the desk's, and its owner is told." The run ends `FAILED` with the problem `underpaid` and counts in none of the site's figures. Whoever has the link to an own order sees only that it stopped | What was moved is at the address; the difference is owed by hand. Alarm row |
| **The browser contradicts the desk** about the payment or the release | "Your browser does not confirm what the desk says about this run: {reason}." with "Try again" | Whatever the chain shows; the page names no result as proven |
| **The public Zcash server is silent for the browser** after the release | "Not checked: {reason}. What this slip says about the payment on Zcash is the word of the desk." with "Try again" | Nothing: the release is done |
| Machine lost | Recorded mode: "The live desk is not answering" | Orders in flight wait for a restore from backup and a new settler (5.5) |
| Forwarder secret leaked | – | Someone can call the API directly and fake visitor addresses; the global buckets still hold. Rotate the secret |
| Stolen hot keys, or the machine taken over | – | At most 40 cUSDCMock per clock hour until `setRoles` (7.1); the payer's float (10 M zat of test ZEC); the gas on the two role addresses. The desk's received ZEC and the unreserved inventory beyond the rate are out of reach: their keys are not on the machine. The watcher signs a release only for a payment that its own wallet has, so writing to `desk.db` is not enough. But who controls `cr-api` holds the reserver and the quote signer, and can lock much for little ZEC and really pay it: then all three roles have to be changed, not the settler alone |

---

## 9. Tests and definition of done

### 9.1 Service hardening (from the G1 review; vitest, fakes, plus the simulated chain)

| Id | Rule | Test |
|---|---|---|
| H1 | Reservations are serialised: any number of concurrent requests, one open reserver transaction at a time, FIFO, none fails because another is open | 10 concurrent `reserve` calls on the simulated chain: 10 orders `RESERVED`, 10 transactions, nonces in order |
| H2 | A reserver transaction that is neither mined nor replaceable does not block the rest for more than 60 s: it is re-sent at a higher gas price with the same nonce | A fake chain that drops the first broadcast |
| H3 | `RESERVE_SENT` ends: receipt → `RESERVED` or `NO_INVENTORY`; reverted or nonce consumed by another transaction → `RESERVE_FAILED`; no receipt and no decision after 10 minutes → alarm, order parked, queue continues | Three fixtures |
| H4 | The payer pays an order once under concurrency | 5 concurrent jobs for one order → one transaction; 5 for five orders with 5 notes → five transactions, built one at a time |
| H5 | The browser's taker refuses a quote that differs from the request or from the pinned values (6.5), one test per field | `web` unit tests with a lying API |
| H6 | No await on a network call in a run loop without a timeout; a stalled wallet process or RPC is detected and the unit restarts (5.5) | Fake that never answers; the liveness file goes stale; the doctor restarts it |
| H7 | Admission (7.2): bucket arithmetic, queue order, per-visitor limits, floors turn the status to `paused`, limits derived from on-chain values | Table-driven, with a fake clock, for `S` = 12 and `S` = 20 |

### 9.2 API and browser

| Id | Test |
|---|---|
| T-A1 | Every endpoint of 6.1 against the simulated chain and a fake wallet: happy path, each refusal, idempotent repeats of both POSTs |
| T-A2 | A public view never contains an amount, quote, salt, memo or, for own-wallet runs, payment or opening (property test over generated runs) |
| T-A3 | Kill `cr-api` after every database write of a run (as T-W12 does for the watcher): the run reaches the same end, one reservation, at most one payment |
| T-H4 | Forwarder: wrong MAC, stale time, path not on the list → 404; pinned certificate accepted, any other refused; back end down → 503 in under 9 s and the page enters recorded mode. Run once on Vercel itself |
| T-B1 | Playwright at 360 × 740 and 1280 × 800 against the mock API: the whole slip, every state of section 8, recorded mode, no horizontal scroll, the stamp links |
| T-B2 | Playwright against the live site, one real run: a page-made key decrypts the lock and the balance; the stranger key is refused; the optional transfer succeeds from the drip alone |
| T-B3 | Recorded mode with the back end switched off: all checks of 2.4 pass from the browser; one check fails when the stored file is altered in any single field |
| T-B4 | Headers of 6.6 present on every page; no CSP violation in the console during a full run; the landing page's first load contains no FHE code |
| T-B5 | **A real phone, private tab, mobile data** (owner): one full run on iOS Safari or Android Chrome, times noted; the other platform if a device is at hand |
| T-O1 | Linux tests of 5.4, both steps, with numbers |
| T-O2 | Log hygiene: plant key-shaped, seed-shaped and IP-shaped values, run, grep the journal and the Vercel log |
| T-O3 | Reboot the machine with a run in flight: units come back, the run completes or ends truthfully |

### 9.3 The 24-hour soak

On the hosted system, through the public site, with a headless client that uses the same `web/lib` code as the
page: one demo run every 40 minutes for 24 hours (36 runs; about 0.012 tBNB and 1.7 M zat, the zat recoverable).
During it, on purpose: restart `cr-watcher` while a payment has 1 confirmation; restart `cr-api` between
reservation and `pay`; reboot the machine once; block `testnet.zec.rocks` at the firewall for 5 minutes with a
payment in flight; one own-wallet order paid from the laptop's wallet. In the last hour, sent on the machine with
the forwarder's key: 14 simultaneous starts from 14 visitor addresses, then one more start every 20 s until the
bucket is empty.

Pass, all of:

- at least 34 of 36 runs end `SETTLED` with the browser-side checks green; every other run ends in a state of
  section 8 whose words were true, with its money where the table says;
- zero double payments, zero double releases, zero rows in `pnpm exceptions` that the script did not cause;
- `pnpm verify` passes on every released run's receipt;
- of the 14 simultaneous starts 3 are admitted, 3 queued and 8 answered `full`; all 6 complete; the starts that
  follow stop being admitted when the tenth token is spent and resume with the next token; no release is refused
  with `RateLimited`;
- resident memory of each process at the end within 20% of its value after the first hour; disk growth under
  100 MB; no unit restarted except by the script;
- the uptime monitor shows no gap except the planned reboot; every planned fault produced its Telegram message;
- the journal contains none of the planted patterns of T-O2.

### 9.4 Definition of done for G2

1. `pnpm typecheck`, `pnpm test`, `pnpm test:network`, `pnpm test:sim` pass, including H1 to H7 and T-A1 to T-A3;
   the web package's unit and Playwright suites pass (T-B1, T-B3, T-B4).
2. T-O1 recorded for the container and for the machine.
3. The cut-over of 5.6 is done; `contracts/deployments/97.json` shows the new limits and roles with their
   transactions; the laptop's live commands refuse to run.
4. The site is public at a stable address. From a browser that has never seen it, with no wallet: one click, a
   released run, decrypted balance, optional transfer, receipt downloaded, `pnpm verify` passes on it. Recorded on
   a desktop (T-B2) **and on a real phone (T-B5)**.
5. With the back end stopped, the same browser gets recorded mode within 5 s, labelled as recorded on every
   screen, and "Verify it yourself" passes (T-B3).
6. `/pay` completes one order to an address of the owner's own wallet, paid from a wallet that is not the server's.
7. The 24-hour soak passes (9.3). Its start, end, faults and results are in `docs/PROGRESS.md`.
8. Section 3.3 and 3.4 are on the site word for word, with the numbers that match the on-chain limits; the
   zec-desk credit is on `/`.
9. The Noir decision of 4.2 is recorded with its evidence, whichever way it went.
10. T-O2 passes; no key, seed, viewing key or `K_desk` is in the repo, the web bundle (key scanner in the build,
    as in `../stipend`) or any log. The one published demo checker key is listed by name in the README.
11. A fresh read-only reviewer has passed the milestone (`AGENTS.md`).

---

## 10. Work packages

Two implementers, **A** (back end and operations) and **B** (web). No file is written by both. Start only after
the G1 re-review has passed and the agent now editing `services/` and `scripts/` has finished.

| Owner | Directories and files |
|---|---|
| A | `services/**`, `scripts/**`, `zwallet/**`, `deploy/**` (new), `protocol/**` (new), `contracts/deployments/97.json`, root `package.json`, `pnpm-workspace.yaml`, `pnpm-lock.yaml`, `tsconfig.json`, `vitest.config.ts`, `docs/PROGRESS.md` |
| B | `web/**` (new), except `web/public/recorded/run.json`, which A's script writes and B never edits by hand |

B needs a new dependency → B asks A; only A changes a manifest or the lockfile. The web's dependencies are fixed
in package 0: `next` 16.5.3, `react` and `react-dom` 19.3.1, `tailwindcss` and `@tailwindcss/postcss` 4.3.5,
`@playwright/test` 1.66.0 (the set that runs in `../stipend` on the owner's Vercel account **[stipend]**), `uqr`
0.1.3, `@zama-fhe/sdk` 3.9.2, `viem` 2.58.13.

| # | Day | A | B |
|---|---|---|---|
| 0 | 23 Dec | **Shared code first.** Workspace with `protocol/` and `web/`; move quote, nullifier, constants, ABI and the lightwalletd reader into `protocol/` with no Node-only import in the shared part (HMAC from `@noble/hashes`, random bytes from WebCrypto) and re-export from their old paths so no test changes; write `protocol/api.ts` from 6.1. Start the container test of 5.4 in the background | Scaffold `web/`, the headers of 6.6, the slip, stamps, bars and the "View as" control with fixture data; `/recorded` from a fixture made of the real G1 run e1 (no key yet); mock API in `web/mock/` from 6.1 |
| 1 | 24 Dec | H1 to H4, H6; `cr-payer` with its job table and checks; note splitting | Live run page against the mock: all states of sections 2 and 8, exact words of section 3; `web/lib/taker.ts` with H5 |
| 2 | 25 Dec | `cr-api`: endpoints, run table, events, admission H7, status; T-A1 to T-A3. Owner creates the machine; A runs 5.4 step 2 | Browser FHE: decrypt lock and balance, stranger refusal, optional transfer; `/pay` with link, QR and fields; forwarder and `/api/zcash/*` |
| 3 | 26 Dec | `deploy/`: units, install and push scripts, doctor, backups, alerts; new owner actions `set-limits`, `set-roles`, `sweep-zec`; the watcher's `startHeight`; cut-over 5.6 with the owner | Deploy to Vercel; T-H4 on Vercel; `/status`; first hosted run with A; T-B2 |
| 4 | 27 Dec | `scripts/record-run.ts` (writes `web/public/recorded/run.json` from one hosted run made with the public demo checker key); soak client; **start the soak**. Noir test with the owner | Recorded mode on the real file, T-B3; accessibility and 360 px pass; phone checklist for the owner. Package N only if Noir passed |
| 5 | 28 Dec | Soak ends; fix; T-O2, T-O3 | Fix; T-B4, T-B5 with the owner |
| 6 | 29 Dec | Independent review; fixes; re-review | same |

**Package N (optional, B, half a day, only after a passed Noir test):** `@rhea-finance/zcash-wallet-adapter`
0.2.13 from its `/noir-wallet` and `/core` entry points; button on `/pay`; unit test with a fake provider; one
real payment by the owner.

**Stretch, in this order, only when everything above is done:** connect an EVM wallet to decrypt the
recipient's balance (built on 28 December as `/balance`, 4.3); the "last 20 runs" list with median times on `/`; a random extra delay per release to blur
the timing link.

**Cut first, in this order, if time runs short:**

1. Package N and all stretch items.
2. The optional "send 0.05 onward" step in the browser. Then "gas included" is shown by the tBNB balance and by
   the G1 evidence of a spend, and the words say so.
3. The queue: a full system answers "full, next slot in about mm:ss" with no "hold my place".
4. The QR code on `/pay` (link and fields stay).
5. `/status` as a page (the JSON endpoint and the alerts stay).
6. The split payer process: `cr-payer` runs inside `cr-api`'s unit, with the same checks. Write the weaker
   separation into the README.

**Never cut:** the browser's own checks before payment; recorded mode with its label and its browser-side
verification; the admission limits; sections 3.3 and 3.4 on the site; alerts; the soak; the phone run.

### 10.1 As built by column A, packages 0 to 2, and where it differs from the text above

**Layout.** `protocol/` (shared, browser-safe; `./lightwalletd` is the one Node-only entry), `services/src/api/` (`admission` arithmetic,
`store` tables, `progress` facts to state and events, `view`, `service`, `http`, `relayer`), `services/src/payer/` (`service`, `socket`),
`services/src/core/loop.ts`, and the processes `services/src/cli/{api,payer,watcher}.ts`, each started with `--config <file>`.

| Text above | Built | Why |
|---|---|---|
| Package 0: a workspace with `web/` | No workspace. `web/` depends on `file:../protocol` | A root workspace file makes `pnpm install` inside `web/` install the root and leave `web/` empty |
| 6.1 `status` | Two more fields: `own: { mode, reason, nextSlotAt }`, because `/pay` goes on when only the payer is empty; `recent: { finished, medianSeconds, runs }` for `/status`. `budget.hourLeft` and `dayLeft` are the demo runs the bucket can still admit in the next hour and day. 503 until the chain was read once | |
| 6.1 `POST /runs` | An own-wallet order is never queued: without a token or a place it gets `429 { scope: "global", retryAt }`. The body of 409 carries `retryAt` too. The view in the answer is the public one, because this call shows no secret. The same `clientRunId` with other terms: 400 | The queue of 7.2 is for the one-button run |
| 6.1 `pay`, `leave` | Wrong or no secret: 404. Not in the right state: 409 | |
| 6.1 `POST /runs`, 429 | With `scope: "visitor"` also `why: "open"` (one of this network's runs is not over) or `"day"`; without `why`: too many requests | The page said "used up today's 3" to somebody whose first run was still open |
| 6.1 `RunView.received` | Payments that arrived for an own-wallet order and cannot release it, with amount and transaction. Only with the run secret, like `signedQuote` | The visitor has to be told which payment it was |
| 8, a payment too small or too late | Neither ends an order: it stays `RESERVED` with the problem until an exact payment up to the last allowed block arrives (`judge` in `matching.ts`), or it is `EXPIRED`. The page says so, says that nobody has to pay again, and names no further payment when fewer than 4 blocks or 5 minutes are left | |
| 6.1 `RunView` | Problem and event codes also `left`, `expired`, `payment_short`, `payment_late`, `underpaid`. `reserve.block` and `settle.block` are `"0"` until mined. Of an own-wallet order a stranger gets no event about the payment, so numbers in `events` can be missing (26 December: see below) | A block height leads to the payment |
| 7.2 derivation | For any `S`: own capacity 4 (one per 30 min) from `S` = 16, 1 (one per 60) from 5, else 0; of the room that is left three fifths are capacity and the rest refill. Gives the two columns of the table | `S` is read from the chain every 10 s |
| 8, a reservation is given up after 90 s | After 120 s, and 30 s more for each run that was reserving at admission. Counted from admission. One reservation is sent at a time; of the runs that are ready the one whose limit ends first is next. That is the order of admission, except that a later run with fewer before it can have the earlier limit; the other one then has the time for that. One that never gets ready holds up nobody. 30 s of the 120 are for a run that took its turn while this one was not ready. A run is never ended while its own transaction is the open one: the outbox decides about that (final, or given up after 10 minutes), and 90 s are left after it to read the lock. A reservation that is signed after the limit is not sent | The turn used to go to whoever had finished encrypting first, while the limit followed admission. A run admitted first and served last had 90 s for four turns of 25 s, ended `FAILED` while it was being reserved, and its dollars stayed locked for 30 minutes |
| 8, the browser gives a reservation up after 90 s | After 90 s without an answer from the desk. While the desk answers it decides; the browser stops only after 20 minutes, which is past everything the desk may take | The desk allows more than 90 s, and ends the run itself |
| 7.2 the salt is deleted | `cr-api` then also empties the database's log file (`desk.db-wal`), where older copies of the rows stay, and does so once at its start. It does not wait for the watcher: when that one is reading or writing, the next pass tries again | Salt and hash were deleted from the table, but their bytes stayed in the log |
| 6.1 `status.reason` when paused | Also when `cr-watcher` has not come to the end of a pass for 60 s, or has not reported for so long. The reason names what fails: BNB Chain, the public Zcash server, the desk's wallet, or that part of the desk itself | Its passes could all fail while it reported a complete scan; new runs were admitted that nobody would have released |
| 7.2 abandoned after 120 s | Counted from the final reservation | |
| 7.4 floors | Reserver 7,000,000 gas, settler 12,000,000 gas, desk ten drips, at the gas price and drip of the moment. With today's drip the desk's floor is 0.005 tBNB | |
| 7.5 split while the queue is empty | Also when no usable note is left, whatever waits | Nobody could begin otherwise |
| 5.1 payer job | `cr-payer` also refuses a last block more than 62 blocks away, and new jobs until its wallet is scanned (503) | |
| H3 | A parked reservation is not forgotten: see `docs/DESIGN.md` 9.6 | It can be mined later and would lock inventory |
| 6.1 `/zcash/tx`, `/zcash/tip` | Each question may use two connections: the kept one, and a new one when the first fails or is silent for 3 s. Whichever answers first counts. 9 s in all, below the browser's 10 s | One of six calls of the first live run failed on a slow first connection |
| 5.3 `cr-api` | At most 200 connections; headers within 4 s, the whole request within 5 s | A slow sender must not hold places |
| 6.1 a stranger's view of an own-wallet order (26 December 2026) | Until the release is on BNB Chain a stranger sees only the reservation: `state` stays `RESERVED`, and `seq`, `events`, `settle`, `releaseAt` and `problem` say nothing about a payment. `seq` is that of the last event the viewer may see. Tested with two orders side by side, one paid and one not | The moment at which a payment appears leads to it on Zcash |
| 6.1 the same, what is left | After the release the gaps in the numbers show how many events were hidden, not when. Whether an order was paid shows at the end of its pay window, because an unpaid one gives its place back then: `nextSlotAt` moves at that time, which is the same for every order. Until then `nextSlotAt` and `retryAt` count a paid own-wallet order as if it were unpaid and can be too early. One rare case still shows there: when the token refuses the recipient after the payment, the run is over at once and both times move | Holding a place until the lock's expiry would hide this too and close `/pay` for longer |
| 6.1 `POST /runs`, 400 | Also for a recipient or checker the desk can never serve: its own addresses and the token's. Asked before a token is taken. Every quote that is refused later counts as one of the visitor's three | Such runs took a token of everybody and none of the visitor's |
| 7.2 a payment that is never mined (26 December 2026) | From 100 blocks after the last allowed height, with a complete scan, a payment in no block is not waited for any more and the order expires. Before it does, the watcher asks the public Zcash server about that transaction: no answer means wait, and one mined in time is an alarm, not an expiry. The token of such an order is not returned; its place is | It could only be `LATE` by then. It used to hold the order, and a place, for ever |
| 5.1 `cr-api` encrypts on a thread of its own | `bsc/encrypt-thread.ts`: one thread, one encryption at a time, 120 s each. It gets the reserver's address and never its key. One that dies or hangs is replaced, and only the call it had fails | Three orders that began together kept `cr-api` silent for 19 s |
| 6.2 a paid run without a visible payment | `NOT_PAID` is decided with the watcher's own rule (`judge`) over all recorded payments, and only from a height up to which the watcher has judged everything | After a long outage of the chain a paid run could end `NOT_PAID` and be released later |
| H6 | Each process touches `<alive>` at most every 10 s, after a pass; 90 s without counts as stale (`isStale`). `cr-watcher` also touches it when a question to the Zcash server or to BNB Chain inside a pass has ended, with or without an answer: each takes at most 52 s, but a pass can have several. What is asked beside the passes (the wallet guard, the receipts) does not count. One question that never ends still leaves the file to grow old. The restart itself belongs to `cr-doctor` (package 3) | |

**Between the processes.** The watcher writes one row, `meta.watcher` (time, the height up to which every payment was judged, when a pass last came to its end and what the last one failed at, hourly limit, orders it cannot release and why); `cr-api` reads it.
**A pass costs what is open, not what ever was.** The first pass of a process judges every order. After that the watcher judges open orders, those that were open one pass ago and
those with a changed payment, picked by SQL with indexes. 2,400 settled orders: 88 ms a pass before, 0.2 ms now.
A run that is `SETTLED` waits for the final `settle`, not for the settler's own decryption of the receipt, so a relayer outage does not hold it up.

**Config of `cr-api`:** `chain, rpcUrl, desk, lightwalletd, keys, db, payerSocket, payTo, inventory { free, at }, listen { host, port }, forwarderKey,
tls { key, cert }, alive`. `inventory` is the owner's figure from `pnpm desk:owner` with its time in milliseconds (`pnpm local` reads it itself); one `NO_INVENTORY` after that time
pauses the desk until the figure is set again. **Config of `cr-payer`:** `wallet, db, socket, lightwalletd, payTo, alive`.

### 10.2 Everything on one machine: `pnpm local`

`scripts/local.ts` starts `cr-watcher`, `cr-payer`, `cr-api` and a production build of the website, all on 127.0.0.1, joined as in 5.3: TLS with the one
pinned certificate, and a mark on every request. Key and certificate are made at each start. Configuration, logs and secrets are in
`../cipherramp-local/g2/<name>/`, never in the repo. A program that ends by itself is started again, at most five times in ten minutes. Ctrl-C stops
all. It refuses to start when a process has one of the wallets or databases open (`lsof`), or the port is taken.

| | `--chain sim` | `--chain live` |
|---|---|---|
| BNB Chain | an Anvil fork of chain 97 with a desk, keys and inventory of its own; one block a second | chain 97, the project's desk |
| Zama | cleartext variants of the host contracts, for the services and for the browser. Access lists are checked; there is no relayer, no key network and no ciphertext | the testnet relayer and key network |
| Zcash | `sim/zcash.ts`: made-up blocks and payments, over the same gRPC calls and the same wallet lines (`sim/zwallet.ts`) | `testnet.zec.rocks` and the two wallets |
| Website | a build of its own, `.next-sim`, marked LOCAL SIMULATION on every page; `check-build.mjs` refuses that mark in the site's build | the site's build, checked |
| Databases | new each time | `g1/live/desk.db` and `payer.db`, because they hold which payments were used and what was sent |

Live mode prints desk, limits, gas, free inventory and the checks of `preflight.ts`, and starts only with `--yes-live`. All visitors of a local website are one visitor
to `cr-api` (the forwarder knows addresses only on Vercel): one open run, 3 one-button runs and 3 orders a day.

`pnpm e2e:joined` in `web/` drives the simulated system with a real browser.

---

## 11. Riskiest assumptions, cheapest tests

| # | Assumption | Cheapest test | If it fails |
|---|---|---|---|
| 1 | The wallet library builds on Linux and behaves there as on macOS for 26 days against one public server, from a data-centre address | 5.4 step 1 today, free; step 2 in the first hour of the machine | Back end on the owner's Mac behind the same forwarder |
| 2 | FHE encryption on 2 shared vCPUs is fast enough for the reservation step | Three encryptions on the machine (5.4 step 2) | Pre-encrypted amounts (5.4), or the next larger plan |
| 3 | User decryption works on a phone browser | T-B5 as soon as the lock check exists (25 Dec) | The page offers "continue with the desk's own check", labelled as weaker, and says which browser failed |
| 4 | A Vercel function can reach the machine with a pinned certificate | T-H4 on 25 Dec with a hello endpoint | A domain and a public certificate |
| 5 | The public Zcash server and Zama's testnet stay up through 22 Jan | Cannot be tested. Recorded mode is the answer | – |
| 6 | Noir Wallet works on testnet with a custom node | 4.2, owner, 15 minutes | No button; say what was tried |

---

## Appendix A. What I ran on 22 Dec 2026

- **Browser probe** (`design-g2/probe/`): a static page built with the repo's own Vite and `@zama-fhe/sdk` 3.9.2
  `web()`, a key from `generatePrivateKey()`, served from `127.0.0.1` twice: with no special headers, and with
  the CSP and the two isolation headers of 6.6. Chromium 156. Results: construction 2 to 3 ms; decrypting the
  lock handle of G1 order e1 with the page's key was refused in 1.06 s and 1.22 s with `NotEntitledError`, after
  8 reads of chain 97 and no call to the relayer; with the strict headers `crossOriginIsolated` was true, the
  first encryption for the token took 13.6 s and the second 4.2 s, with requests to the relayer, the key bucket
  and the Sepolia RPC, and no CSP violation. No transaction was sent. No positive decryption was possible: no
  key of mine has rights on any handle.
- **Node memory** (`design-g2/probe/rss.mjs`): three encryptions with a throwaway key: 17.4 s, 3.75 s, 3.67 s;
  resident memory 116 MB after imports, 381 MB peak, 400 MB maximum for the process; 11 cores.
- **Cross-origin headers** with `curl` and an `Origin` header: relayer GET and preflights on three paths; key
  bucket (public key 33 kB, reference string 4,571,368 bytes); four RPC endpoints; lightwalletd at
  `testnet.zec.rocks` (preflight 404, no CORS header, a gRPC-web POST answered with `content-type:
  application/grpc`; the reply decodes to tip 4,771,978).
- **Explorers:** `testnet.zecblock.com/tx/<e1 payment>` shows "CONFIRMED", "SHIELDED", block 4,771,907 and no
  amount (fetched as a page; its detail pane had not loaded). `testnet.bscscan.com` refused `curl` (403), so its
  pages were not read by me today.
- **Noir's testnet endpoint:** HTTP 503 again. **Valar faucet status:** ready, 0.125 per IP per day, 7,363 test
  ZEC left.
- **Provider pages:** Hetzner Cloud (overview, regular-performance, cost-optimized), DigitalOcean droplets, AWS
  Lightsail pricing, Fly.io pricing, Vercel function limits (Hobby: 300 s, 2 GB), BNB Chain testnet faucet, ZIP-321.
- **Registry:** `uqr` 0.1.3 MIT; `qrcode-generator` 2.0.4 MIT; adapter 0.2.13 (depends on `qrcode`,
  `@walletconnect/sign-client`, `@rhea-finance/crosschain-sdk`); `@zama-fhe/sdk` latest 3.10.0 (not used).
- **This machine:** arm64; Docker through Colima, linux/aarch64, 2 CPUs, 4 GB; Rust 1.99.0 for macOS only.

One side effect: a first build attempt created an empty folder `node_modules/.vite-temp` in the repo; I removed it.
Nothing else in the repo was touched except this file.

## Appendix B. Not verified

- Building or running `zwallet` on any Linux; FHE timings on a small machine; 24-hour behaviour of anything.
- A successful user decryption in a browser by me today (refusal path and encryption only); any phone browser.
- A Vercel function reaching an IP address with a pinned certificate; `node:http2` to lightwalletd from a Vercel
  function.
- Noir Wallet on testnet; whether any phone wallet can pay a ZIP-321 request on the current testnet.
- How long an FHE input proof stays valid; rate limits of Zama's relayer and of the public Zcash server.
- Hetzner's sign-up for this owner; the euro to dollar rate; whether VAT applies; Lightsail's free-tier terms
  (its FAQ page returned 404); Vultr and Oracle prices (403).
- What BscScan shows for a confidential transfer today (expected from G1: an event with a handle and no amount).
- The exact text of the G1 reviewer's "two stalls"; H6 and the liveness check answer the class, not the two cases
  by name. The implementer must read the review's full findings before starting H6.
