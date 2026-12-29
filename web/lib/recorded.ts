// A recorded real run: its slip, its replay, and the checks a browser can make on it now. docs/DESIGN-G2.md 2.4.
import { type Address, type Hex, isAddressEqual } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import type { Api } from './api';
import type { DeskReader, OnchainOrder, Receipt } from './chain';
import { DESK, ONWARD, PAY_TO } from './config';
import { askAsStranger, isRefusal, type OpenReader } from './fhe';
import { bnb, errorText, group, usd } from './format';
import type { RunEvent } from '@cipherramp/protocol/api';
import { isShieldedPool, nullifierOf } from '@cipherramp/protocol/nullifier';
import { isSignedBy, memoFor, quoteDigest, type SignedQuoteJson } from '@cipherramp/protocol/quote';
import { type SlipModel, tapeLines } from './slip';
import { parseSignedQuote } from './taker';

/** public/recorded/run.json. Amounts are decimal text, times are milliseconds of the desk's clock. */
export interface Recorded extends SignedQuoteJson {
  schema: 'cipherramp/recorded/1';
  /** The receipt of the same run, for `pnpm verify`. */
  source: string;
  site: string;
  chainId: number;
  reserve: { tx: Hex; block: string };
  lock: { handle: Hex; value: string };
  payment: { txid: string; pool: string; index: number; height: number; blockHash: string };
  opening: { payKey: Hex };
  settle: { tx: Hex; block: string; nullifier: Hex };
  /** What the token says it moved to the recipient: the order's `paid`. */
  paid: { handle: Hex; value: string };
  /** Read with the recipient's key, which was thrown away after the run. */
  arrival: { balance: string; gas: string };
  /** "Pay with it", the last step. `at`: when it was final and both keys had read their side. */
  onward?: { tx: Hex; block: string; to: Address; handle: Hex; received: string; left: string; at: number };
  /** What the desk told the program that made the run, in order. */
  events: Omit<RunEvent, 'seq'>[];
  /** When the program that made the run had decrypted the lock and the balance. */
  read: { lock: number; balance: number };
  /** The one key in this repository that is meant to be read by everybody. */
  publicOnPurpose: { note: string; demoCheckerKey: Hex };
}
export const SCHEMA = 'cipherramp/recorded/1';
export const REPLAY_SPEED = 4;

export const startOf = (r: Recorded): number => r.events[0]!.at;
/** Milliseconds from the start to the last thing that happened. */
export const lastStep = (r: Recorded): number => Math.max(r.read.balance, r.onward?.at ?? 0, ...r.events.map((e) => e.at)) - startOf(r);

/** The slip as it was `ms` after the start. It is evidence under the stamp RECORDED, and "Verify it yourself" checks it. */
export function fromRecorded(r: Recorded, ms = Infinity): SlipModel {
  const t0 = startOf(r);
  const events = r.events.filter((e) => e.at <= t0 + ms);
  const seen = (...codes: RunEvent['code'][]) => events.find((e) => codes.includes(e.code))?.at ?? null;
  const by = (at: number) => (at <= t0 + ms ? at : null);
  const q = r.quote;
  const m: SlipModel = { kind: 'recorded', visitorPays: false, startedAt: t0, recipient: q.recipient as Address, orderId: q.orderId as Hex, waitingForQuote: false, seconds: null, over: false };
  const quoted = seen('quoted');
  if (quoted === null) return { ...m, waitingForQuote: true };
  m.quote = { at: quoted, zatoshi: BigInt(q.zatoshi), payout: BigInt(q.payout), drip: BigInt(q.drip), signed: 'ok' };
  const read = by(r.read.lock);
  const reserved = seen('reserve_sent');
  m.lock = {
    checked: true, at: reserved, tx: reserved === null ? null : r.reserve.tx, finalAt: seen('reserve_final'), expiry: q.expiry,
    handle: read === null ? null : r.lock.handle, value: read === null ? null : BigInt(r.lock.value), read: read === null ? 'checking' : 'ok', readAt: read,
  };
  const asked = seen('pay_accepted');
  if (read === null || asked === null) return m;
  const lines = tapeLines(events);
  const seenAt = seen('seen_mempool', 'mined');
  m.pay = {
    checked: true, block: null, at: asked, txid: seenAt === null ? null : r.payment.txid, seenAt, refused: false, mined: lines.length > 0, zatoshi: BigInt(q.zatoshi), memo: q.memo, payTo: q.payTo,
  };
  if (seenAt === null) return m;
  m.tape = {
    checked: true, lines, confirmations: Math.max(0, ...lines.map((l) => l.n ?? 0)), need: q.minConf, doneAt: lines.find((l) => l.n === q.minConf)?.at ?? null,
    broadcastAt: seen('pay_broadcast', 'seen_mempool'),
  };
  const settling = seen('settle_sent');
  if (settling === null) return m;
  m.release = { checked: true, named: false, at: settling, tx: r.settle.tx, finalAt: seen('settle_final') };
  if (m.release.finalAt === null) return m;
  const got = by(r.read.balance);
  m.arrival = { what: 'balance', at: got, handle: r.paid.handle, value: got === null ? null : BigInt(r.arrival.balance), gas: got === null ? null : BigInt(r.arrival.gas), read: got === null ? 'checking' : 'ok' };
  if (got !== null) m.seconds = Math.round((got - t0) / 1000);
  m.over = got !== null;
  if (got !== null && r.onward) {
    const { tx, block, to, handle, received, left, at } = r.onward;
    m.onwardAt = by(at);
    m.onward = { state: m.onwardAt === null ? 'sent' : 'ok', tx: m.onwardAt === null ? null : tx, block: BigInt(block), to, handle, received: BigInt(received), left: BigInt(left), final: true, why: null };
  }
  return m;
}

export interface CheckResult {
  id: string;
  what: string;
  state: 'ok' | 'failed' | 'unavailable';
  detail: string;
}
export interface CheckDeps {
  chain: Pick<DeskReader, 'info' | 'order' | 'receipt' | 'includes'>;
  zcash: Pick<Api, 'zcashTx'>;
  /** Loads Zama's code on its first use: not before the click. */
  open: OpenReader;
}
class Differs extends Error {}
const must = (holds: boolean, why: string) => {
  if (!holds) throw new Differs(why);
};
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

const digestOf = (r: Recorded) => {
  const p = parseSignedQuote(r);
  if (!p.ok) throw new Differs(p.failure.why);
  return quoteDigest(DESK, p.signed.quote);
};

/** A receipt that no server shows proves nothing, but the recorded block does: it names all its transactions. */
async function receiptIn(c: CheckDeps['chain'], { tx, block }: { tx: Hex; block: string }): Promise<Receipt> {
  const x = await c.receipt(tx);
  if (x) return x;
  must(await c.includes(BigInt(block), tx), 'the transaction is not in the recorded block');
  throw new Error('no public server of BNB Chain shows its receipt now');
}
async function orderOf(c: CheckDeps['chain'], r: Recorded): Promise<OnchainOrder> {
  const o = await c.order(r.quote.orderId as Hex, true);
  if (o.asOf !== undefined && o.asOf < BigInt(r.settle.block)) throw new Error('a public server of BNB Chain is behind');
  return o;
}

/** docs/DESIGN-G2.md 2.4, rule 3. The browser asks chain 97 and Zama's network itself; the Zcash server is asked by this site for it. */
export const CHECKS: { id: string; what: string; run: (r: Recorded, d: CheckDeps) => Promise<string> }[] = [
  {
    id: 'signature', what: 'The desk signed this quote',
    async run(r, { chain: c }) {
      const p = parseSignedQuote(r);
      if (!p.ok) throw new Differs(p.failure.why);
      must(r.schema === SCHEMA && isAddressEqual(p.signed.desk, DESK) && r.chainId === 97, 'the file is of another kind or names another desk');
      must(p.signed.quote.payTo === PAY_TO, 'it asks to pay another Zcash address than the desk’s');
      must(p.signed.quote.memo === memoFor(p.signed.quote.orderId), 'the memo names another order');
      const { quoteSigner, token } = await c.info();
      must(isAddressEqual(token, p.signed.quote.token), 'the desk pays in another token');
      must(await isSignedBy(p.signed, quoteSigner), 'the signature is not from the desk’s signer');
      return `signer ${quoteSigner}, read from the desk’s contract`;
    },
  },
  {
    id: 'reserve', what: 'The dollars were locked for this address by that transaction',
    async run(r, { chain: c }) {
      const x = await receiptIn(c, r.reserve);
      must(x.ok, 'the transaction failed');
      must(x.reserved !== null && same(x.reserved.orderId, r.quote.orderId) && same(x.reserved.quoteHash, digestOf(r)), 'it did not reserve this order');
      must(String(x.block) === r.reserve.block, 'it is in another block');
      return `block ${r.reserve.block}; the event carries the hash of the quote, computed here`;
    },
  },
  {
    id: 'order', what: 'The order on chain equals the quote, and it was released',
    async run(r, { chain: c }) {
      const o = await orderOf(c, r);
      must(o.status === 'Settled', `the order is ${o.status}`);
      must(same(o.recipient, r.quote.recipient) && same(o.checker, r.quote.checker), 'other addresses');
      must(o.expiry === r.quote.expiry && String(o.drip) === r.quote.drip && r.arrival.gas === r.quote.drip, 'another end or gas amount');
      must(same(o.quoteHash, digestOf(r)), 'another quote');
      must(same(o.locked, r.lock.handle) && same(o.paid, r.paid.handle), 'other encrypted amounts');
      return 'status Settled; recipient, checker, end, gas, quote hash and both ciphertext handles are equal';
    },
  },
  {
    id: 'settle', what: 'The release names exactly this Zcash payment',
    async run(r, { chain: c }) {
      must(isShieldedPool(r.payment.pool), 'unknown pool');
      const { txid, index } = r.payment;
      const expected = nullifierOf(DESK, { txid, pool: r.payment.pool as 'ironwood', index, payKey: r.opening.payKey as Hex });
      must(same(expected, r.settle.nullifier), 'the stored nullifier belongs to another payment');
      const x = await receiptIn(c, r.settle);
      must(x.ok, 'the transaction failed');
      must(x.settled !== null && same(x.settled.orderId, r.quote.orderId), 'it did not release this order');
      must(same(x.settled!.nullifier, expected), 'the nullifier belongs to another payment');
      must(String(x.block) === r.settle.block, 'it is in another block');
      must(!x.dripFailed, 'the gas was not sent');
      return `block ${r.settle.block}; its nullifier equals the one computed here from the Zcash transaction id`;
    },
  },
  {
    id: 'payment', what: 'That Zcash payment is in the recorded block, deep enough',
    async run(r, { zcash: z }) {
      const { height, blockHash, tip } = await z.zcashTx(r.payment.txid);
      must(height !== null, 'the transaction is in no block');
      must(height === r.payment.height && blockHash === r.payment.blockHash, 'it is in another block');
      const deep = tip - height! + 1;
      must(deep >= r.quote.minConf, `it has ${deep} confirmations`);
      const lines = tapeLines(r.events);
      must(lines.length === r.quote.minConf && lines.every((l, i) => l.n === i + 1 && l.height === height! + i), 'the recorded confirmations name other blocks');
      return `block ${height}, ${group(deep)} confirmations now; asked by this site for you, at testnet.zec.rocks`;
    },
  },
  {
    id: 'onward', what: 'The new address then paid someone, with the gas it was given',
    async run(r, { chain: c }) {
      const o = r.onward!;
      const x = await receiptIn(c, o);
      must(x.ok, 'the transaction failed');
      must(String(x.block) === o.block, 'it is in another block');
      const [t, ...more] = x.transfers;
      must(t !== undefined && more.length === 0 && same(t.from, r.quote.recipient) && same(t.to, o.to) && same(t.amount, o.handle), 'it is not that payment');
      must(x.cost <= BigInt(r.quote.drip), 'it cost more than the gas that came with the order');
      must(BigInt(o.received) === ONWARD && BigInt(o.left) + ONWARD === BigInt(r.arrival.balance), 'the recorded numbers do not add up');
      return `block ${o.block}; it cost ${bnb(x.cost)} tBNB of the ${bnb(BigInt(r.quote.drip))} that came with the dollars. Its amount is a ciphertext, and the two keys that could read it were thrown away`;
    },
  },
  {
    id: 'amounts', what: 'The locked and the paid amount are the quoted one, decrypted now with the published key',
    async run(r, { chain, open }) {
      const key = r.publicOnPurpose.demoCheckerKey;
      must(/^0x[0-9a-f]{64}$/.test(key) && isAddressEqual(privateKeyToAccount(key).address, r.quote.checker as Address), 'the published key is not the checker key of this order');
      const o = await orderOf(chain, r); // the ciphertexts of the order on chain, not of the file
      const reader = await open(key);
      const read = async (handle: Hex) => {
        try {
          return await reader.decrypt(handle, DESK);
        } catch (e) {
          if (isRefusal(e)) throw new Differs('the published key may not read this order');
          throw e;
        }
      };
      const locked = await read(o.locked);
      const paid = await read(o.paid);
      must([locked, paid].every((v) => String(v) === r.quote.payout), `Zama’s network says ${usd(locked)} locked and ${usd(paid)} paid, the quote ${usd(BigInt(r.quote.payout))}`);
      must([r.lock.value, r.paid.value, r.arrival.balance].every((v) => v === r.quote.payout), 'the file says something else than Zama’s network');
      return `${usd(locked)} cUSDCMock locked, ${usd(paid)} paid: what Zama’s network answered this browser, not what the file says`;
    },
  },
  {
    id: 'stranger', what: 'A key made just now is refused',
    async run(r, { chain, open }) {
      const { locked } = await orderOf(chain, r);
      const a = await askAsStranger(open, locked, DESK);
      must(a.kind !== 'read', 'a key made just now could read the locked amount');
      if (a.kind !== 'refused') throw new Error('no answer, which is not a refusal');
      return `refused after ${(a.ms / 1000).toFixed(1)} s: the key is not on the access list of the locked amount on BNB Chain, so the request ends before Zama’s network is asked`;
    },
  },
];

export const checksOf = (r: Recorded) => CHECKS.filter((c) => c.id !== 'onward' || r.onward);

/** A server that keeps silent must not leave the page checking for ever. Long enough for a slow phone to load Zama's code. */
export const PATIENCE_MS = 120_000;
export async function inTime<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, no) => (timer = setTimeout(() => no(new Error(`no answer within ${PATIENCE_MS / 1000} s`)), PATIENCE_MS)))]);
  } finally {
    clearTimeout(timer);
  }
}
export async function runCheck(check: (typeof CHECKS)[number], r: Recorded, d: CheckDeps): Promise<CheckResult> {
  const { id, what } = check;
  try {
    return { id, what, state: 'ok', detail: await inTime(check.run(r, d)) };
  } catch (e) {
    return e instanceof Differs ? { id, what, state: 'failed', detail: e.message } : { id, what, state: 'unavailable', detail: `could not be checked: ${errorText(e)}` };
  }
}
