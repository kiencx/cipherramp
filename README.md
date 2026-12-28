# CipherRamp

[![CI](https://github.com/kiencx/cipherramp/actions/workflows/ci.yml/badge.svg)](https://github.com/kiencx/cipherramp/actions/workflows/ci.yml)

**Pay shielded ZEC. Receive an encrypted dollar balance on any BNB Chain address, gas included.** The amount is public
on neither chain, and you check that the dollars are locked for you before you pay.

Runs on two public testnets: Zcash testnet and BNB Smart Chain testnet (chain 97). Test money only.

> **Status, 28 December 2026.** Try it: **https://cipherramp.vercel.app**, one button, about three minutes, no
> wallet needed. Or watch the [video, 2:14](https://youtu.be/kH_IQxIDjNs): one such run, and one order paid from Noir Wallet. The contract is live, and twenty-three real orders are recorded in this repository, nineteen of them
> paid and released, four of these from Noir Wallet. It is a testnet prototype: a test dollar, a fixed demo rate, and a desk you trust for one payment.
> Why testnet: Zama plans its mainnet on BNB Chain for the first quarter of 2027, and on 25 December 2026 listed no encrypted dollar there.

[![The front page: one button starts a real testnet payment](docs/img/front.png)](https://cipherramp.vercel.app)

## In short

| Question | Answer | Where to check |
|---|---|---|
| **Does the whole ZEC flow work?** | Yes, on both testnets: signed quote, encrypted lock, shielded payment, three confirmations, release | [Press the button](https://cipherramp.vercel.app), or [check an order without a key](#check-a-real-order-yourself) |
| **What does it give someone who holds ZEC?** | They fund or pay any BNB Chain address and the amount stays off both public ledgers | The [shielded payment](https://testnet.zecblock.com/tx/c6cfd9f6d444428bac0cb149aed81701d8a03989ce8562d1a9ed88ced8387fd8) and the [release](https://testnet.bscscan.com/tx/0xfa82f6e4ddf83d972f63d27a245cd9a18be8169f4e47faec48c16506a04179f7) of one order: neither shows it |
| **What does it give BNB Chain?** | An address that holds confidential dollars and gas, and can transact at once without having held BNB before | [A new address pays someone](https://testnet.bscscan.com/tx/0x79e4250229507b9da57e926a161fecc598373c503adf372d014b0ae8d6403096), amount encrypted, with the gas that came with its dollars |
| **Is it easy, and safe to use?** | One button without a wallet. With Noir Wallet, one button fills in address, amount and memo. You decrypt the lock before you pay | [`/pay`](https://cipherramp.vercel.app/pay) |
| **Who would use it?** | People paid or paying in ZEC who do not want the amount public on BNB Chain. A wallet or shop could connect through a small API; none has yet | [Connect to it](#connect-to-it) |
| **What is missing for real money?** | Zama's mainnet on BNB Chain, planned for the first quarter of 2027, a confidential dollar issued on it (none is listed yet), and a proof in place of trust in the desk | [Path to production](#path-to-production) |

[Check a real order](#check-a-real-order-yourself) · [What you still have to trust](#what-you-still-have-to-trust) ·
[Measurements](docs/MEASUREMENTS.md) · [Design](docs/DESIGN.md) · [Log of everything that was run](docs/PROGRESS.md),
also before this repository was published on 25 December 2026

## The problem

Someone holds shielded ZEC and wants to fund or pay an address on BNB Chain. There are routes that do this with real money
today. Those we know end in an ordinary transfer of USDT or BNB: the amount and the new balance are public forever, and an
address that received only a token also needs BNB before it can move anything. If a public amount is fine for you, use one of them.

CipherRamp ends in a [confidential token](https://docs.zama.org) (ERC-7984) instead. ZEC holders keep the privacy of the
amount when they leave the shielded pool.

**For BNB Chain** every order ends at an address that can transact at once: it holds dollars and gas. Nothing crosses a bridge:
the desk keeps the ZEC and pays from dollars it already has on BNB Chain. The dollars are the ERC-7984 test token in Zama's
registry for this chain, not one of our own, so an app for that token could take them. We have shown a confidential payment
from the new address, not yet the use in another app. **For ZEC** it is a reason to spend from the
shielded pool: pay or fund someone on BNB Chain without telling everyone how much.

## How an order works

1. **Quote.** You name any BNB Chain address. The desk signs a quote: ZEC amount, dollar amount, deadline.
2. **Lock.** The desk locks the encrypted dollar amount for that address on BNB Chain. If it has too little, the lock is an
   encrypted zero.
3. **Check.** Your browser decrypts the lock and compares it with the quote. No ZEC has moved yet.
4. **Pay.** You send shielded ZEC with the order number in the encrypted memo. The one-button demo pays from our test wallet.
5. **Release.** The desk's watcher, which can see but not spend the ZEC, waits for three Zcash confirmations. The contract then
   sends the locked amount and a little BNB for gas.
6. **Use.** The receiving address decrypts its balance and can pay someone confidentially straight away, with the gas that came
   with the dollars. A one-button run can end with such a payment; [the recorded run](https://cipherramp.vercel.app/recorded) does. [From your own wallet](#use-the-balance-from-your-own-wallet) it takes a few lines of code.

<img src="docs/img/pay-with-it.png" width="556" alt="The end of the recorded run: the new address paid 0.05, and what the payer, the payee, the desk and everybody else can see of it">

If nobody pays, the lock goes back to the desk after its deadline. A payment releases at most one order.

| Fact | Public on Zcash | Public on BNB Chain | The desk | You |
|---|---|---|---|---|
| ZEC amount, sender, memo | No | – | Amount and memo; not who sent it, unless it is our own test wallet | Yes |
| Dollar amount | – | No, a ciphertext | Yes | Yes |
| Your address was funded by this desk, and when | – | **Yes** | Yes | Yes |
| Which Zcash payment belongs to which order | Not stated; timing can suggest it | Same | Yes | Yes |

For one-button runs the desk also runs the paying wallet, and publishes which payment belongs to which order, so that
anyone can check them.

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
outside can see that the shielded payment had the right amount, receiver and memo. That needs the desk's viewing key. We
know of no wallet for the current Zcash testnet that exports a proof of a single payment, so we do not offer one.

The same order in block explorers: [reservation](https://testnet.bscscan.com/tx/0x71bb7d5e7536a62a4b9a34175fc900d8a86bf91cc7dd007ea5538831eadb746b) ·
[shielded payment](https://testnet.zecblock.com/tx/7921b779e0bdc66da8955cf2f743a7ae7ce6b140924e89661fbbce7e5ffc4946) ·
[release](https://testnet.bscscan.com/tx/0x4361821aab13209f9daac59a448100aaa0f49077b05e71e69839babaab8909f4) ·
[the new address spends](https://testnet.bscscan.com/tx/0xa4345aa2e64f8d502a46195fb6bc5331ce8d736269147ab60366820e89eec491)

Four orders paid from Noir Wallet with the button on `/pay`, on 25, 26 and 28 December 2026. Each has a receipt that `pnpm verify` accepts.
Which wallet paid is our word: nothing public names it.

<img src="docs/img/noir.png" width="720" alt="Order D: the page has handed the payment to Noir Wallet, which shows amount, recipient, memo and Zcash Testnet before the owner confirms">

| | Shielded payment | Release |
|---|---|---|
| [Order A](evidence/g2-2026-12-25T01-53-04Z-hosted-web-own-wallet-noir-receipt.json) | [`c6cfd9f6…`](https://testnet.zecblock.com/tx/c6cfd9f6d444428bac0cb149aed81701d8a03989ce8562d1a9ed88ced8387fd8) | [`0xfa82f6e4…`](https://testnet.bscscan.com/tx/0xfa82f6e4ddf83d972f63d27a245cd9a18be8169f4e47faec48c16506a04179f7) |
| [Order B](evidence/g2-2026-12-25T02-57-35Z-hosted-web-own-wallet-noir-receipt.json) | [`345f972a…`](https://testnet.zecblock.com/tx/345f972a0638316f45fe3917bdb1610f9039d069ce696bca65fdb184515091c3) | [`0x5781fe47…`](https://testnet.bscscan.com/tx/0x5781fe4735af1e407b5533ae99255afd26eea9bc918ce86df7e335bed81dfc4a) |
| [Order C](evidence/g2-2026-12-26T04-16-52Z-hosted-web-own-wallet-noir-receipt.json) | [`9e4701c5…`](https://testnet.zecblock.com/tx/9e4701c5a66bafaeef445bffedcb2b62d969be741b9a581fe62ad4c3e362dec8) | [`0x252321ce…`](https://testnet.bscscan.com/tx/0x252321ce09d1f69ce40cd65615184653dc05e6c54f29560f00119cd19701dff9) |
| [Order D](evidence/g2-2026-12-28T01-59-12Z-hosted-web-own-wallet-noir-receipt.json), in the picture | [`63d80207…`](https://testnet.zecblock.com/tx/63d802076b84308c2a1e4bd75d8fe3f1f2ca91dd61ab9454bd1f4141dd42bb78) | [`0x72375757…`](https://testnet.bscscan.com/tx/0x723757579814df448cda1ba0ed5097c8b10ff03ad7125711378730b50b16f4cf) |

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

## What you still have to trust

The contract cannot see Zcash. The website says the same, in the same words.

1. **You trust the desk for one payment.** If the desk never releases, that payment is lost: at most 2 test dollars here.
   The lock removes two other risks: a desk with no funds, and a payout smaller than quoted.
2. **The desk sees your order.** Amount, receiving address, the Zcash payment and your IP address. The amount is
   hidden from the public, not from the desk. Zama’s relayer, a public BNB Chain node and the website’s host see your
   IP address as well, next to the addresses your browser asks about.
3. **Timing can pair the two transactions.** The release follows the third Zcash block within seconds, so it comes
   a few minutes after the payment. On a quiet testnet an observer can guess which Zcash transaction paid which order.
   Neither one shows an amount.
4. **In the one-button run our server pays itself.** It is a real shielded payment between two separate wallets, and it
   shows the machinery, not a customer. Use “pay to my own address” to be the customer.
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
- **One key is public on purpose:** the demo checker key of address `0x97dB7A2139Be421e328bC1Ce859C782E11D5B413`, in
  [`web/public/recorded/run.json`](web/public/recorded/run.json). With it anyone can decrypt what the site's one recorded order
  locked and paid. It cannot read the payment that the receiving address made afterwards. No money of ours is on that address. The key of the
  recording before it was public too, from 23 to 25 December 2026; the website starts no order that names either address.
- **Pausing the desk does not stop releases**, so that paid orders still complete. Only replacing the keys stops a thief.
- **Anyone can name anyone's address.** That address then gets test tokens and a public mark that this desk funded it.
- **No outsider has paid an order yet.** On the live testnets, orders were paid by our own headless wallet and, from 25 to 28 December 2026,
  four by us with Noir Wallet 2.3.0 and the button on `/pay`, which uses the adapter published by the wallet's team. The button
  shows only where that extension is installed; anybody else gets the address, amount, memo and a standard payment link (ZIP-321).
  That version needed two settings, which `/pay` explains: Sidebar off, and `https://zcash-testnet.chainsafe.dev` as testnet
  server, because the wallet's own one was down. Not tried: other versions, other browsers than Chrome, a hardware wallet.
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

The next step for CipherRamp is a proof like theirs, not something we already have. `settle` is one role in the contract so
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
balance is a ciphertext. With [`@zama-fhe/sdk`](https://www.npmjs.com/package/@zama-fhe/sdk) and the key of the address:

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
We have not tried them with a browser wallet such as MetaMask. The payment uses about 582,000 gas; the 0.0002 tBNB that comes with an order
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
