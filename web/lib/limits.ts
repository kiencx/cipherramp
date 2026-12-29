// "What you still have to trust": docs/DESIGN-G2.md 3.3, word for word. The numbers come from the desk's limits, as
// that section asks: 2 / 40 / 80 after `setLimits`, 10 / 120 / 240 before it.
import { DEMO_ZAT, LIMITS, RATE } from './config';
import { usd, usdRound } from './format';
import { payoutFor } from '@cipherramp/protocol/quote';

export function trustLines(limits: { maxOrder: bigint; maxSettlesPerHour: number } = LIMITS): readonly (readonly [string, string])[] {
  const hour = limits.maxOrder * BigInt(limits.maxSettlesPerHour);
  const demo = (zat: number) => usdRound(payoutFor(BigInt(zat), RATE));
  return [
    ['You trust the desk for one payment.', `If the desk never releases, that payment is lost: at most ${usd(limits.maxOrder)} test dollars here. The lock removes two other risks: a desk with no funds, and a payout smaller than quoted.`],
    ['The desk sees your order.', 'Amount, receiving address, the Zcash payment and your IP address. The amount is hidden from the public, not from the desk. Zama’s relayer, a public BNB Chain node and the website’s host see your IP address as well, next to the addresses your browser asks about.'],
    ['Timing can pair the two transactions.', 'The release follows the third Zcash block within seconds, so it comes a few minutes after the payment. On a quiet testnet an observer can guess which Zcash transaction paid which order. Neither one shows an amount.'],
    ['In the one-button run our server pays itself.', 'It is a real shielded payment between two separate wallets, and it shows the machinery, not a customer. To be the customer, pay from your own wallet on /pay.'],
    ['Keys made in this tab die with it.', 'Close the tab and the demo balance is unreachable. It is test money.'],
    ['Test money, demo rate.', `cUSDCMock is Zama’s test token. The rate, ${RATE / 1_000_000n} per ZEC, is a fixed number, shown and signed before payment. Both networks are testnets.`],
    ['Zama’s network is trusted for the encryption.', 'Its key holders could decrypt together, and the token’s administrator can pause the token, upgrade it and add observers. When the network does not decrypt, no order can start: on 24 December 2026 its testnet was out for hours.'],
    ['One public Zcash server.', 'The desk, the demo payer and this page read Zcash through testnet.zec.rocks. If it lied, the desk could release without being paid; that is the desk’s loss. If it gave too low a height, you could pay your own order too late; that is yours.'],
    ['A stolen desk key is bounded, not harmless.', `It could release at most ${usd(hour)} test dollars per clock hour, ${usd(2n * hour)} in any 60 minutes, until the owner replaces it. In this hosted demo the desk’s three hot keys and the demo payer’s wallet are on one machine.`],
    ['Demo amounts come from a small range.', `Every one-button run pays between ${demo(DEMO_ZAT.min)} and ${demo(DEMO_ZAT.max)} test dollars. An observer knows the range, not the number.`],
    ['Exceptions are handled by hand.', 'A payment that is too small, too late or sent twice is not refunded automatically. A shielded sender has no return address.'],
  ];
}
