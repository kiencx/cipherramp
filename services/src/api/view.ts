// What a visitor is told about a run: DESIGN-G2 section 6.1. Without the run secret nothing here may hold an amount, the
// quote, its salt or the memo, and of an order paid from the visitor's own wallet neither the payment nor its opening, nor
// that or when there was one: only what BNB Chain shows to everybody.
import type { Hex } from 'viem';
import { type EventCode, PROBLEMS, type ProblemCode, type RunState, type RunView } from '../../../protocol/api.ts';
import { quoteToJson } from '../core/quote.ts';
import type { DeskDb, OrderRow, PaymentClass, PaymentRow, SettlementRow } from '../desk/db.ts';
import { judge } from '../desk/matching.ts';
import type { Scan } from '../zcash/types.ts';
import type { Run, RunStore } from './store.ts';

/**
 * The payment a run shows: the one that was released, else one that can be, else one whose block was replaced. Judged
 * here by the watcher's rules and not taken from its last verdict: a payment it has recorded, but could not judge yet,
 * must not look like none. One that was not mined for so long that the watcher does not wait for it any more is none; with
 * `scan` null it still counts.
 */
export function paymentOf(db: DeskDb, orderId: Hex, scan: Scan | null = db.watcherReport()?.scan ?? null): PaymentRow | null {
  const settled = db.settlement(orderId);
  if (settled?.note) return db.payment(settled.note);
  const all = db.paymentsFor(orderId);
  const { classes, waiting } = judge(db.order(orderId)!, all, settled !== null, null, scan);
  const as = (...c: PaymentClass[]) => all.find((p) => c.includes(classes.get(p)!));
  return as('EXACT', 'OVERPAID') ?? (waiting ? as('PENDING') : undefined) ?? all.find((p) => p.orphaned) ?? null;
}

/** Whether everybody can see the release of an order on BNB Chain. */
export const isReleased = (run: Run, s: SettlementRow | null): boolean => run.settleBlock !== null || s?.onChain === true;

/** What a stranger is told about an own-wallet order; a code that is not named here is not for strangers. */
const RESERVATION: readonly (EventCode | ProblemCode)[] = ['queued', 'admitted', 'quoted', 'reserve_sent', 'reserve_final', 'reserve_failed', 'no_inventory', 'left', 'expired'];
const RELEASE: readonly (EventCode | ProblemCode)[] = ['settle_sent', 'settle_final', 'done', 'drip_failed'];
/** From these alone it would follow that a payment was seen, or confirmed. */
const PAID_STATES: readonly RunState[] = ['PAID', 'CONFIRMING', 'RELEASE_QUEUED', 'SETTLING'];

/** The same run as a stranger sees it. Until the release is on BNB Chain it stays RESERVED, paid or not. */
function forStrangers(run: Run, order: OrderRow | null, s: SettlementRow | null, now: number): { state: RunState; tells: (c: EventCode | ProblemCode) => boolean } {
  const released = isReleased(run, s);
  // A paid order that can never be released is told as one once its lock should be over: then the chain shows that it was not expired.
  const refused = run.problem === 'recipient_blocked';
  const held = refused && !!order?.reserveTx && now <= order.quote.expiry * 1000;
  return {
    state: !released && (PAID_STATES.includes(run.state) || held) ? 'RESERVED' : run.state,
    tells: (c) => RESERVATION.includes(c) || (released && RELEASE.includes(c)) || (c === 'recipient_blocked' && refused && !held),
  };
}

export interface ViewContext {
  now: number;
  zcashTip: number;
  /** Whether the caller showed the run secret. */
  secret: boolean;
  after: number;
  queue?: { position: number; etaSeconds: number };
}
export function runView(store: RunStore, run: Run, c: ViewContext): RunView {
  const { db } = store;
  const open = run.mode === 'demo' || c.secret;
  const order = run.orderId ? db.order(run.orderId) : null;
  const s = order && db.settlement(order.orderId);
  const { state, tells } = open ? { state: run.state, tells: () => true } : forStrangers(run, order, s, c.now);
  const all = store.events(run.runId).filter((e) => tells(e.code));
  const v: RunView = {
    runId: run.runId, mode: run.mode, seq: all.at(-1)?.seq ?? 0, serverTime: c.now, zcashTip: c.zcashTip, state,
    events: all.filter((e) => e.seq > c.after),
  };
  if (run.state === 'QUEUED' && c.queue) v.queue = c.queue;
  const problem = run.problem && tells(run.problem) ? run.problem : null;
  if (problem) v.problem = { code: problem, text: PROBLEMS[problem] };
  if (state === 'RELEASE_QUEUED' && run.releaseAt !== null) v.releaseAt = run.releaseAt;
  if (!order) return v;

  Object.assign(v, { orderId: order.orderId, recipient: order.quote.recipient, checker: order.quote.checker });
  if (order.reserveTx) v.reserve = { tx: order.reserveTx, block: run.reserveBlock ?? '0', final: run.reservedAt !== null };
  if (c.secret) v.signedQuote = { desk: order.signed.desk, quote: quoteToJson(order.quote), signature: order.signed.signature };
  const p = open ? paymentOf(db, order.orderId) : null;
  if (p) v.payment = { txid: p.txid, pool: p.pool, index: p.index, height: p.height, blockHash: p.blockHash, confirmations: p.height === null ? 0 : (run.tape?.n ?? 0) };
  if (c.secret && run.mode === 'own') {
    const useless = db.paymentsFor(order.orderId).filter((x) => x.class === 'SHORT' || x.class === 'LATE');
    if (useless.length) v.received = useless.map((x) => ({ zat: x.zat.toString(), txid: x.txid, code: x.class === 'SHORT' ? 'payment_short' : 'payment_late' }));
  }
  if (s?.txHash && s.nullifier && (open || isReleased(run, s))) v.settle = { tx: s.txHash, block: run.settleBlock ?? '0', final: s.onChain, nullifier: s.nullifier, dripFailed: run.dripFailed };
  if (open && (run.state === 'SETTLED' || run.problem === 'underpaid') && s?.payKey) v.opening = { payKey: s.payKey };
  return v;
}
