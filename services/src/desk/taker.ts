// The taker's side: DESIGN section 5. Read-only, no gas. The payment request is only given out when all six
// conditions hold; anything that cannot be checked counts as not holding.
import { type Hex, isAddressEqual } from 'viem';
import type { DeskChain } from '../bsc/chain.ts';
import { decryptSoon, type Fhe } from '../bsc/fhe.ts';
import { QUOTE_DEFAULTS, TAKER_LIMITS } from '../core/constants.ts';
import { isSignedBy, memoFor, quoteDigest, type SignedQuote } from '../core/quote.ts';
import { errorText } from '../core/util.ts';
import type { ZcashServer } from '../zcash/types.ts';
import type { QuoteRequest } from './quoteService.ts';

export interface PaymentRequest {
  orderId: Hex;
  to: string;
  zat: bigint;
  memo: string;
  payByHeight: number;
}
export interface TakerDeps {
  chain: Pick<DeskChain, 'desk' | 'info' | 'order' | 'receipt' | 'latestTimestamp'>;
  server: Pick<ZcashServer, 'latest'>;
  /** Opened with the checker key. */
  fhe: Pick<Fhe, 'decrypt'>;
  now?: () => number;
  decryptTimeoutMs?: number;
}
/** What the taker asked the quote service for. It comes from the taker's own memory, never from the answer. */
export type Asked = Pick<QuoteRequest, 'recipient' | 'checker' | 'zatoshi' | 'wantsGas' | 'payWindowBlocks'>;
export type Condition = 1 | 2 | 3 | 4 | 5 | 6;
export type Check =
  | { ok: true; request: PaymentRequest; locked: bigint }
  | { ok: false; failed: { condition: Condition; why: string }[]; locked: bigint | null };

export async function checkReservation(d: TakerDeps, asked: Asked, signed: SignedQuote, reserveTx: Hex): Promise<Check> {
  const q = signed.quote;
  const failed: { condition: Condition; why: string }[] = [];
  let locked: bigint | null = null;
  const condition = async (n: Condition, check: () => Promise<string | null>) => {
    let why: string | null;
    try {
      why = await check();
    } catch (e) {
      why = `could not be checked: ${errorText(e)}`;
    }
    if (why) failed.push({ condition: n, why });
  };

  await condition(1, async () => {
    const r = await d.chain.receipt(reserveTx);
    if (!r) return 'the reservation transaction is not on chain';
    if (!r.ok) return 'the reservation transaction failed';
    return r.final ? null : 'the reservation is not final yet';
  });
  // Read at a final block, so that the order seen here is not from a block that can still go away.
  const order = await d.chain.order(q.orderId, true).catch(() => null);
  await condition(2, async () => {
    if (!order) return 'the order could not be read';
    if (order.status !== 'Reserved') return `the order is ${order.status}`;
    if (!isAddressEqual(order.recipient, q.recipient)) return 'another recipient';
    if (!isAddressEqual(order.checker, q.checker)) return 'another checker';
    if (order.expiry !== q.expiry) return 'another expiry';
    if (order.drip !== q.drip) return 'another gas amount';
    if (order.quoteHash.toLowerCase() !== quoteDigest(d.chain.desk, q)) return 'the order was made for another quote';
    return q.memo === memoFor(q.orderId) ? null : 'the memo names another order';
  });
  await condition(3, async () => {
    if (!isAddressEqual(signed.desk, d.chain.desk)) return 'the quote is for another desk';
    const info = await d.chain.info();
    if (!isAddressEqual(info.token, q.token)) return 'the desk pays in another token';
    return (await isSignedBy(signed, info.quoteSigner)) ? null : 'the quote is not signed by the desk';
  });
  await condition(4, async () => {
    const [tip, chainNow] = await Promise.all([d.server.latest(), d.chain.latestTimestamp()]);
    const now = Math.max(chainNow, d.now?.() ?? Math.floor(Date.now() / 1000));
    if (q.expiry - now < TAKER_LIMITS.minLockSeconds) return 'the reservation ends too soon';
    return q.payByHeight - tip.height >= TAKER_LIMITS.minPayWindow ? null : 'too few Zcash blocks left to pay in';
  });
  await condition(5, async () => {
    if (!order) return 'there is no lock to read';
    locked = await decryptSoon(d.fhe as Fhe, order.locked, d.chain.desk, d.decryptTimeoutMs ?? 60_000);
    if (locked === q.payout) return null;
    return locked === 0n ? 'the desk cannot fill this order; do not pay' : 'the locked amount is not the quoted one';
  });
  // A desk could sign and lock something else than what was asked for, all of it consistent in itself.
  await condition(6, async () => {
    if (!isAddressEqual(q.recipient, asked.recipient)) return 'the quote pays another recipient than asked for';
    if (!isAddressEqual(q.checker, asked.checker)) return 'the quote names another checker than asked for';
    if (q.zatoshi !== asked.zatoshi) return 'the quote asks for another amount of ZEC';
    if (q.drip > 0n !== asked.wantsGas) return asked.wantsGas ? 'the quote leaves out the gas' : 'the quote adds gas that was not asked for';
    // The last height is counted from the tip at the time of the quote, which can only be lower than the tip now.
    const last = (await d.server.latest()).height + (asked.payWindowBlocks ?? QUOTE_DEFAULTS.payWindowBlocks) + TAKER_LIMITS.serverLag;
    return q.payByHeight <= last ? null : 'the quote takes payments for longer than asked for';
  });

  if (failed.length || locked === null) return { ok: false, failed, locked };
  return { ok: true, locked, request: { orderId: q.orderId, to: q.payTo, zat: q.zatoshi, memo: q.memo, payByHeight: q.payByHeight } };
}
