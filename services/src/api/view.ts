// What a visitor is told about a run: DESIGN-G2 section 6.1. Without the run secret nothing here may hold an amount, the
// quote, its salt or the memo, and of an order paid from the visitor's own wallet neither the payment nor its opening.
import type { Hex } from 'viem';
import { type EventCode, PROBLEMS, type ProblemCode, type RunEvent, type RunView } from '../../../protocol/api.ts';
import { quoteToJson } from '../core/quote.ts';
import type { DeskDb, PaymentClass, PaymentRow } from '../desk/db.ts';
import { judge } from '../desk/matching.ts';
import type { Run, RunStore } from './store.ts';

/**
 * The payment a run shows: the one that was released, else one that can be, else one whose block was replaced. Judged
 * here by the watcher's rules and not taken from its last verdict: a payment it has recorded, but could not judge yet,
 * must not look like none.
 */
export function paymentOf(db: DeskDb, orderId: Hex): PaymentRow | null {
  const settled = db.settlement(orderId);
  if (settled?.note) return db.payment(settled.note);
  const all = db.paymentsFor(orderId);
  const { classes } = judge(db.order(orderId)!, all, settled !== null, null);
  const as = (...c: PaymentClass[]) => all.find((p) => c.includes(classes.get(p)!));
  return as('EXACT', 'OVERPAID') ?? as('PENDING') ?? all.find((p) => p.orphaned) ?? null;
}

/** What tells a stranger about the payment of an own-wallet order, or that its amount is not the quoted one. */
const ABOUT_THE_PAYMENT: readonly (EventCode | ProblemCode)[] = ['seen_mempool', 'mined', 'confirmation', 'orphaned', 'payment_short', 'payment_late', 'underpaid'];
const forStrangers = (e: RunEvent): RunEvent[] => (ABOUT_THE_PAYMENT.includes(e.code) ? [] : [e]);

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
  const all = store.events(run.runId);
  const open = run.mode === 'demo' || c.secret;
  const order = run.orderId ? db.order(run.orderId) : null;
  const v: RunView = {
    runId: run.runId, mode: run.mode, seq: all.at(-1)?.seq ?? 0, serverTime: c.now, zcashTip: c.zcashTip, state: run.state,
    events: all.filter((e) => e.seq > c.after).flatMap((e) => (open ? [e] : forStrangers(e))),
  };
  if (run.state === 'QUEUED' && c.queue) v.queue = c.queue;
  const problem = run.problem && (open || !ABOUT_THE_PAYMENT.includes(run.problem)) ? run.problem : null;
  if (problem) v.problem = { code: problem, text: PROBLEMS[problem] };
  if (run.state === 'RELEASE_QUEUED' && run.releaseAt !== null) v.releaseAt = run.releaseAt;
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
  const s = db.settlement(order.orderId);
  if (s?.txHash && s.nullifier) v.settle = { tx: s.txHash, block: run.settleBlock ?? '0', final: s.onChain, nullifier: s.nullifier, dripFailed: run.dripFailed };
  if (open && (run.state === 'SETTLED' || run.problem === 'underpaid') && s?.payKey) v.opening = { payKey: s.payKey };
  return v;
}
