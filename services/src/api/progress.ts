// How far a run is, worked out from what the watcher, the payer and the chain have recorded: DESIGN-G2 sections 6.2 and 8.
// A pure function of the facts, so a process that was killed at any moment comes to the same answer again.
import type { EventCode, ProblemCode, RunState } from '../../../protocol/api.ts';
import type { Hold, OrderRow, PaymentRow, SettlementRow } from '../desk/db.ts';
import type { Job } from '../payer/service.ts';
import type { NewEvent, Run, RunPatch, Tape } from './store.ts';

/** Section 8: a reservation that takes longer is given up, and does not count against the visitor. */
export const RESERVE_LIMIT_MS = 90_000;
/** Reservations are sent one after the other, so each one that can be served before it gives a run so much more time. */
export const RESERVE_TURN_MS = 30_000;
/**
 * When a run that is admitted now is given up. `ahead` runs are reserving. The turn goes to the one whose time ends first
 * (Outbox.inTurn), so they come before it, and one more that took the turn while this one was not ready for it.
 */
export const reserveBy = (now: number, ahead: number): number => now + RESERVE_LIMIT_MS + (ahead + 1) * RESERVE_TURN_MS;
/** What is left at least when its transaction is final: the final block and the decryption of the lock (QuoteService). */
export const LOCK_READ_MS = 90_000;
/** Section 7.2: the browser has this long to check the lock and ask for the payment. */
export const PAY_LIMIT_MS = 120_000;
/** A paid and confirmed order that is not released for so long is one the visitor is told about. */
export const RELEASE_SLOW_MS = 180_000;
/** Blocks past the last allowed one after which a payment that was not seen in time did not happen. */
export const LATE_BLOCKS = 2;

export interface Mined {
  block: string;
  dripFailed: boolean;
}
export interface Facts {
  now: number;
  order: OrderRow | null;
  /** The payment that is or can be released (view.ts, paymentOf), and every one whose memo names the order. */
  payment: PaymentRow | null;
  payments: PaymentRow[];
  settlement: SettlementRow | null;
  job: Job | null;
  /** The open transaction of the reserver is the one of this order. */
  reserveOpen: boolean;
  reserveMined: Mined | null;
  settleMined: Mined | null;
  /** The watcher's wallet. */
  scan: { height: number; complete: boolean };
  /** New Zcash blocks cannot be seen: the server or the watcher does not answer. */
  zcashDown: boolean;
  /** Unix seconds until which the contract's hourly limit is used up. */
  limitedUntil: number | null;
  hold: Hold | null;
}
export interface Step {
  patch: RunPatch;
  events: NewEvent[];
}

/**
 * A release counts as done once it is final on chain. What arrived is read after that, and Zama's relayer may take its
 * time. Should it be less than the quote, the run that was called done failed after all.
 */
export const UNDERPAID: Step = { patch: { state: 'FAILED', problem: 'underpaid' }, events: [{ code: 'underpaid' }] };

/** What changes now for a run that was admitted and is not over. `past`: the events it has already. */
export function progress(run: Run, past: readonly NewEvent[], f: Facts): Step {
  const had = new Set<EventCode>(past.map((e) => e.code));
  const events: NewEvent[] = [];
  const patch: RunPatch = {};
  const once = (code: EventCode, data?: NewEvent['data']) => {
    if (had.has(code)) return;
    had.add(code);
    events.push({ code, ...(data && { data }) });
  };
  const set = <K extends keyof RunPatch>(k: K, v: RunPatch[K]) => {
    if (JSON.stringify(run[k]) !== JSON.stringify(v)) patch[k] = v;
  };
  const end = (state: RunState, problem: ProblemCode & EventCode, counts = true): Step => {
    once(problem);
    set('state', state);
    set('problem', problem);
    if (!counts) set('counts', false);
    return { patch, events };
  };

  // -- The reservation
  const { order: o, now } = f;
  if (o) once('quoted');
  if (o?.reserveTx) once('reserve_sent');
  if (f.reserveMined) set('reserveBlock', f.reserveMined.block);
  if (!o || o.state === 'QUOTED' || o.state === 'RESERVE_SENT') {
    // Its dollars are being locked: whoever ends the run now leaves them locked for nobody. The outbox decides in the end.
    if (f.reserveOpen) set('reserveBy', Math.max(run.reserveBy!, now + LOCK_READ_MS));
    else if (now > run.reserveBy!) return end('FAILED', 'reserve_failed', false);
    set('state', 'RESERVING');
    return { patch, events };
  }
  if (o.state === 'RESERVE_FAILED') return end('FAILED', 'reserve_failed', false);
  once('reserve_final');
  const reservedAt = run.reservedAt ?? now;
  set('reservedAt', reservedAt);
  if (o.state === 'NO_INVENTORY') return end('NO_INVENTORY', 'no_inventory', false);
  const expired = o.state === 'EXPIRE_SENT' || o.state === 'EXPIRED';

  // -- The payment
  const demo = run.mode === 'demo';
  if (demo && run.payAt === null) {
    if (expired || now - reservedAt > PAY_LIMIT_MS) return end('ABANDONED', 'abandoned');
    set('state', 'RESERVED');
    return { patch, events };
  }
  const p = f.payment;
  // After a restart the watcher can be the first to say so. An `unknown` job names what was signed; it may never have left.
  if (demo && ((f.job?.txid && f.job.state !== 'unknown') || p)) once('pay_broadcast');
  const counts = p !== null && !p.orphaned;
  if (counts && p.height === null) once('seen_mempool');
  const { minConf, payByHeight } = o.quote;
  const releasing = o.state === 'SETTLE_SENT' || o.state === 'SETTLED' || o.state === 'UNDERPAID';
  let tape: Tape | null = run.tape;
  const height = p?.height ?? null;
  if (tape && (height !== tape.height || (tape.hash !== null && p!.blockHash !== null && tape.hash !== p!.blockHash))) {
    events.push({ code: 'orphaned', data: { height: tape.height } });
    tape = null;
  }
  if (p && height !== null) {
    if (!tape) {
      events.push({ code: 'mined', data: { height } });
      tape = { height, hash: p.blockHash, n: 1 };
    }
    const counted = releasing || o.state === 'CONFIRMED' ? minConf : f.scan.complete ? Math.min(minConf, f.scan.height - height + 1) : 0;
    for (let n = tape.n + 1; n <= counted; n++) events.push({ code: 'confirmation', data: { height: height + n - 1, n } });
    tape = { height, hash: tape.hash ?? p.blockHash, n: Math.max(tape.n, counted) };
  }
  set('tape', tape);

  // -- The release
  if (releasing) {
    once('settle_sent');
    const s = f.settlement;
    if (f.settleMined) {
      set('settleBlock', f.settleMined.block);
      set('dripFailed', f.settleMined.dripFailed);
    }
    // Only with its block: from there the page reads the transaction, and whether the gas arrived.
    if (s?.onChain && (f.settleMined || !s.txHash)) {
      if (f.settleMined?.dripFailed) once('drip_failed');
      once('settle_final');
      if (o.state === 'UNDERPAID') return end('FAILED', 'underpaid');
      once('done');
      set('problem', f.settleMined?.dripFailed ? 'drip_failed' : null);
      set('state', 'SETTLED');
      return { patch, events };
    }
    set('state', 'SETTLING');
  } else if (o.state === 'CONFIRMED') {
    if (f.hold === 'recipient_blocked') return end('FAILED', 'recipient_blocked');
    if (f.limitedUntil !== null && f.limitedUntil * 1000 > now) {
      const releaseAt = f.limitedUntil * 1000;
      if (run.releaseAt !== releaseAt) events.push({ code: 'release_queued', data: { releaseAt } });
      set('releaseAt', releaseAt);
      set('state', 'RELEASE_QUEUED');
    } else set('state', 'SETTLING');
  } else if (expired) return end('EXPIRED', 'expired');
  else if (counts) set('state', height === null ? 'PAID' : 'CONFIRMING');
  else if (!demo) set('state', 'RESERVED');
  else if (f.job?.state === 'not_paid' || (f.scan.complete && f.scan.height > payByHeight + LATE_BLOCKS)) return end('NOT_PAID', 'not_paid');
  else set('state', had.has('pay_broadcast') ? 'PAID' : 'PAYING');

  // -- What the visitor should know meanwhile
  const state = patch.state ?? run.state;
  const waited = now - (state === run.state ? run.stateAt : now);
  const seen = (c: PaymentRow['class']) => f.payments.some((x) => x.class === c);
  const released = state === 'SETTLING' || state === 'RELEASE_QUEUED';
  let problem: ProblemCode | null = null;
  if (released && state !== 'RELEASE_QUEUED' && (f.hold !== null || waited > RELEASE_SLOW_MS)) problem = 'release_delayed';
  else if (!released && f.zcashDown) problem = 'zcash_unreachable';
  else if (!demo && !counts && seen('SHORT')) problem = 'payment_short';
  else if (!demo && !counts && seen('LATE')) problem = 'payment_late';
  if (problem !== run.problem) {
    if (run.problem === 'zcash_unreachable') events.push({ code: 'zcash_back' });
    if (problem === 'zcash_unreachable') events.push({ code: problem });
    else if (problem) once(problem);
  }
  set('problem', problem);
  return { patch, events };
}
