# Sentences that are not from the design

Everything the site says that `../docs/DESIGN-G2.md` does not give word for word, with the place it appears and the fact
that makes it true. For the reviewer: is each one true, in every state in which it is shown? Sections 3.2, 3.3 and 3.4
are not repeated here; `test/words.test.ts` compares them with the design.

`{…}` is a value of the run. "Demo" is the one-button run, "own" an order of `/pay`.

## 1. Refused quote or order

`Your browser refused this quote: {reasons}. Nothing was paid.` and `Your browser refused this order: {reasons}. Nothing was paid.`
Slip, last block (`lib/slip.ts`). True because the browser asks for the payment, or shows the payment request, only after
all checks. The reasons (`lib/taker.ts`), several joined by `;`:

| Reason | Check |
|---|---|
| the quote has no valid {field} | form of the answer |
| the quote is for another desk | desk address |
| the quote pays another address than this order asked for | recipient |
| the quote names another checker key than the one made here | checker |
| the quote asks for another amount of ZEC | zatoshi |
| the quote asks to pay another Zcash address than the desk’s | payTo |
| the memo names another order | memo |
| the quote waits for too few confirmations | minConf |
| the payout is not the one of the published rate | payout |
| the quote pays in another token than the desk holds | token, read from the contract |
| the gas is not the amount the desk gives | gas, read from the contract |
| the payout is over the desk’s limit | maxOrder, read from the contract |
| the quote is not signed by the desk | signer, read from the contract |
| the quote leaves {n} Zcash blocks to pay in | fewer than 12 or more than 60 |
| the lock would last {n} minutes | under 20 minutes or over 2 hours |
| the reservation transaction failed / is not on chain / is not final yet | receipt |
| the order on chain is {status}; has another recipient / checker / gas amount; ends at another time; was made for another quote | `getOrder` |
| the order has no lock; the lock is 0; the locked amount is not the quoted one | decryption |

`Your browser cannot check the quote yet ({reasons}). Nothing was paid. It keeps trying.` · `Your browser could not finish its checks ({reasons}). Nothing was paid.`
Slip. A public server did not answer.

## 2. Runs that end early

| Sentence | When |
|---|---|
| This run was given up: your browser did not ask for the payment in time. Nothing was paid. The lock returns to the desk when its time is over. | `ABANDONED` |
| This run was given up before it began. Nothing was paid. | problem `left` |
| The desk cannot fill this order right now. Nothing was paid. | `NO_INVENTORY` before the browser saw the 0 itself |
| This order expired without a release. The lock went back to the desk. | `EXPIRED`, demo |
| This order is over: the desk saw no payment for it in a block in time, and the lock went back to the desk. A payment that comes now is not released and not refunded automatically. | `EXPIRED`, own |
| This order is over. What arrived for it could not release it, and the lock went back to the desk. Nothing is refunded automatically, and a payment that comes now is not released either. | `EXPIRED`, own, after a payment that was too small or too late |
| This run stopped because of a problem on the desk’s side. | `FAILED` with no other reason |
| The desk has sent the reservation, but BNB Chain testnet has not confirmed it yet. Nothing was paid, and nothing will be until your browser has checked the lock. | a minute after `reserve_sent` without `reserve_final` |
| The desk did not accept the request to pay. Nothing was paid. | `POST /pay` refused, demo |
| Your browser does not confirm the result: {reason}. | released, but amount, token or order differ |
| Your browser does not confirm what the desk says about this run: {reason}. | the payment or the release is not what the desk said (`lib/run-session.ts`, `checkProof`). Comes before the sentence above when both are true |
| Not checked: {reason}. What this slip says about the payment on Zcash is the word of the desk. | a public server did not answer, or is behind; button `Try again` |
| The release went through, but it moved less than the quoted amount. This run failed. The fault is the desk’s, and its owner is told. | problem `underpaid`. "Told": the watcher writes an alarm row, and `cr-doctor` sends it |

Reasons of the last: `that transaction did not release this order`, `the order pays another token`, `the released amount is not the quoted one`, `the balance is not the quoted amount`.

Reasons of a contradiction: `the release on BNB Chain names another Zcash payment` · `Zcash has that transaction in block {n}, not where the desk says` · `Zcash has another block {n} than the desk names` ·
`that transaction is in no Zcash block` · `the desk names no block for that transaction` · `the desk names a pool that is not shielded` · `the named transaction on BNB Chain did not release this order` ·
`the named transaction on BNB Chain did not lock this order`.
Reasons of "Not checked": `a public server of BNB Chain is not answering or is behind` · `the public Zcash server is not answering` · `the public Zcash server is behind` ·
`the desk has not named the payment` · `the desk has not shown which payment the release names`.

**On stamps and in "What Zcash shows the world"**: `the desk says` on a stamp until this browser has read the fact itself · `So says the desk. Once it is in a block, your browser looks it up itself.` ·
`So says the desk. Your browser has not found the transaction itself yet.` · `So says the desk. Your browser does not confirm it.` (the check ended with a contradiction) · `Your browser found this transaction in block {n}, through a public Zcash server.` (this site asks it, not the desk) ·
`Which order it pays for is the desk’s word, until this browser has checked the release.` After the sentence before, until the whole check has passed. PAID and 3 OF 3 become full stamps only then too ·
`The release names exactly the Zcash payment above: your browser computed its number from the payment and found it in the receipt on BNB Chain.` Only after the whole check has passed.

**Something arrived that cannot release the order** (`lib/slip.ts`, `unfitting`). The order stays `RESERVED`; the rule is `judge` in
`../services/src/desk/matching.ts`: a payment that is too small never counts and payments are not added up; one exact payment up to the last allowed
block still releases. Three sentences: what arrived (`A payment of {zec} test ZEC arrived; the quote asks for {zec}.` · `What arrived is smaller than the
quoted amount. Payments are not added up.` · `Your payment was mined after the last allowed block.`), then `It cannot release this order, and it is not refunded
automatically.`, then one of:

| Sentence | When |
|---|---|
| The order itself is still open: one new payment of the full amount, with the same memo, mined up to block {N}, would still release it. You do not have to pay again. | too little arrived, at least 4 blocks and 5 minutes are left |
| Too little time is left for another payment. Do not pay this order again. | less is left |
| No other payment can release it any more. Do not pay this order again. | a payment was too late: every later one is too |
| Your browser cannot tell how much time is left. Do not pay this order again unless it can. | the height is not known |
| The live desk is not answering. Do not pay this order again now. · The desk cannot see new Zcash blocks right now. Do not pay this order again now. | |

On `/run/{id}`, seen by others: `The desk could not fill this order. Nothing was paid.` · `This run was not paid: the payment could not be sent in time.` ·
`This run was given up before the payment.` · `This order expired without a release.` · `This run stopped because of a problem.` ·
`You see the public view of this run. The amounts are only shown in the tab that made it.`

## 3. Queue

`Your place in the queue: {n}. Your run starts in about {mm:ss}.` · `Keep this page open: a place is given up after 30 seconds without a sign of life.` · buttons `Leave the queue`, `Hold my place`.
Slip. The 30 seconds are section 7.2 of the design; a hidden tab asks every 10 seconds.

## 4. The stranger

`A key made just now asks for the value…` · `Refused after {n} s. The key made just now is not on the access list of this value on BNB Chain, so the request ended before Zama’s network was asked.` ·
`The value was readable. It should not have been.` · `No answer from a public server. That is not a refusal; try again.`
Lock block. "Refused" is shown only for the SDK's `NotEntitledError`; it comes from the access list on BNB Chain.

## 5. Lost connection

| Sentence | Where |
|---|---|
| The live desk is not answering. This page keeps asking. | slip, after two calls without an answer |
| The desk does not know this run. | slip, the API answers 404 |
| The desk does not know this order any more. Your browser can still look for its release on BNB Chain. | slip, own, 404. The browser then reads the order from the contract itself |
| Your browser cannot read the lock again right now, so it does not show the payment request. | slip, own, after a reload |
| Released on BNB Chain. Your browser cannot read the receipt yet: a public server is not answering. | slip, own |

## 6. /pay, the form

- `You pay testnet ZEC from your own shielded wallet. The encrypted dollars go to any BNB Chain address you name. Your browser checks the lock before it shows you what to pay.`
- `Yours, a hardware wallet’s or a friend’s. What is released there cannot be called back.`
- `From 0.0002 to 0.003.` · `{zec} test ZEC → {usd} cUSDCMock` · `Fixed demo rate: 621 per ZEC. {gas} tBNB for gas comes with it.` The last part is untrue when the desk has no gas left; the slip then says so (section 8 of the design).
- `Paying with Noir Wallet: set it up first`, closed, on the form for everybody: four steps (`../docs/PROGRESS.md`). Since 29 December 2026 they leave the server on Auto, which paid an order that day with version 2.3.1, and name the other server only for when the balance stays unavailable. Done on 24 December 2026 with version 2.3.0: Testnet Mode, the server `https://zcash-testnet.chainsafe.dev` (the wallet's own testnet server answered 503), Resync Zcash, waiting for test ZEC. The side panel: Retry instead of Confirm was seen with it on, and Confirm with it off, on 24 and 25 December 2026.
- `Lock the dollars and show me what to pay` · `Nothing is paid by this button.`
- Errors: `Enter an address.` · `That looks like a Zcash address. This field takes a BNB Chain address, 0x and 40 characters.` · `A BNB Chain address is 0x and 40 characters from 0 to 9 and a to f.` ·
  `The capital letters of this address do not match its checksum. Copy it again.` · `Nobody could spend from this address. Enter one of your own.` (zero address, desk, token) ·
  `Enter an amount.` · `Write the amount as a number with a point, like 0.0005.` · `The smallest amount is 0.0002 test ZEC.` · `The largest amount is 0.003 test ZEC.`
- No order possible: `The desk is full right now. Next free slot in about {mm:ss}.` · `Orders are paused: {reason}.` · `This network has used up its 3 orders for today.` ·
  `This network has an order or a run that is not over. The next one can start when it is, by {hh:mm} UTC at the latest.` · `This network asks the desk too often. Wait a minute.` ·
 
  `The desk did not accept this order. Check the address and the amount.` · `The live desk is not answering. No order was started.`

## 7. /pay, the slip

- `This order pays {address}, the address you entered. Its key is never asked for.`
- `Pay before Zcash block {N} ({n} blocks left, about {m} minutes).` The design has "about 15 minutes"; here it is counted at 25 seconds a block.
- `Open in a Zcash wallet` · `The same request as a QR code. Your wallet must be on Zcash testnet.` · `Command for zingo-cli`
- Noir Wallet (`components/noir.tsx`), only where the extension is installed (eight real orders were paid with it from 25 to 31 December 2026): `Pay with Noir Wallet` · `Look at Noir Wallet…` · `The wallet asks twice: to connect, and to send. It then shows this page your addresses; the page sends them nowhere.` The page looks at the start of the shielded address, to know the network. The adapter keeps the addresses in memory and asks the wallet for them and its public key again when its accounts change; nothing is stored.
  `Fewer than 10 blocks are left. That can be too few for the wallet’s two questions, so the button for Noir Wallet is gone.`
  Answers to a click that sent nothing, all from before the wallet got the payment or after it said no: `You declined in Noir Wallet. Nothing was sent.` · `Noir Wallet is not on Zcash testnet. Turn on Testnet Mode under Settings, Developer Settings. Nothing was sent.` · `When the wallet was connected, this order could not be paid safely any more: too few blocks were left, a payment for it had been seen, or the height or the desk could not be read. This click sent nothing.` · `Noir Wallet still shows an earlier request of this site. Decline it there, then try again. This click sent nothing.` · `This order was handed to the wallet from another tab, or removed there, or this browser could not note it down. This click sent nothing.` · `Noir Wallet could not do this: {why}. This click sent nothing.`
  Instead of the request, once the wallet got the payment: `Noir Wallet says it sent your payment. Do not pay again. The desk usually sees a payment within a minute or two. If the wallet shows another request of this order, decline it.` · `Transaction, as the wallet names it: {txid}`, or
  `Your payment was handed to Noir Wallet.` with nothing, `Its answer: {why}.` or `This page does not know what became of it.`; then `Approve it there before Zcash block {N}: {n} blocks left, about {m} minutes.` (`If the wallet still shows the request, approve it there before …` when this page is not waiting for the answer), and under 10 blocks or when the page would not ask for the payment `If the wallet still shows the request, decline it. A payment approved now may come too late, and is then not refunded automatically.`; then `Look under Activity in the wallet before you pay again: the payment may have been sent.` · `The wallet sent nothing: offer the button again` · closed: `The payment request again, if the wallet did not send it`
  After that button: `This order was handed to Noir Wallet before. If the wallet still shows that request, decline it. Approve only one: a second payment is not refunded.`
- `The current Zcash height comes through this site from a public Zcash server, because a browser cannot ask one directly. Your dollars stay locked for you until {hh:mm} UTC. You can close this page after you have paid.`
- `Looking up how much time is left to pay…` for the moment until the first Zcash height arrives (before 25 December 2026 that moment said "Do not pay now"). For screen readers: `Locked and checked. Looking up how much time is left to pay.` A note about a payment already handed to Noir Wallet leaves out the advice to approve or decline until the height is known.
- `Do not pay now.` with one of: `Too little time is left for a payment to be mined before the last allowed block. If nothing was paid, the lock goes back to the desk by itself.` (under 4 blocks, or under 5 minutes of the lock) ·
  `Your browser cannot see the current Zcash height, so it cannot tell how much time is left. It keeps asking.` · `The live desk is not answering. This page keeps asking.`
  `The desk cannot see new Zcash blocks right now. This page keeps asking.` · after a payment that cannot release: `Too little time is left for another payment to be mined …`
  Then, when nothing arrived yet: `If you have paid already, leave this order in your browser: the release does not need this page.`
- `The desk cannot see new Zcash blocks right now. Do not pay until it can. If you have paid already, the block your payment is in counts, not the moment the desk sees it.` (`matching.ts`: the height decides)
- While a payment was seen that is in no block (it may be somebody else's): `A payment for this order was seen on Zcash. It is in no block yet.` · `If you have paid, or approved a payment in your wallet, do not pay again. The one that was seen is then most likely yours. A second payment releases nothing and is not refunded automatically.` · `If you have not paid, somebody else sent it. Anybody can send a payment with the number of this order, and it may never get into a block. Then your order is still unpaid.`
  Below it, closed: `The payment request again, only if you have not paid`, without the button for Noir Wallet; or `Do not pay now.` as above, with `If the one that was seen gets into no block in time, the lock goes back to the desk by itself.` For screen readers: `A payment for this order was seen. It is in no block yet. If you have paid, do not pay again.`
- `The payment request again, if you choose to pay the full amount`: closed; it holds the same request.
- `What the desk received`: `Too little` or `Too late`, amount and transaction, as the desk reports them (`received`, only with the run secret) · `This payment cannot release the order, and nothing is refunded automatically.` · `Only you and the desk know what arrived.` (viewed as the public)
- `The desk saw a shielded payment with your order number in its encrypted memo. The quote asks for {zec} test ZEC.` It does not say how much came: the API does not tell.
- `{usd} cUSDCMock released to your address, with {gas} tBNB for gas. Your browser read this in the receipt on BNB Chain, with the checker key made here. The balance itself can only be read by the wallet of that address.`
  "Your address" may be a friend's.
- `The payment request holds the amount and the memo. Only you and the desk have it.` (viewed as the public)
- `This browser keeps the checker key and the quote until you remove them, so you can close the page and come back. Others who have the link see the public view.`
- `This page then forgets the checker key and cannot read the receipt any more. A private receipt link that you made still works. If you have paid, the release still goes to the address you entered.` with `Remove it`, `Keep it`

## 8. Pay with it (demo, optional), and Using this balance (`/pay`)

- `Optional. Pay 0.05 cUSDCMock from your new address to a payee. One transaction, paid with the gas that just arrived. The payee is a second address made in this tab, so that you can read its side too.` with `Pay 0.05, encrypted`
- `Your browser encrypts the amount. This can take half a minute; the first time it loads several MB.` (measured: 15 s with the download) · `Signed and sent. Waiting until BNB Chain has made it final…` · `Final. Your browser decrypts both sides…` · `Paid. This address never held BNB before this run, and it paid its own gas.`
- `Who sees this payment`: `You, the payer`: `0.05 paid, {left} left. Decrypted here, by your key.` · `The payee`: `0.05 received. Decrypted here, by its key. That key cannot read the payer’s balance.` · `The desk`: `That your address paid someone. The amount and the new balance are ciphertexts to it.` · `Anyone`: `Payer, payee, time and gas. On the chain the amount is {handle}.` with `Try to read the amount as a stranger`
- `This demo always pays 0.05, so here you could guess it; the chain does not show it. The payee, {address}, is a second address made in this tab. Stipend, our other testnet project, takes the same token.` (Stipend’s contract on chain 97 is built with this token’s address)
- When it did not work: the table in `docs/DESIGN-G2.md` 3.6. Own reasons after `Not paid:`: `the gas that arrived does not cover this payment at the current gas price`, `the amount was not encrypted within two minutes, because Zama’s testnet or your connection is slow`.
- After a reload the arrival is what the order paid: `… Your browser read this in the receipt on BNB Chain, with the checker key made here.` The balance is smaller by then.
- Recorded: `The new address pays 0.05 cUSDCMock from its balance to a payee. One transaction, paid with the gas that just arrived.` · `The payer` · `Decrypted when recorded, by its key, which was thrown away.`
- `/pay`: `The dollars are at your address now, with 0.0002 tBNB for gas. This page has no key for that address, so it cannot show or move them.` · `Your wallet may not show them: an ERC-7984 balance is a ciphertext. To read or send them, an app asks your wallet to sign.` · `See and use this balance with your wallet` (link to `/balance`) · `There you connect the wallet that holds the address above. To see such a payment without a wallet, use the one-button run: its last step pays someone.`
- `/pay`, released but the receipt cannot be read: only the link and `There you connect the wallet that holds the address above.` The release was checked on chain, so the dollars are there.

## 9. Recorded run

- `A recorded real run` · `A real payment on Zcash testnet and a real release on BNB Chain testnet, made through this site, with the times written down then. The visitor was a program of ours that runs this site’s own code. The links are real.` It is a run of `scripts/record-run.ts`.
- `A new wallet, {address}, made for this run.` · `Decrypted when recorded. Your browser can do it again below: this order’s checker key is public on purpose.` · `Decrypted when recorded, by its key, which was thrown away. What was released to it your browser can decrypt again below.`
- `Your browser reads chain 97 through a public server, now, and compares it with the recorded file. Then it asks Zama’s network to decrypt the two amounts with the key below. A browser cannot ask a Zcash server, so this site asks a public one for you. Nothing comes from the desk’s machine.`
- `Holds`, `Does not hold`, `Not checked`, for: `The desk signed this quote` · `The dollars were locked for this address by that transaction` · `The order on chain equals the quote, and it was released` · `The release names exactly this Zcash payment` · `That Zcash payment is in the recorded block, deep enough` · `The locked and the paid amount are the quoted one, decrypted now with the published key` · `The new address then paid someone, with the gas it was given` (when the recorded run has that step) · `A key made just now is refused`
- `Now: {check}…` · `The first time this loads Zama’s code.`
- From the design, 2.4: `This order’s checker key is public on purpose, so that you can decrypt it. It reads the two amounts of this one order, and no money of ours is on its address. For a real order only the payer has it, and whoever gets a private receipt from the payer.` · `See this order as a private receipt` (link to `/receipt` with the published key) · Under it: `Published demo checker key {key} of address {address}`
- `Not checked here: what the shielded payment carried and to whom (only the payer’s or the desk’s viewing key can show that), and the step times, which the desk and our recording program wrote down{, and the amount of the last payment}. For one other order we published the payer’s viewing key too, so there you can check the ZEC as well, with a command.` (`and the amount of the last payment` when the recorded run has that payment; `one other order` links to the README; until 2 January 2027 it said "only the desk’s viewing key", but the payer's shows it too)
- `No wallet and no ZEC needed. About 3 minutes. Our test wallet pays; your browser checks every step and decrypts the result. The seller, “the desk”, is our server and a contract on BNB Chain. It sells Zama’s confidential test dollars at a fixed demo rate.` (front page; until 25 December 2026 it said "holds the only key to the result", but the desk knows the amount too).
- `Recorded run only` (status line of the front page). The line "No wallet and no ZEC needed. About 3 minutes…" is left out above a replay, where it would be untrue.

- `Pay from Noir Wallet, or let our test wallet show you. Neither blockchain shows the amount.` (front page, since 29 December 2026; the first sentence is left out when no run can start) · links `Pay with Noir Wallet (testnet) →` to `/pay`, where any other testnet wallet that can send a memo works too, and `Check a real payment yourself →` to the checks on `/recorded`. Below, since 2 January 2027: `Watch the video (2:46) ↗` and `See a recorded run, no waiting →`, for whoever does not have three minutes.
- `Live · last run {day, when it is not today, }{time} UTC, released after {n} s · {n} live runs left this hour`. Until 29 December 2026 there was no day, and yesterday's 07:06 read like a time to come.
- The table beside the first button: `The chains show` · `The payer sees` · `ZEC paid`, `Test dollars`, `Received by`, `tBNB for gas` · `A recorded real run on two testnets, {day}. The desk that sells the dollars reads the amounts too. For this order we published them, with its key, so that you can check them.` · `Payment on Zcash`, `Release on BNB Chain`. The numbers are read from the recorded run; what is barred follows the table "Who can see what".
- `Eight more facts, and who sees your IP address` · `Seven more limits: test money at a demo rate, Zama’s network, a stolen key, payments that are not refunded, and others` (labels of what is folded on the front page; the limits open by themselves once a run has begun; on `/pay` and on the page of a run none is folded)

## 10. /status

`Asked by your browser at {time} UTC by its own clock. Everything but the desk’s own report is read from public services.` · `Up`, `No answer`, `Asking` · `Zcash testnet, testnet.zec.rocks (asked by this site)` ·
`live: a run starts at once`, `full: a run waits for a slot` (one button), `full: /pay says when the next order can begin` (orders of /pay), `paused: {reason}` · `gives each order its gas`, `pays for locks`, `pays for releases` · `The desk’s stock of dollars is a ciphertext, so it is not shown here.` ·
`{n} one-button runs finished. The last ones, half of them within {s} s:` (the median is of the runs listed) · `The desk does not report its finished runs now. Every lock and release is on BscScan.`

## 11. Step line on a phone, and what screen readers hear

`Step {n} of 6 {Quote, Lock, Payment, Confirmations {n} of 3, Release, Arrival}` · `Stopped, step {n} of 6` · `Done in {s} s` · `In the queue` · links `Result`, `What now`, `Limits` · `Open all rows`, `Close all rows`.
Heard only: `Locked and checked. Your payment request is ready.` · `Done. The dollars arrived at your address and your browser decrypted the balance.` · `Done. The order was released.` · `Three confirmations. The desk is releasing the order.` and one short sentence for each other step.

## 12. The front page, when no run can start

`This network has a live run that is not over. The next one can start when it is.` · `This network asks the desk too often. Wait a minute.` and the paused line of the design with the
reason the API gave to the click. New reasons of `cr-api`, for a watcher that does not get its work done: `BNB Chain testnet is not answering the desk` · `the public Zcash testnet server is not answering the desk` ·
`the wallet with which the desk sees payments is not answering` · `the part of the desk that watches for payments is not working` · `the part of the desk that watches for payments is not answering`. In the slip of a demo run that is not paid yet: `We cannot see new Zcash blocks right now. The desk goes on as soon as it can; your dollars stay locked for you.`

## 13. Only in the simulation build

`LOCAL SIMULATION: a fork of BNB testnet, a made-up Zcash network, no Zama relayer. Explorer links lead nowhere.` above every page, and `[SIMULATION]` in the title. There the slip's
words about Zama's network and the explorers are not true, which is why the line cannot be closed.

## 14. "Where the dollars can be spent", on the front page (added and shown since 28 December 2026)

Shown only when `web/lib/spent.ts` has an entry; it has two, both runs of 28 December 2026. `web/test/spent.test.ts` compares every entry with its file in `evidence/`.

- `Where the dollars can be spent` · `In apps of other teams that take the same test token. We made these runs ourselves; those teams do not work with CipherRamp.` True because both contracts answer `token()` with the token of the desk (`node scripts/spend-elsewhere.ts --app … --check`), and the helper wallet and the paid address are ours.
- `{app}, by {account on GitHub}. On {day} a brand-new address, with only the dollars and gas of one order, {what it did} Transactions: {links} Record of the run` Brand-new, and only from one order: `pnpm verify:spend` checks that the address had no transaction, no BNB and no such dollars before the release, and that none came from elsewhere. If the node it asks has forgotten those blocks, it says which of these it could not check.
- Conclave: `paid part of its dollars into the treasury of a council of two signers, proposed a payment from it and voted for it, encrypted. The other signer and the address that was paid are ours.` The amounts and the votes are ciphertexts; that there was a vote, and who voted, is public.
- veilline: `opened an account in its pool and deposited part of its dollars there.`
- Links: `council made`, `paid in`, `proposed`, `voted`, `second vote`, `vote closed`, `treasury paid`, `right to read` · `account opened`, `pool allowed`, `deposited`
- `This is a testnet, and anyone can make these test dollars. The runs show that the way works, not that the dollars have a value.` The token lets anyone mint.

## 15. /balance (28 December 2026)

Tried by us once with one real wallet (MetaMask 13.61.1, 28 December 2026), otherwise with a stand-in, so nothing on the page names a wallet that it works with. In every page's footer: `Your balance`.

- Title `Your encrypted balance` · `See the dollars that an order released to your address, and send them on, with your own wallet.`
- `This is a testnet. Anyone can make these test dollars, and they have no value. That a transfer was made, when, who sent it and who received it is public on BNB Chain. Only the amounts of these dollars are encrypted.` The token lets anyone mint; `ConfidentialTransfer` names both sides in plain text and the amount as a handle.
- `Looking for a wallet in this browser…` · `No wallet was found in this browser.` `This page needs a wallet extension for BNB Chain that holds the address your dollars were released to. Install it or turn it on in this browser, then reload the page.` No button is shown then. Under it, since 29 December 2026: `Example, not your balance` · `On 28 December 2026 we used this page with a real browser wallet, on an address that one order had paid.` · `Received 0.1242 cUSDCMock` · `Sent on 0.05` · `Left 0.0742` · `The release`, `The transfer` · `Open the two transactions: they show who, when and to whom, but no amount. The amounts here are our word.` Order E of the README; the numbers are those the wallet's owner read then.
- `Connect the very address that received the dollars. Any other address has a balance of its own.` · with two or more: `There is more than one wallet here: choose the one that holds it.` · `Connect {name}` (the name the wallet gives itself, at most 32 letters, digits, spaces and `._()-`, or `Browser wallet`)
- `This page learns your address only after you click. It then sends it to public servers of BNB Chain and to Zama, not to the desk.` True because the page calls the public RPCs and Zama's relayer itself; it asks this site's API nothing. · `Look at your wallet: it may ask which account this page may see…` (a wallet that has allowed this site before does not ask again)
- Declined or no answer: `You declined in your wallet. This page knows none of your addresses.` · `Your wallet still shows an earlier question of this site. Open the wallet and answer it, then try again.` (code -32002) · `The wallet did not connect. Open it, unlock it and try again.` · `The wallet named no account. Unlock it, allow one account for this site and try again.`
- `Wallet {name}` · `Address {address}` · `Network`: `BNB Smart Chain testnet, chain 97` or `another one, chain {n}` · `This page signs and sends only on BNB Smart Chain testnet, chain 97. If your wallet does not know that network yet, it asks whether to add it.` · `Switch to BNB Smart Chain testnet`, then `Look at your wallet…` · `You declined in your wallet. It is still on the other network.` · `Your wallet still shows an earlier question of this site. Open the wallet and answer it.` (code -32002) · `Your wallet is still on the other network. Try again, or choose BNB Smart Chain Testnet in the wallet itself.` (the page asks the wallet for its chain afterwards, whatever it answered)
- `Your wallet will ask you to sign a message. That costs no gas and moves nothing. It lets this tab read what this address may read in this one token, for one day: the balance and the amounts of its transfers. The right is kept in the memory of this tab, and is gone from it with a reload or another account.` Zama's permit names the token's contract and one day, and is not a transaction. It covers every value of that contract that the address may read, not the balance alone, so the page says that.
- The sentence about the signature is there before every click that leads to one, also after a refusal or a failure. It is left out while this tab has the right, because the wallet is not asked then. Buttons: `Show my balance`, `Try again`, `Read it again`, `Reading…` · `Reading BNB Chain, and loading Zama’s code: several MB, unless this browser has it already…` · `Look at your wallet: it asks you to sign a message…` · `Zama’s network decrypts the balance for this tab…`
- `{amount} cUSDCMock and {gas} tBNB for gas. Decrypted for this tab at {time} UTC. On BNB Chain the balance is a ciphertext.`
- `This address has never held this token. There is nothing to decrypt. If you paid for an order, connect the address that you entered for it.` `It has {n} tBNB. If dollars arrive here later and you read it again, your wallet will ask you to sign a message, which costs no gas and moves nothing.` The token's balance handle is zero until the first transfer.
- Not read, each followed by `The balance is not known. That does not mean it is 0.`: `You declined the signature, so nothing was decrypted.` · `Your wallet did not sign. {its words}.` · `The public servers of BNB Chain did not answer.` · `Zama’s network or a public server did not answer.` · `On BNB Chain this address is not on the access list of its balance value, so it was not decrypted.` (only for the SDK's `NotEntitledError`)
- `Send some of it` · `BNB Chain address that receives it` · `Amount in cUSDCMock` · `What is sent cannot be called back.` · `At most {balance}.` · `There is nothing to send.` · `Encrypt and send` · `Your wallet then shows one call of the token {address} with 0 tBNB on chain 97. It does not show the amount in plain numbers, because your browser has encrypted it.` The call holds a handle and a proof.
- The form: `Enter an address.` · `A BNB Chain address is 0x and 40 characters from 0 to 9 and a to f.` · `The capital letters of this address do not match its checksum. Copy it again.` · `Nobody has the zero address. The dollars would be lost.` · `This is the token’s own contract. The dollars would be lost there.` · `This is the desk’s contract. It would not count the dollars as yours.` · `This is the address you send from.` · `Enter an amount.` · `Write the amount as a number with a point, like 0.05.` · `This token has 6 decimals, not more.` · `The amount must be more than 0.` · `That is more than the balance of {balance}.`
- On the way: `Looking whether the balance is still the same…` · `Your browser encrypts the amount. This can take half a minute…` · `Asking BNB Chain what the transfer costs…` · `Look at your wallet: it asks you to confirm the transfer…` · `Your wallet sent it. Waiting until BNB Chain has made it final…` · `Final. That does not say yet how much moved: your browser reads the balance again…`
- Each followed by `Nothing was sent.`, and shown only when the wallet did not get the transfer, or said that it did not send it: `You declined in your wallet.` · `The balance has changed since it was read, and it is now smaller than this amount.` · `There is too little tBNB for the gas. It may need up to {n} tBNB, and this address has {n}.` · `The token would refuse this transfer.` (the estimate reverted) · `The public servers of BNB Chain did not answer.` · `The balance has changed since it was read, and Zama’s network did not answer about the new one.` · `The amount could not be encrypted. Zama’s testnet or your connection may be slow or down.` (no answer within two minutes, or an error) · `Your wallet still shows an earlier question of this site. Open the wallet and answer it, then try again.` · `Your wallet could not do this. {its words}.` · `This browser does not let the page note down that a transfer is under way, and after a reload you could send it twice.` · `The balance has changed since it was read, and to read it again Zama’s network wants a new signature. Show your balance again, then send.` (the permit lasts a day; without a click the page asks for no signature)
- `Sent {n} cUSDCMock to {address}. Your browser read this after the transaction was final, and the balance above with it. Gas: {n} tBNB.` Only when the decrypted amount of the transfer's event equals what was asked. · `Another transfer changed the balance at about the same time.` (the two balances do not differ by that amount)
- `No dollars were sent. The transaction went through, but the token moved an encrypted 0 instead of {n}. That is what it does when the balance is too small.` · `The token moved {n} cUSDCMock, not {n}.` · `The transaction failed on BNB Chain. No dollars moved; the gas was used.`
- `The transaction is final, but how much it moved is not confirmed. The token does not fail when a balance is too small: it moves an encrypted 0. Your browser could not read the new balance. To read it again, your wallet may have to sign once more.` · `Look at your wallet: your right to read has ended, and it asks you to sign that message again.` (only after a click on `Read it again`) · `Not final after three minutes. It may still go through, or you may have replaced it in the wallet.` · `Your wallet gave no clear answer. It said: {its words}. The transfer may have been sent.` · `This page lost track of the transfer. It may have been sent.` (an error of the page itself after the wallet had it; no way to it is known)
- `The transfer is in your wallet. If it still shows the request, confirm or decline it there. If it shows nothing, look under Activity in the wallet, then reload this page. This page does not send it a second time.` · `This tab has handed a transfer to your wallet before. The page does not know what became of it.` · `Look under Activity in your wallet before you send anything again. If the wallet still shows the request and you do not want it any more, decline it.` or, when the transaction is known, `Look at this transaction before you send anything again, here or under Activity in your wallet.` · `Look for it again`, `Read it again`, `I have looked in my wallet`
- `The account or the network of your wallet changed, so what this page had read is gone from it.` · `The account or the network of your wallet changed. The transfer was stopped before your wallet got it: nothing was sent.` · `The wallet is no longer connected, so what this page had read is gone from it.` · `The wallet is no longer connected. The transfer was stopped before your wallet got it: nothing was sent.` · `Disconnect here` (this page forgets; the wallet keeps its own list of sites)

## 16. Private receipt (29 December 2026)

In every page's footer: `Private receipt`.

On the slip of a finished order, in the browser that made it, once it has read what the order paid:

- `Make a private receipt link` · then `Whoever has this link can read what this order paid. No wallet is needed. Without it, the public still sees a ciphertext.` · `Copy the link` · `Open it ↗` · `Copied.` · `Your browser did not allow the copy. The link is selected: copy it by hand.`
- `It holds the checker key of this one order. That key reads the amount locked and the amount paid, and can move nothing. You cannot take the link back, so send it only to people who may know the amount.` The contract allows the checker `locked` and `paid`; the address has no tokens and no role.

On `/receipt`:

- Without a link: `On BNB Chain everybody sees that an order paid an address, and nobody outside sees how much. Whoever made the order can show it to one person, a bookkeeper or the person who was paid, with one link. It opens that order’s amount and no other.` · `You make it at the end of an order, on its slip: “Make a private receipt link”.` · `Open an example` · `The example is a recorded run of ours, whose key we published.`
- `This link is not complete. A part of it was lost or changed on the way: ask for it again, and copy the whole of it.` (the part behind the "#" has another form)
- On the way: `Looking for a receipt in the link…` · `Your browser reads the order from BNB Chain…` · `Zama’s network decrypts the amount for this tab. The first time, your browser loads several MB of code for it…` · `Read by your browser just now.` (a screen reader hears the amount and the address with it)
- `{amount} cUSDCMock` · `The CipherRamp desk paid this to {address} on BNB Chain testnet, on {day}.` The amount is the order's `paid`: what the token moved. The day is that of the release's block, and is left out when no public server shows it.
- The table: `Anyone sees`, `This link shows` · `Test dollars`, `Received by`, `Released`, `tBNB for gas` · `(not read)` · `The release on BNB Chain ↗` · `Try to read the amount without this link` (then part 4)
- `This link does not work: {why}.` for: `the key in it is not a key` · `the transaction in it did not release this order` · `the desk’s contract has no such order` · `the key in it belongs to another order` · `this order ended without a release, so nobody received anything for it` · `the key in it may not read this amount` (only for the SDK's `NotEntitledError`)
- `The amount could not be read now: {why}. That does not mean that it is 0, or that the link is wrong.` for: `the order is not released yet`, a public server that is behind, or silence · `Try again`
- `An example. This is a recorded run of ours. We published its key, so everybody can open this receipt. It says nothing about who sent it to you.` Shown for every order whose checker is in `PUBLISHED_CHECKERS`.
- `What a receipt shows, and what it does not`: `The chain’s word, not the sender’s. Your browser reads the order from BNB Chain and has Zama’s network decrypt the amount. The link holds no amount, so nobody can write a false one into it.` · `Not who paid. Nor who sent you the link: links can be passed on. Compare the address and the day with what you expect.` · `Not the Zcash payment. That shielded ZEC came first is the desk’s word here. The ZEC amount can be worked out from the fixed demo rate, 621 dollars per ZEC.` · `Nothing else of the receiver’s. It decrypts neither the balance nor another payment. For a new address this amount was the whole balance at that moment.` · `It cannot be taken back. Whoever has the link, or can read the chat it was sent in, can open it for as long as these test networks keep the order.` · `No server gets the key. It stands behind the “#” of the link, which browsers do not send to a website. This page asks public servers of BNB Chain and Zama’s network, not the desk. Your browser keeps the link in its history, and so does the service that syncs it, if you use one.` · `Test money. These dollars have no value.`
