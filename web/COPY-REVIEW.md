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
- `Paying with Noir Wallet: set it up first`, closed, on the form for everybody: five steps for version 2.3.0 (`../docs/PROGRESS.md`). Done on 24 December 2026: Testnet Mode, the server `https://zcash-testnet.chainsafe.dev` (the wallet's own testnet server answered 503), Resync Zcash, waiting for test ZEC. The side panel: Retry instead of Confirm was seen with it on, and Confirm with it off, on 24 and 25 December 2026.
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
- Noir Wallet (`components/noir.tsx`), only where the extension is installed (four real orders were paid with it from 25 to 28 December 2026): `Pay with Noir Wallet` · `Look at Noir Wallet…` · `The wallet asks twice: to connect, and to send. It then shows this page your addresses; the page sends them nowhere.` The page looks at the start of the shielded address, to know the network. The adapter keeps the addresses in memory and asks the wallet for them and its public key again when its accounts change; nothing is stored.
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
- `This browser then forgets the checker key and cannot read the receipt any more. If you have paid, the release still goes to the address you entered.` with `Remove it`, `Keep it`

## 8. Pay with it (demo, optional), and Using this balance (`/pay`)

- `Optional. Pay 0.05 cUSDCMock from your new address to a payee. One transaction, paid with the gas that just arrived. The payee is a second address made in this tab, so that you can read its side too.` with `Pay 0.05, encrypted`
- `Your browser encrypts the amount. This can take half a minute; the first time it loads several MB.` (measured: 15 s with the download) · `Signed and sent. Waiting until BNB Chain has made it final…` · `Final. Your browser decrypts both sides…` · `Paid. This address never held BNB before this run, and it paid its own gas.`
- `Who sees this payment`: `You, the payer`: `0.05 paid, {left} left. Decrypted here, by your key.` · `The payee`: `0.05 received. Decrypted here, by its key. That key cannot read the payer’s balance.` · `The desk`: `That your address paid someone. The amount and the new balance are ciphertexts to it.` · `Anyone`: `Payer, payee, time and gas. On the chain the amount is {handle}.` with `Try to read the amount as a stranger`
- `This demo always pays 0.05, so here you could guess it; the chain does not show it. The payee, {address}, is a second address made in this tab. Stipend, our other testnet project, takes the same token.` (Stipend’s contract on chain 97 is built with this token’s address)
- When it did not work: the table in `docs/DESIGN-G2.md` 3.6. Own reasons after `Not paid:`: `the gas that arrived does not cover this payment at the current gas price`, `the amount was not encrypted within two minutes, because Zama’s testnet or your connection is slow`.
- After a reload the arrival is what the order paid: `… Your browser read this in the receipt on BNB Chain, with the checker key made here.` The balance is smaller by then.
- Recorded: `The new address pays 0.05 cUSDCMock from its balance to a payee. One transaction, paid with the gas that just arrived.` · `The payer` · `Decrypted when recorded, by its key, which was thrown away.`
- `/pay`: `The dollars are at your address now, with 0.0002 tBNB for gas. This page has no key for that address, so it cannot show or move them.` · `Your wallet may not show them: an ERC-7984 balance is a ciphertext. To read or send them, an app asks your wallet to sign.` · `To see such a payment without code, use the one-button run: its last step pays someone.`

## 9. Recorded run

- `A recorded real run` · `A real payment on Zcash testnet and a real release on BNB Chain testnet, made through this site, with the times written down then. The visitor was a program of ours that runs this site’s own code. The links are real.` It is a run of `scripts/record-run.ts`.
- `A new wallet, {address}, made for this run.` · `Decrypted when recorded. Your browser can do it again below: this order’s checker key is public on purpose.` · `Decrypted when recorded, by its key, which was thrown away. What was released to it your browser can decrypt again below.`
- `Your browser reads chain 97 through a public server, now, and compares it with the recorded file. Then it asks Zama’s network to decrypt the two amounts with the key below. A browser cannot ask a Zcash server, so this site asks a public one for you. Nothing comes from the desk’s machine.`
- `Holds`, `Does not hold`, `Not checked`, for: `The desk signed this quote` · `The dollars were locked for this address by that transaction` · `The order on chain equals the quote, and it was released` · `The release names exactly this Zcash payment` · `That Zcash payment is in the recorded block, deep enough` · `The locked and the paid amount are the quoted one, decrypted now with the published key` · `The new address then paid someone, with the gas it was given` (when the recorded run has that step) · `A key made just now is refused`
- `Now: {check}…` · `The first time this loads Zama’s code.`
- From the design, 2.4: `This order’s checker key is public on purpose, so that you can decrypt it. It reads the two amounts of this one order, and no money of ours is on its address. For a real order only the payer has it.` · Under it: `Published demo checker key {key} of address {address}`
- `Not checked here: what the shielded payment carried and to whom, which only the desk’s viewing key can show, and the step times, which the desk and our recording program wrote down{, and the amount of the last payment}.` (the last words when the recorded run has that payment)
- `No wallet and no ZEC needed. About 3 minutes. Our test wallet pays; your browser checks every step and decrypts the result. You buy from “the desk”: our server and a contract on BNB Chain. It sells Zama’s confidential test dollars at a fixed demo rate.` (front page; until 25 December 2026 it said "holds the only key to the result", but the desk knows the amount too).
- `Recorded run only` (status line of the front page). The line "No wallet and no ZEC needed. About 3 minutes…" is left out above a replay, where it would be untrue.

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
