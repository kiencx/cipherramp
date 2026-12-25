// The payer's own checks, in the browser: docs/DESIGN.md section 5 and docs/DESIGN-G2.md 6.5. Nothing in an answer of
// the API is believed. Anything that cannot be checked counts as not holding; `unavailable` only tells the page that
// asking again may help.
import { type Address, getAddress, type Hex, isAddress, isAddressEqual } from 'viem';
import type { DeskReader } from './chain';
import { DESK, PAY_TO, RATE } from './config';
import { errorText } from './format';
import { TAKER_LIMITS, ZERO_HANDLE } from '@cipherramp/protocol/constants';
import { isSignedBy, memoFor, payoutFor, type Quote, quoteDigest, type SignedQuote } from '@cipherramp/protocol/quote';

/** What this browser asked for. From its own memory, never from an answer. */
export interface Asked {
  recipient: Address;
  checker: Address;
  zatoshi: bigint;
  wantsGas: boolean;
}
export type Field = keyof Quote | 'shape' | 'desk' | 'signature' | 'reserve' | 'status' | 'quoteHash' | 'lock';
export interface Failure {
  field: Field;
  why: string;
  /** The check could not be made: a public server did not answer. */
  unavailable?: boolean;
}
export interface TakerDeps {
  chain: Pick<DeskReader, 'info' | 'order' | 'receipt' | 'now'>;
  zcashTip(): Promise<number>;
  /** User decryption with the checker key. Throws when there is no answer; never returns a guess. */
  decrypt(handle: Hex, contract: Address): Promise<bigint>;
}

const HASH = /^0x[0-9a-f]{64}$/i;
const whole = (max: number) => (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= max;
const decimal = (max: bigint) => (v: unknown) => typeof v === 'string' && /^(0|[1-9]\d{0,38})$/.test(v) && BigInt(v) <= max;
const isAddr = (v: unknown) => typeof v === 'string' && isAddress(v);
const hash = (v: unknown) => typeof v === 'string' && HASH.test(v);
const text = (v: unknown) => typeof v === 'string' && v.length <= 512;
const FORM: { [K in keyof Quote]: (v: unknown) => boolean } = {
  orderId: hash, recipient: isAddr, checker: isAddr, token: isAddr, payout: decimal(2n ** 64n - 1n), zatoshi: decimal(2n ** 64n - 1n),
  payTo: text, memo: text, payByHeight: whole(2 ** 32 - 1), minConf: whole(2 ** 16 - 1), expiry: whole(2 ** 48 - 1),
  drip: decimal(2n ** 96n - 1n), salt: hash,
};

/** Strict, because a field of another type (`payByHeight: "soon"`) would make every comparison with it false. */
export function parseSignedQuote(input: unknown): { ok: true; signed: SignedQuote } | { ok: false; failure: Failure } {
  const bad = (what: string) => ({ ok: false, failure: { field: 'shape', why: `the quote has no valid ${what}` } }) as const;
  const j = input as { desk?: unknown; quote?: Record<string, unknown>; signature?: unknown } | null;
  if (!j || typeof j !== 'object' || !isAddr(j.desk)) return bad('desk address');
  if (typeof j.signature !== 'string' || !/^0x[0-9a-f]{130}$/i.test(j.signature)) return bad('signature');
  const q = j.quote;
  if (!q || typeof q !== 'object') return bad('content');
  for (const k of Object.keys(FORM) as (keyof Quote)[]) if (!FORM[k](q[k])) return bad(k);
  const quote: Quote = {
    orderId: q.orderId as Hex, recipient: getAddress(q.recipient as string), checker: getAddress(q.checker as string), token: getAddress(q.token as string),
    payout: BigInt(q.payout as string), zatoshi: BigInt(q.zatoshi as string), payTo: q.payTo as string, memo: q.memo as string,
    payByHeight: q.payByHeight as number, minConf: q.minConf as number, expiry: q.expiry as number, drip: BigInt(q.drip as string), salt: q.salt as Hex,
  };
  return { ok: true, signed: { desk: getAddress(j.desk as string), quote, signature: j.signature as Hex } };
}

/** Equal to the request and to what the site pins. Needs no network. */
export function compareWithRequest(signed: SignedQuote, asked: Asked): Failure[] {
  const q = signed.quote;
  const out: Failure[] = [];
  const must = (field: Field, holds: boolean, why: string) => void (holds || out.push({ field, why }));
  must('desk', isAddressEqual(signed.desk, DESK), 'the quote is for another desk');
  must('recipient', isAddressEqual(q.recipient, asked.recipient), 'the quote pays another address than this order asked for');
  must('checker', isAddressEqual(q.checker, asked.checker), 'the quote names another checker key than the one made here');
  must('zatoshi', q.zatoshi === asked.zatoshi, 'the quote asks for another amount of ZEC');
  must('payTo', q.payTo === PAY_TO, 'the quote asks to pay another Zcash address than the desk’s');
  must('memo', q.memo === memoFor(q.orderId), 'the memo names another order');
  must('minConf', q.minConf >= TAKER_LIMITS.minConf, 'the quote waits for too few confirmations');
  must('payout', q.payout === payoutFor(q.zatoshi, RATE), 'the payout is not the one of the published rate');
  return out;
}

const attempt = async (out: Failure[], field: Field, f: () => Promise<Failure[]>) => {
  try {
    out.push(...(await f()));
  } catch (e) {
    out.push({ field, why: `could not be checked: ${errorText(e)}`, unavailable: true });
  }
};

/** Everything about the quote alone, so that the page can say "Signed by the desk" before the money is locked. */
export async function checkQuote(d: Pick<TakerDeps, 'chain' | 'zcashTip'>, asked: Asked, signed: SignedQuote): Promise<Failure[]> {
  const out = compareWithRequest(signed, asked);
  if (out.length) return out; // before any chain read
  const q = signed.quote;
  await Promise.all([
    attempt(out, 'signature', async () => {
      const info = await d.chain.info();
      const f: Failure[] = [];
      if (!isAddressEqual(info.token, q.token)) f.push({ field: 'token', why: 'the quote pays in another token than the desk holds' });
      if (q.drip !== (asked.wantsGas ? info.gasDrip : 0n)) f.push({ field: 'drip', why: 'the gas is not the amount the desk gives' });
      if (q.payout > info.maxOrder) f.push({ field: 'payout', why: 'the payout is over the desk’s limit' });
      if (!(await isSignedBy(signed, info.quoteSigner))) f.push({ field: 'signature', why: 'the quote is not signed by the desk' });
      return f;
    }),
    attempt(out, 'payByHeight', async () => {
      const left = q.payByHeight - (await d.zcashTip());
      if (left >= TAKER_LIMITS.minPayWindow && left <= TAKER_LIMITS.maxPayWindow) return [];
      return [{ field: 'payByHeight', why: `the quote leaves ${left} Zcash blocks to pay in` }];
    }),
    attempt(out, 'expiry', async () => {
      const left = q.expiry - (await d.chain.now());
      if (left >= TAKER_LIMITS.minLockSeconds && left <= TAKER_LIMITS.maxLockSeconds) return [];
      return [{ field: 'expiry', why: `the lock would last ${Math.round(left / 60)} minutes` }];
    }),
  ]);
  return out;
}

export type LockCheck =
  | { ok: true; handle: Hex; locked: bigint }
  | { ok: false; failed: Failure[]; handle: Hex | null; locked: bigint | null };

/** All conditions, right before paying. Only `ok: true` allows a payment. */
export async function checkReservation(d: TakerDeps, asked: Asked, signed: SignedQuote, reserveTx: Hex): Promise<LockCheck> {
  const q = signed.quote;
  const failed = await checkQuote(d, asked, signed);
  let handle = null as Hex | null;
  let minedIn = 0n;
  let locked = null as bigint | null;
  await attempt(failed, 'reserve', async () => {
    const r = await d.chain.receipt(reserveTx);
    if (!r) return [{ field: 'reserve', why: 'the reservation is not on chain', unavailable: true }];
    if (!r.ok) return [{ field: 'reserve', why: 'the reservation transaction failed' }];
    if (!r.final) return [{ field: 'reserve', why: 'the reservation is not final yet', unavailable: true }];
    minedIn = r.block;
    return [];
  });
  // The order is read at a final block; before the reservation is final it would not be there yet.
  if (failed.some((f) => f.field === 'reserve')) return { ok: false, failed, handle, locked };
  await attempt(failed, 'status', async () => {
    const o = await d.chain.order(q.orderId, true);
    const f: Failure[] = [];
    // Another server than the one with the receipt may answer, and be behind it: then it knows nothing of the order yet.
    if (o.asOf !== undefined && o.asOf < minedIn) return [{ field: 'status', why: 'a public server of BNB Chain is behind', unavailable: true }];
    if (o.status !== 'Reserved') return [{ field: 'status', why: `the order on chain is ${o.status}` }];
    if (!isAddressEqual(o.recipient, q.recipient)) f.push({ field: 'recipient', why: 'the order on chain has another recipient' });
    if (!isAddressEqual(o.checker, q.checker)) f.push({ field: 'checker', why: 'the order on chain has another checker' });
    if (o.expiry !== q.expiry) f.push({ field: 'expiry', why: 'the order on chain ends at another time' });
    if (o.drip !== q.drip) f.push({ field: 'drip', why: 'the order on chain has another gas amount' });
    if (o.quoteHash.toLowerCase() !== quoteDigest(signed.desk, q)) f.push({ field: 'quoteHash', why: 'the order on chain was made for another quote' });
    handle = o.locked;
    return f;
  });
  // The number is only worth asking for when everything else holds.
  if (!failed.length) {
    await attempt(failed, 'lock', async () => {
      if (!handle || handle === ZERO_HANDLE) return [{ field: 'lock', why: 'the order has no lock' }];
      locked = await d.decrypt(handle, DESK);
      if (locked === q.payout) return [];
      return [{ field: 'lock', why: locked === 0n ? 'the lock is 0' : 'the locked amount is not the quoted one' }];
    });
  }
  if (failed.length || locked === null || !handle) return { ok: false, failed, handle, locked };
  return { ok: true, handle, locked };
}
