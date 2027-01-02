# CipherRamp

[![CI](https://github.com/kiencx/cipherramp/actions/workflows/ci.yml/badge.svg)](https://github.com/kiencx/cipherramp/actions/workflows/ci.yml)

**Pay shielded ZEC from Noir Wallet. Receive an encrypted dollar balance on any BNB Chain address, gas included.** Neither blockchain
shows the amount, and you check that the dollars are locked for you before you pay.

Runs on two public testnets: Zcash testnet and BNB Smart Chain testnet (chain 97). Test money only.

> **Status, 31 December 2026.** Try it: **https://cipherramp.vercel.app**, one button, about three minutes, no
> wallet needed. Or watch the [video, 2:46](https://youtu.be/93hmcXhT-Vk): one such run, its private receipt, and one order paid from Noir Wallet. The contract is live, and thirty real orders are recorded in this repository, twenty-six of them
> paid and released, eight of these from Noir Wallet, two of them by people outside the project whom we asked and guided. It is a testnet prototype: a test dollar, a fixed demo rate, and a desk you trust for one payment.
> Why testnet: Zama plans its mainnet on BNB Chain for the first quarter of 2027, and on 25 December 2026 listed no encrypted dollar there.

[![The front page: one button starts a real testnet payment, and a table shows what the chains show of one and what its payer sees](docs/img/front.png)](https://cipherramp.vercel.app)

**An example.** You hold ZEC. A designer asks to be paid in dollars on BNB Chain. The routes we know that do this with real money end in a
public token transfer: whoever looks up the designer's address sees how much you paid. Here you pay from Noir Wallet. The designer's address
gets an encrypted balance, and enough BNB to move it. You, the designer and our desk can read the amount. Everyone else sees that the address
was paid, and when. If somebody has to see the amount, a bookkeeper for example, you send a [private receipt](https://cipherramp.vercel.app/receipt), one link that opens this
payment and no other. Zama's key holders could decrypt the amount too, but only by acting together. (Made up to show the use: no customer has paid a designer this way, and today it works with test money only.)

## In short

The first five rows are the [five things this track is judged on](https://www.hackquest.io/hackathons/BNB-Privacy-Hackathon).

| Question | Answer | Where to check |
|---|---|---|
| **Functionality.** Does the whole ZEC flow work? | Yes, on both testnets: signed quote, encrypted lock, shielded payment, three confirmations, release | [Press the button](https://cipherramp.vercel.app), or [check an order without a key](#check-a-real-order-yourself); one of them is open at both ends |
| **Practical ZEC adoption.** What does it give someone who holds ZEC? | They fund or pay any BNB Chain address and the amount stays off both public ledgers | The [shielded payment](https://testnet.zecblock.com/tx/c6cfd9f6d444428bac0cb149aed81701d8a03989ce8562d1a9ed88ced8387fd8) and the [release](https://testnet.bscscan.com/tx/0xfa82f6e4ddf83d972f63d27a245cd9a18be8169f4e47faec48c16506a04179f7) of one order: neither shows it |
| **Value to the BNB Chain ecosystem.** What does it give BNB Chain? | An address that holds confidential dollars and gas, and can use other apps at once without having held BNB before. Shown on testnet, with test dollars that anyone can make | A new address [pays into the treasury](https://testnet.bscscan.com/tx/0x6c2c0fd72f59435c0bfb25402bcaed7d016f37022a8950060f483b83275086f3) of a council in Conclave and [votes](https://testnet.bscscan.com/tx/0x4c4e8c3644c9ae76aab4525c46e9794edcee779d195591b23d7dd1cda242ea37), another [deposits in veilline](https://testnet.bscscan.com/tx/0xd2eac18bd6efcd99c0db90161d3ee2692ec1ed561b889240dcf5e7f89c477173), each with only the gas of its order: [details](#where-the-dollars-can-be-spent) |
| **User experience.** Is it easy, and safe to use? | One button without a wallet. With Noir Wallet, one button fills in address, amount and memo. You decrypt the lock before you pay | [`/pay`](https://cipherramp.vercel.app/pay) |
| **Adoption potential.** Who would use it? | People paid or paying in ZEC who do not want the amount public on BNB Chain. A wallet or shop could connect through a small API; none has yet | [Connect to it](#connect-to-it) |
| What is missing for real money? | Zama's mainnet on BNB Chain, planned for the first quarter of 2027, a confidential dollar issued on it (none is listed yet), and a proof in place of trust in the desk | [Path to production](#path-to-production) |

[Check a real order](#check-a-real-order-yourself) · [What you still have to trust](#what-you-still-have-to-trust) ·
[Measurements](docs/MEASUREMENTS.md) · [Design](docs/DESIGN.md) · [Log of everything that was run](docs/PROGRESS.md),
also before this repository was published on 25 December 2026

## How an order works

1. **Quote.** You name any BNB Chain address. The desk signs a quote: ZEC amount, dollar amount, deadline.
2. **Lock.** The desk locks the encrypted dollar amount for that address on BNB Chain. If it has too little, the lock is an
   encrypted zero.
3. **Check.** Your browser decrypts the lock and compares it with the quote. No ZEC has moved yet.
4. **Pay.** You send shielded ZEC with the order number in the encrypted memo. The one-button demo pays from our test wallet.
5. **Release.** The desk's watcher, which can see but not spend the ZEC, waits for three Zcash confirmations. The contract then
   sends the locked amount and a little BNB for gas.
6. **Use.** The receiving address decrypts its balance and can pay someone confidentially straight away, with the gas that came
   with the dollars. A one-button run can end with such a payment; [the recorded run](https://cipherramp.vercel.app/recorded) does. With your own browser wallet it is [the page `/balance`](https://cipherramp.vercel.app/balance), or [a few lines of code](#use-the-balance-from-your-own-wallet).

<img src="docs/img/noir.png" width="720" alt="Order D: the page has handed the payment to Noir Wallet, which shows amount, recipient, memo and Zcash Testnet before the owner confirms">

<img src="docs/img/pay-with-it.png" width="556" alt="The end of the recorded run: the new address paid 0.05, and what the payer, the payee, the desk and everybody else can see of it">

7. **Show it, if you want to.** The slip can make a [private receipt](https://cipherramp.vercel.app/receipt): one link with the key of this one order. Whoever has it can read
   what the order paid, to which address and on which day, without a wallet. It does not show who paid, and it cannot be taken back. [How it works](docs/DESIGN-G2.md#44-receipt-a-private-receipt-for-one-order).

If nobody pays, the lock goes back to the desk after its deadline. A payment releases at most one order.

| Fact | Public on Zcash | Public on BNB Chain | The desk | You |
|---|---|---|---|---|
| ZEC amount, sender, memo | No | – | Amount and memo; not who sent it, unless it is our own test wallet | Yes |
| Dollar amount | – | No, a ciphertext | Yes | Yes, and whoever you send a private receipt |
| Your address was funded by this desk, and when | – | **Yes** | Yes | Yes |
| Which Zcash payment belongs to which order | Not stated; timing can suggest it | Same | Yes | Yes |

For one-button runs the desk also runs the paying wallet, and publishes which payment belongs to which order, so that
anyone can check them.

## The problem, and other routes

Someone holds shielded ZEC and wants to fund or pay an address on BNB Chain. There are routes that do this with real money
today. Those we know end in an ordinary transfer of USDT or BNB: the amount and the new balance are public forever, and an
address that received only a token also needs BNB before it can move anything. If a public amount is fine for you, use one of them.

| Route | Amount public on Zcash? | Amount public on BNB Chain? | Money | Whom the payer must trust | Does the recipient need gas? |
|---|---|---|---|---|---|
| [Payee Only](https://github.com/duongnq2798/payee-only/blob/6b02cd12/README.md) | [Yes](https://blockchair.com/zcash/transaction/31e3d074dd6d9ec6513cc9759b336784b1d4c5f2ed9a7dc4daeb7d070f2e1c90): the output is transparent, the sender is not shown | [Yes](https://github.com/duongnq2798/payee-only/blob/6b02cd12/README.md?plain=1#L201) | **Real**, mainnet | [NEAR Intents](https://github.com/duongnq2798/payee-only/blob/6b02cd12/README.md?plain=1#L237) for the swap, then [contracts without an owner](https://github.com/duongnq2798/payee-only/blob/6b02cd12/README.md?plain=1#L61) | Not to be paid, [anyone can settle](https://github.com/duongnq2798/payee-only/blob/6b02cd12/README.md?plain=1#L51). To send the USDT on, BNB |
| [Payhatch](https://github.com/promise-paula/payhatch/blob/feedd5f4/README.md) | [Yes](https://blockchair.com/zcash/transaction/192ca4884ecefe0381201a6280e5848d4fedf8d42a21053a5cd1de6e29c1e4e3), in the same way | [Yes](https://github.com/promise-paula/payhatch/blob/feedd5f4/README.md?plain=1#L151) | **Real**, mainnet | [NEAR Intents](https://github.com/promise-paula/payhatch/blob/feedd5f4/README.md?plain=1#L119) for the swap | Not to be paid. To send the USDT on, BNB |
| [Underpass](https://github.com/linoxbt/Underpass/blob/d30cb3d1/README.md) | [Yes](https://blockchair.com/zcash/transaction/143ef9444e042c359d12637469abd510e8adc07f95971c6255e255960713a8b0), in the same way | [Yes](https://github.com/linoxbt/Underpass/blob/d30cb3d1/README.md?plain=1#L152) | **Real**, mainnet | [NEAR Intents](https://github.com/linoxbt/Underpass/blob/d30cb3d1/README.md?plain=1#L136) for the swap; its pool route also uses [0xbow's approval and relayer](https://github.com/linoxbt/Underpass/blob/d30cb3d1/README.md?plain=1#L155) | Not to be paid. It can [pay in BNB](https://github.com/linoxbt/Underpass/blob/d30cb3d1/README.md?plain=1#L140), which is gas; to send USDT on, BNB |
| [Zecline](https://github.com/0xpierre-dev/zecline/blob/6be6ec77/README.md), a change to Noir Wallet, [proposed](https://github.com/NoirWallet/noir-wallet/pull/399) to its team and not part of it on 31 December | Not known to us: its README names no Zcash transaction | [Yes](https://github.com/0xpierre-dev/zecline/blob/6be6ec77/README.md?plain=1#L103) | **Real**, mainnet | [NEAR Intents](https://github.com/0xpierre-dev/zecline/blob/6be6ec77/README.md?plain=1#L82) for the swap | Not to be paid. It can pay in BNB, which is gas; to send USDT on, BNB |
| [Nestegg](https://github.com/sontrh/nestegg/blob/78d8e243/README.md), which mainly saves a part of USDT pay as ZEC; this is [the way back](https://github.com/sontrh/nestegg/blob/78d8e243/README.md?plain=1#L108) | [Yes](https://blockchair.com/zcash/transaction/58299316c5a1687a7bb2b71bd9ca5063749f845be7ce3a2a5c9eb1d46d5b5839), as with Payee Only | [Yes](https://bscscan.com/tx/0x8c4d20ab7f902bef04335f9825c95a78516c105e7dc8babd98f2c269b4dd786a) | **Real**, mainnet | [NEAR Intents](https://github.com/sontrh/nestegg/blob/78d8e243/README.md?plain=1#L108) for the swap | Not to be paid. To send the USDT on, BNB |
| [Zeckout](https://github.com/sidecoo/zeckout/blob/26311b68/README.md), an escrow between a seller and the payer | [No](https://blockchair.com/zcash/transaction/a31be34579ad27e7ab1900cbf9ceb5e57024be319cccc7567d268088b13711ae). Its contract can [keep the ZEC amount masked too](https://github.com/sidecoo/zeckout/blob/26311b68/README.md?plain=1#L134) | [Yes](https://github.com/sidecoo/zeckout/blob/26311b68/README.md?plain=1#L137) | **Real**, mainnet, since 31 December; two orders of 1 USDT that its team [made itself](https://github.com/sidecoo/zeckout/blob/26311b68/README.md?plain=1#L30-L31). Since 1 January visitors can [try it with 0.25 USDT](https://github.com/sidecoo/zeckout/blob/26311b68/README.md?plain=1#L13) | Least of all routes here: if the seller is silent, a [zero-knowledge proof of the payment](https://bscscan.com/tx/0x1d79ccd97e973f3c43cf43aeeacdecde8f6188c7e8f3a033cf70417c31137032) [releases the USDT](https://bscscan.com/tx/0x48eb178ca2f45a3ac362c6d5341e44b48a3c5570e3ca4605dfe4242956aac777). That needs fresh Zcash headers on chain; on 2 January its site said it took no new orders that only a proof can release, but still orders that the seller releases | Not to be paid. It can [pay in BNB](https://github.com/sidecoo/zeckout/blob/26311b68/README.md?plain=1#L35), which is gas; to send USDT on, BNB |
| CipherRamp | [No](https://testnet.zecblock.com/tx/c6cfd9f6d444428bac0cb149aed81701d8a03989ce8562d1a9ed88ced8387fd8) | [No](https://testnet.bscscan.com/tx/0xfa82f6e4ddf83d972f63d27a245cd9a18be8169f4e47faec48c16506a04179f7) | **Test only**, two testnets | [Our desk](#what-you-still-have-to-trust), for the whole payment, and Zama's network for the encryption | No, gas comes with the dollars |

We read the first three on 28 December 2026, Zecline and Nestegg on 31 December 2026, Zeckout on 2 January 2027, and have run none of them. "Yes" on Zcash is what a public
explorer shows of one payment that the project names. **They do today what CipherRamp cannot: deliver real money.** What CipherRamp shows is a hidden amount on both chains, on test networks. [zec-desk](#not-the-first-of-its-kind) hides amounts as well, on Ethereum Sepolia.

CipherRamp ends in a [confidential token](https://docs.zama.org) (ERC-7984) instead. ZEC holders keep the privacy of the
amount when they leave the shielded pool.

**For BNB Chain** every order ends at an address that can transact at once: it holds dollars and gas. Nothing crosses a bridge:
the desk keeps the ZEC and pays from dollars it already has on BNB Chain. The dollars are the ERC-7984 test token in Zama's
registry for this chain, not one of our own, so apps for that token can take them. On 28 December 2026 we did that in two apps of
other teams, Conclave and veilline: [where the dollars can be spent](#where-the-dollars-can-be-spent). **For ZEC** it is a reason to spend from the
shielded pool: pay or fund someone on BNB Chain without telling everyone how much.

## Check a real order yourself

Without installing anything: [the recorded run](https://cipherramp.vercel.app/recorded) has a button that checks its order from
your browser, and the `evidence` job of [our CI](https://github.com/kiencx/cipherramp/actions/workflows/ci.yml) runs the command
below on every live file. On your own machine it needs Node 22.18 or later and pnpm 10.3. No key, no wallet, nothing is sent. It reads the two public testnets.

```bash
pnpm install --frozen-lockfile
```
```bash
pnpm verify evidence/g1-2026-12-22T07-50-50-871Z-e1.json
```

It checks that the reservation on chain equals the signed quote, that the Zcash transaction was mined in time and
confirmed, that the release used the commitment of exactly that payment, that the gas arrived, and that the new address
then made a transfer of its own, which it also does for a website receipt that names one. It ends with a list of what it **cannot** check: amounts are encrypted, and nobody
outside can see that the shielded payment had the right amount, receiver and memo. That needs a viewing key, the payer's or the desk's.

The order of that command in block explorers: [reservation](https://testnet.bscscan.com/tx/0x71bb7d5e7536a62a4b9a34175fc900d8a86bf91cc7dd007ea5538831eadb746b) ·
[shielded payment](https://testnet.zecblock.com/tx/7921b779e0bdc66da8955cf2f743a7ae7ce6b140924e89661fbbce7e5ffc4946) ·
[release](https://testnet.bscscan.com/tx/0x4361821aab13209f9daac59a448100aaa0f49077b05e71e69839babaab8909f4) ·
[the new address spends](https://testnet.bscscan.com/tx/0xa4345aa2e64f8d502a46195fb6bc5331ce8d736269147ab60366820e89eec491)

**One order is open at both ends.** For it we made a Zcash wallet, paid once from it, and published its viewing key together with
the key that reads the dollars. So for this order the same command checks what the others leave closed:

```bash
pnpm verify evidence/g2-2026-12-31T09-52-47Z-hosted-web-own-wallet-open-receipt.json
```

- **The ZEC:** 0.0004 (40,000 zat) to the desk's address, with this order's number as memo. The command checks that the release on BNB
  Chain was made for exactly this payment, computes the Zcash transaction id and the note commitment again from the opened values, and both must be
  the ones on chain. So we could not have shown another amount than the one paid.
- **The dollars:** 0.2484 locked and 0.2484 paid, as quoted, decrypted by Zama's network while you wait.

The code is [one file](services/src/zcash/openNote.ts), tested against Zcash's official Orchard vectors; for the newer Ironwood pool, which
our payments use, this live payment is the test. Our [headless wallet](zwallet), built on zingolib and sharing no code with that file, reads the same from the key.

We made and paid this order for this purpose. It shows that the machinery does what we say, not that anyone uses it, and
[you still trust the desk](#what-you-still-have-to-trust) for your own payment. All other orders stay closed: we know of no wallet for the current Zcash
testnet that exports a proof of a single payment, so a visitor would have to give away their wallet's viewing key.

Eight orders paid from Noir Wallet with the button on `/pay`, from 25 to 31 December 2026. Each has a receipt that `pnpm verify` accepts.
Which wallet paid, and whose it was, is our word: nothing public names it.

| | Shielded payment | Release |
|---|---|---|
| [Order A](evidence/g2-2026-12-25T01-53-04Z-hosted-web-own-wallet-noir-receipt.json) | [`c6cfd9f6…`](https://testnet.zecblock.com/tx/c6cfd9f6d444428bac0cb149aed81701d8a03989ce8562d1a9ed88ced8387fd8) | [`0xfa82f6e4…`](https://testnet.bscscan.com/tx/0xfa82f6e4ddf83d972f63d27a245cd9a18be8169f4e47faec48c16506a04179f7) |
| [Order B](evidence/g2-2026-12-25T02-57-35Z-hosted-web-own-wallet-noir-receipt.json) | [`345f972a…`](https://testnet.zecblock.com/tx/345f972a0638316f45fe3917bdb1610f9039d069ce696bca65fdb184515091c3) | [`0x5781fe47…`](https://testnet.bscscan.com/tx/0x5781fe4735af1e407b5533ae99255afd26eea9bc918ce86df7e335bed81dfc4a) |
| [Order C](evidence/g2-2026-12-26T04-16-52Z-hosted-web-own-wallet-noir-receipt.json) | [`9e4701c5…`](https://testnet.zecblock.com/tx/9e4701c5a66bafaeef445bffedcb2b62d969be741b9a581fe62ad4c3e362dec8) | [`0x252321ce…`](https://testnet.bscscan.com/tx/0x252321ce09d1f69ce40cd65615184653dc05e6c54f29560f00119cd19701dff9) |
| [Order D](evidence/g2-2026-12-28T01-59-12Z-hosted-web-own-wallet-noir-receipt.json), in the picture under “How an order works” | [`63d80207…`](https://testnet.zecblock.com/tx/63d802076b84308c2a1e4bd75d8fe3f1f2ca91dd61ab9454bd1f4141dd42bb78) | [`0x72375757…`](https://testnet.bscscan.com/tx/0x723757579814df448cda1ba0ed5097c8b10ff03ad7125711378730b50b16f4cf) |
| [Order E](evidence/g2-2026-12-28T13-35-36Z-hosted-web-own-wallet-noir-receipt.json), to a MetaMask address that [then sent some of it on](https://testnet.bscscan.com/tx/0x29ce01755829b31b9c3c2e0f6e7098a3ac8cc449ed6561ddc2e67c08f794c532) | [`2dad75e3…`](https://testnet.zecblock.com/tx/2dad75e30fa36c2376ed61698c7a085a3e27d152faeba5ea10a3a45df802da76) | [`0xfc4f0b50…`](https://testnet.bscscan.com/tx/0xfc4f0b5064a3a0df4edc4713e8b5f415801419fb793d07f989ca7dcd60dbcba1) |
| [Order F](evidence/g2-2026-12-29T03-15-14Z-hosted-web-own-wallet-noir-receipt.json), with the wallet's own choice of Zcash server | [`56e51699…`](https://testnet.zecblock.com/tx/56e5169986f3ddab2441523ffd64c9b5f2b7ff83db0501c34d8b00a9a74b3661) | [`0x9f3107eb…`](https://testnet.bscscan.com/tx/0x9f3107eb8c84e8b58f1914f7c741a52f5da704ba2d531b94e9226d907ed15f5c) |
| [Order G](evidence/g2-2026-12-30T16-16-17Z-hosted-web-own-wallet-noir-receipt.json), by a person outside the project, from their own new wallet | [`fcd6a430…`](https://testnet.zecblock.com/tx/fcd6a43045fac74cf1060e106251bc93141fa67e6728c34d6d71ac925fa8bfb1) | [`0xb8e6542c…`](https://testnet.bscscan.com/tx/0xb8e6542c97a9dcab7d8d3600fd2e6a41034f948ae79aa40b15ab7e24419c4b33) |
| [Order H](evidence/g2-2026-12-31T05-59-30Z-hosted-web-own-wallet-noir-receipt.json), by a second person outside the project, from their own new wallet | [`1676fe6a…`](https://testnet.zecblock.com/tx/1676fe6a8b7af7e47cdb7b11148e7c44fcb803f427dac820275e27a62ae4781c) | [`0xe5ad1c08…`](https://testnet.bscscan.com/tx/0xe5ad1c080e252ea18309870e69a636af62d3a6e5bc54495258c8c8b2a7bb621a) |

Contract: [`0x9e1919198FF3810bf88a8aBaee05C949BBaA8eC3`](https://testnet.bscscan.com/address/0x9e1919198FF3810bf88a8aBaee05C949BBaA8eC3),
[source verified on Sourcify](https://repo.sourcify.dev/97/0x9e1919198FF3810bf88a8aBaee05C949BBaA8eC3).

### What was measured

Medians of the orders made by script, on one day and from one laptop: nine for the lock, five of them paid. Ranges, samples, failure cases, and what was left out are in
[docs/MEASUREMENTS.md](docs/MEASUREMENTS.md), which `pnpm measure` writes from the evidence files.

| | |
|---|---|
| Quote to a lock you have checked | 23 s |
| Payment sent to a balance you can decrypt | 146 s, of which 123 s are three Zcash blocks |
| Gas the desk pays per order (`reserve` + `settle`) | 1,248,050, about 0.000125 tBNB at 0.1 gwei |
| Gas the desk sends to the recipient | 0.0002 tBNB (0.0005 in the orders measured) |
| Gas you need | none |

## Where the dollars can be spent

Two brand-new addresses, each with nothing but the dollars and the gas of one CipherRamp order, used an app of another team on BNB
testnet. We made both runs ourselves, on 28 December 2026. Those teams do not work with CipherRamp.

| App | What the new address did | Its gas, of the 0.0002 tBNB that came with the order | Order and record |
|---|---|---|---|
| [Conclave](https://github.com/SannyDermawan/Conclave), by SannyDermawan: a treasury that a council votes on | [Paid 0.15 into the treasury](https://testnet.bscscan.com/tx/0x6c2c0fd72f59435c0bfb25402bcaed7d016f37022a8950060f483b83275086f3), [proposed to pay 0.05 to a third address](https://testnet.bscscan.com/tx/0x14d1601e194116c36dcb7ef4edab399529fdd2f7385f86782546de39be63d5c9), [voted](https://testnet.bscscan.com/tx/0x4c4e8c3644c9ae76aab4525c46e9794edcee779d195591b23d7dd1cda242ea37) and [closed the vote](https://testnet.bscscan.com/tx/0x4518ff69b6fb961d9bf47bc62acd3599637b544cc1363a1a3dc278a7893fb99c). Then [the treasury paid](https://testnet.bscscan.com/tx/0xb9159106f8fe70b96a16c332570857ca325bd63b155e4f3efc1f23f0618533d0) | 0.000171 tBNB, 86% | [release](https://testnet.bscscan.com/tx/0xb52dba1b0b04e6fdfe0ebca2e67c500317efabd3cba0e77994d5d105a5d26048) · [file](evidence/g4-2026-12-28T07-09-26Z-spend-conclave.json) |
| [veilline](https://github.com/PhiBao/veilline), by PhiBao: a pool for confidential dollars | [Opened an account](https://testnet.bscscan.com/tx/0x4e5fd47b6c68343f47818badf2f87cb9b7570d0402298a424f98a5af0632958b), [allowed the pool to take dollars](https://testnet.bscscan.com/tx/0x623c166af9f0d72f9f69e3b6b7a9124f09ca5acb0b81cc56157e665881a28014) and [deposited 0.15](https://testnet.bscscan.com/tx/0xd2eac18bd6efcd99c0db90161d3ee2692ec1ed561b889240dcf5e7f89c477173) | 0.000127 tBNB, 64% | [release](https://testnet.bscscan.com/tx/0x555d66a696de03addbcabcafcede24f1b9c81308cd9bffb134a9f5693b4794c4) · [file](evidence/g4-2026-12-28T07-05-16Z-spend-veilline.json) |

```bash
pnpm verify:spend evidence/g4-2026-12-28T07-09-26Z-spend-conclave.json
```

This checks, without a key, that every transaction succeeded and was sent by whom the file says to the contract it names, that the address
had made no transaction before, and that its BNB came from the order alone. It lists what it cannot check: the amounts above are
encrypted on chain, so they are our word, and if the node has forgotten the old blocks it says so.

What this shows is a way, not a value: anyone can make these test dollars. In Conclave the second signer and the address that was paid are
ours too, and the second signer paid for creating the council, for its own vote and for the payout.

## What you still have to trust

The contract cannot see Zcash. The website says the same, in the same words. The four that matter most come first; that all of this is test
money at a demo rate is number 6, and what Zama's network could do is number 7.

1. **You trust the desk for one payment.** If the desk never releases, that payment is lost: at most 2 test dollars here.
   The lock removes two other risks: a desk with no funds, and a payout smaller than quoted.
2. **The desk sees your order.** Amount, receiving address, the Zcash payment and your IP address. The amount is
   hidden from the public, not from the desk. Zama’s relayer, a public BNB Chain node and the website’s host see your
   IP address as well, next to the addresses your browser asks about.
3. **Timing can pair the two transactions.** The release follows the third Zcash block within seconds, so it comes
   a few minutes after the payment. On a quiet testnet an observer can guess which Zcash transaction paid which order.
   Neither one shows an amount.
4. **In the one-button run our server pays itself.** It is a real shielded payment between two separate wallets, and it
   shows the machinery, not a customer. To be the customer, pay from your own wallet on /pay.

### Seven more limits

5. **Keys made in this tab die with it.** Close the tab and the demo balance is unreachable. It is test money.
6. **Test money, demo rate.** cUSDCMock is Zama’s test token. The rate, 621 per ZEC, is a fixed number, shown and signed
   before payment. Both networks are testnets.
7. **Zama’s network is trusted for the encryption.** Its key holders could decrypt together, and the token’s
   administrator can pause the token, upgrade it and add observers. When the network does not decrypt, no order can
   start: on 24 December 2026 its testnet was out for hours.
8. **One public Zcash server.** The desk, the demo payer and this page read Zcash through testnet.zec.rocks. If it lied, the
   desk could release without being paid; that is the desk’s loss. If it gave too low a height, you could pay your own order
   too late; that is yours.
9. **A stolen desk key is bounded, not harmless.** It could release at most 40 test dollars per clock hour, 80 in any
   60 minutes, until the owner replaces it. In this hosted demo the desk’s three hot keys and the demo payer’s wallet
   are on one machine.
10. **Demo amounts come from a small range.** Every one-button run pays between 0.19 and 0.37 test dollars. An observer
    knows the range, not the number.
11. **Exceptions are handled by hand.** A payment that is too small, too late or sent twice is not refunded automatically. A
    shielded sender has no return address.

More that matters to a careful reader:

- **The payment commitment protects the desk, not you.** Each release records a keyed commitment to one Zcash output, so the
  desk's own software cannot release two orders for one payment. The desk could invent a commitment; it proves nothing to
  anyone else until the desk opens it, as the evidence files do.
- **The token can refuse a transfer.** If its administrator blocks your address after you paid, the release fails, and after
  the deadline the desk can take the lock back. The desk checks the token's block list before it quotes.
- **Four keys are public on purpose.** The first is the demo checker key of address `0x97dB7A2139Be421e328bC1Ce859C782E11D5B413`, in
  [`web/public/recorded/run.json`](web/public/recorded/run.json). With it anyone can decrypt what the site's one recorded order
  locked and paid. It cannot read the payment that the receiving address made afterwards. No money of ours is on that address. The key of the
  recording before it was public too, from 23 to 25 December 2026. The other two belong to
  [the order that is open at both ends](#check-a-real-order-yourself): its checker key, of address `0x56f23ADdb1185D0668Ef5cE2E53D2FA6cBA1e33E`,
  and the viewing key of the Zcash wallet that paid it and nothing else. No money of ours is behind any of them. The website starts no order that names one of these three addresses.
- **Pausing the desk does not stop releases**, so that paid orders still complete. Only replacing the keys stops a thief.
- **Anyone can name anyone's address.** That address then gets test tokens and a public mark that this desk funded it.
- **Two people from outside have paid an order each, because we asked.** On 30 and 31 December 2026 each paid from their own new
  Noir Wallet (2.3.2). They know each other. We guided them, and they had help with the clicks; the second one
  reported confirming the payment in the wallet in person. We know of no payment by a stranger. On the live testnets, the other orders were paid by our own headless wallet and, from 25 to 29 December 2026,
  six by us with Noir Wallet (four with version 2.3.0, two with 2.3.1) and the button on `/pay`, which uses the adapter published by the wallet's team. The button
  shows only where that extension is installed; anybody else gets the address, amount, memo and a standard payment link (ZIP-321).
  Version 2.3.0 needed two settings: Sidebar off, and `https://zcash-testnet.chainsafe.dev` as testnet server, because the
  wallet's own one was down. On 29 December version 2.3.1 paid with its server setting on Auto, in a wallet that had been in use
  since 24 December, and on 30 and 31 December the two new ones did too. Not tried: other versions, other browsers than Chrome, a hardware wallet.
- **One package without a licence:** that adapter (`@rhea-finance/zcash-wallet-adapter`) states none yet. We install it from npm
  and do not copy its source, but the built site serves a small part of it on `/pay`.
- A production desk would ask for a refund address with each quote. This one does not.

## Not the first of its kind

[zec-desk](https://github.com/Himess/zec-desk) (MIT) came before and is stronger on trust. This compares its README, read on
23 December 2026, with what runs here. We have not run zec-desk.

| | zec-desk | CipherRamp |
|---|---|---|
| How the contract learns of the ZEC payment | **Zero-knowledge proof**, against a Zcash header relay on chain | The desk's word; loss limited to one order |
| Amounts on the EVM side | Encrypted (Zama FHEVM) | Encrypted (Zama FHEVM) |
| Price | **Sealed bids** between makers | One desk, a fixed demo rate |
| Directions | **Both**; one purchase of ZEC reported settled | ZEC to dollars only |
| EVM network | Ethereum Sepolia | BNB Smart Chain testnet |
| Before the user pays ZEC | The maker locks its quote | The desk locks its quote; you decrypt the lock and compare |
| What the user needs | An EVM account; orders are opened on chain | A Zcash wallet and any BNB Chain address; no gas |
| Try it | Its README names no hosted site | [cipherramp.vercel.app](https://cipherramp.vercel.app), or one command starts it locally |

The next step for CipherRamp is a proof like theirs, not something we already have. On BNB Chain, [Zeckout](#the-problem-and-other-routes) has one. `settle` is one role in the contract so
that a verifier contract can take it over. zec-desk's proof comes from [Seam](https://github.com/Himess/seam) by the same author.

## Path to production

This is a testnet prototype and has had no external audit. What stands between it and real money:

- **A confidential dollar on BNB Chain mainnet.** Zama [announced its testnet launch on BNB Chain](https://zama.org/post/zama-is-now-multichain-bringing-confidentiality-to-the-bnb-chain-ecosystem)
  on 15 December 2026 and plans mainnet for the first quarter of 2027. Its core contracts are already on chain 56, but on 25 December 2026
  its documentation listed no confidential token there. Until then an encrypted dollar on BNB Chain exists on testnet only, and so does CipherRamp.
- **Proof instead of trust** for the ZEC payment, or a bonded desk.
- **A price source, refunds, a second Zcash server,** and the settling key on a machine of its own.

## Connect to it

A wallet or a server needs three steps and no account; pages of other websites are refused. Every answer is
JSON; all fields are in [`protocol/api.ts`](protocol/api.ts).

1. `POST /api/runs` with the BNB Chain address, a checker address whose key you hold, the ZEC amount in zatoshi and
   `"mode": "own"`. Also required: `wantsGas`, and `clientRunId`, an id of your own that makes a retry safe. You send the
   SHA-256 of a 32-byte secret. The answer holds the run id.
2. `GET /api/runs/<id>` with `Authorization: Bearer 0x<the secret in hex>` until the state is `RESERVED`. It
   holds the signed quote. Check the signer against the contract, and that `payTo` is
   the desk's address, `PAY_TO` in [`web/lib/config.ts`](web/lib/config.ts): a thief with the desk's keys would sign another one. Decrypt the lock
   with the checker key and compare. [`web/lib/taker.ts`](web/lib/taker.ts) does this.
3. Pay with any Zcash wallet that can send a memo: `zcash:<payTo>?amount=<ZEC>&memo=<base64url of the memo>` (ZIP-321). The memo
   is `CR1:` and the order id in hex. Then poll until `SETTLED`.

The desk releases at most 20 orders an hour. It takes three runs of a kind a day from one visitor. From outside wallets it takes
four orders at once and then one every half hour, and an order that nobody pays gives its place back when it can no longer be paid. When it is full, the site says when the next slot opens and offers a recorded run.

## Use the balance from your own wallet

The dollars are Zama's ERC-7984 test token, `0xbD875FBC6048461f703691793049Da082CeF9e78`. A wallet may not show them, because the
balance is a ciphertext. The site has a page for it, `/balance`: connect the browser wallet that holds the address, sign one message to read
the balance, and send some of it on. It asks for no approval and no operator right. To do the same in code, with [`@zama-fhe/sdk`](https://www.npmjs.com/package/@zama-fhe/sdk) and the key of the address:

```ts
// sdk: new ZamaSDK(createConfig({ ... })) for BNB testnet, as in services/src/bsc/fhe.ts; client and wallet are viem's
const handle = await client.readContract({ address: TOKEN, abi: tokenAbi, functionName: 'confidentialBalanceOf', args: [me] });
const values = await sdk.decryption.decryptValues([{ encryptedValue: handle, contractAddress: TOKEN }]); // values[handle], 6 decimals

const e = await sdk.encrypt({ values: [{ value: 50_000n, type: 'euint64' }], contractAddress: TOKEN, userAddress: me }); // 0.05
await wallet.writeContract({
  address: TOKEN, abi: tokenAbi, functionName: 'confidentialTransfer', args: [payee, e.encryptedValues[0], e.inputProof],
});
```

The website makes these calls after a one-button run, and our scripts do ([`scripts/g1.ts`](scripts/g1.ts)), with keys made on the spot.
We tried the page once with a real wallet, MetaMask 13.61.1 in Chrome, on 28 December 2026: it read the 0.1242 that order E above had paid, [sent 0.05 on](https://testnet.bscscan.com/tx/0x29ce01755829b31b9c3c2e0f6e7098a3ac8cc449ed6561ddc2e67c08f794c532), and the second
address read 0.05. The amounts are our word; the transaction is public. Other wallets were not tried, and the page's own tests use a stand-in. The payment uses about 582,000 gas; the 0.0002 tBNB that comes with an order
covers that at more than twice the usual gas price of 0.1 gwei.

## Run it

The whole product on one machine, against a **local fork and a made-up Zcash network**. It needs
[Foundry](https://getfoundry.sh) 1.10.1, `openssl` and Node 22, and costs nothing. It writes throwaway keys and databases to
`cipherramp-local`, a folder next to this one:

```bash
pnpm install --frozen-lockfile && (cd web && pnpm install --ignore-workspace --frozen-lockfile)
```
```bash
(cd contracts && forge soldeer install && forge build)
```
```bash
pnpm local --chain sim
```

Then open the address it prints. Every page says LOCAL SIMULATION.

A desk of your own on the live testnets needs a Zcash wallet binary and funded test wallets:
[zwallet/README.md](zwallet/README.md), [contracts/README.md](contracts/README.md), [docs/DEPLOY.md](docs/DEPLOY.md).

| Tests | Command |
|---|---|
| Services, unit | `pnpm typecheck && pnpm test` |
| Services against a local fork, after `forge build` | `pnpm test:sim` |
| Contract: unit, fuzz, invariants | `cd contracts && forge soldeer install && FOUNDRY_PROFILE=unit forge test` |
| Website | `cd web && pnpm typecheck && pnpm test` |
| Website in a browser | `cd web && pnpm exec playwright install chromium && pnpm e2e` |

## Where things are

| Folder | What |
|---|---|
| `contracts/` | `ConfidentialDesk.sol`: encrypted inventory, all-or-nothing locks, release, expiry, hourly limit |
| `protocol/` | Quote, memo and payment commitment, shared by the services and the browser |
| `services/` | Watcher (viewing key only), payer of the demo, API, `verify` |
| `zwallet/` | Headless Zcash testnet wallet over [zingolib](https://github.com/zingolabs/zingolib) |
| `web/` | The website; it decrypts and checks in the visitor's browser |
| `deploy/` | The hosted machine: one user per service, alerts, backups. The desk's Zcash spending key and the owner key never go there |
| `evidence/` | Live runs. Files with `-sim` in the name are simulations and count for nothing |

Built with [Zama's FHEVM](https://docs.zama.org), zingolib, Foundry, viem and Next.js. [MIT licence](LICENSE).
