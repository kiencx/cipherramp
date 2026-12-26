// What the slip shows, independent of where it comes from: a run of this tab, somebody else's run, or the recorded one.
// Only things that have happened are in the model; a block is printed when its part of the model exists.
import type { Address, Hex } from 'viem';
import { ONWARD } from './config';
import { clock, errorText, group, mmss, usd, zec } from './format';
import { isShieldedPool, nullifierOf } from '@cipherramp/protocol/nullifier';
import { isOver, type RunEvent, type RunView } from '@cipherramp/protocol/api';
import { MIN_CONF, onlySeen, type Onward, type Snapshot, TIP_STALE_MS } from './run-session';

export interface TapeLine {
  height: number;
  /** 1 for the block that holds the payment. Null when the block was replaced. */
  n: number | null;
  at: number | null;
}
export type Read = 'checking' | 'ok' | 'no';
export interface SlipModel {
  /** `own`: the keys are in this browser. */
  kind: 'own' | 'watched' | 'recorded';
  /** An order of /pay: the visitor's own Zcash wallet pays, and the address is one they entered. */
  visitorPays: boolean;
  startedAt: number | null;
  recipient?: Address;
  orderId?: Hex;
  queue?: { position: number; etaSeconds: number };
  waitingForQuote: boolean;
  quote?: { at: number | null; zatoshi: bigint; payout: bigint; drip: bigint; signed: Read };
  /** `checked`: this browser read it itself from a chain. Until then it is what the desk says, and shown as that. */
  lock?: { checked: boolean; at: number | null; tx: Hex | null; finalAt: number | null; expiry: number | null; handle: Hex | null; value: bigint | null; read: Read; readAt: number | null };
  /** `block`: where this browser found the payment itself. */
  pay?: { checked: boolean; block: number | null; at: number | null; txid: string | null; seenAt: number | null; mined: boolean; /** The browser has looked and found something else than the desk says. */ refused: boolean; zatoshi: bigint | null; memo: string | null; payTo: string | null };
  /** The payment request, only while this browser would still ask for the payment. */
  request?: Window & { payTo: string; zatoshi: bigint; memo: string; payByHeight: number };
  /** Own orders: payments that arrived for this order and cannot release it, as the desk reports them. */
  received?: { zatoshi: bigint; txid: string; code: 'payment_short' | 'payment_late' }[];
  tape?: { checked: boolean; lines: TapeLine[]; confirmations: number; need: number; doneAt: number | null; broadcastAt: number | null };
  /** `named`: the release names this very payment, computed here. */
  release?: { checked: boolean; named: boolean; at: number | null; tx: Hex | null; finalAt: number | null };
  /** `balance`: read with the recipient's key. `receipt`: the released amount, read with the checker key. */
  arrival?: { at: number | null; what: 'balance' | 'receipt'; handle: Hex | null; value: bigint | null; gas: bigint | null; read: Read };
  /** "Pay with it": the payment from the new address, which the visitor may make in this tab. */
  onward?: Onward;
  /** The recorded run: when that payment was final and read. */
  onwardAt?: number | null;
  /** Seconds from the click to the end of the run. */
  seconds: number | null;
  over: boolean;
}

const at = (s: { events: Snapshot['events'] }, code: string) => s.events.find((e) => e.code === code)?.at ?? null;

/** One line per Zcash block, in the order the desk reported them. A replaced block stays, struck through. */
export function tapeLines(events: readonly Omit<RunEvent, 'seq'>[]): TapeLine[] {
  const lines: TapeLine[] = [];
  for (const e of events) {
    const height = Number(e.data?.height);
    if (!Number.isSafeInteger(height)) continue;
    if (e.code === 'orphaned') for (const l of lines) l.n = l.height >= height ? null : l.n;
    const n = e.code === 'mined' ? 1 : e.code === 'confirmation' ? Number(e.data?.n) : 0;
    if (n >= 1 && !lines.some((l) => l.n === n)) lines.push({ height, n, at: e.at });
  }
  return lines;
}

/** Fewer blocks than this are not enough for a payment to be sent and mined in time. */
const MIN_BLOCKS_LEFT = 4;
/** After its stated time the lock of an unpaid order goes back to the desk; slow blocks can make that come first. */
const MIN_SECONDS_LEFT = 5 * 60;

export interface Window {
  state: 'open' | 'over' | 'height-asked' | 'height-unknown' | 'desk-silent' | 'desk-blind';
  left: number | null;
  /** Something arrived already that cannot release the order. One exact payment in time still can. */
  again: boolean;
  /** A payment that was seen and is in no Zcash block. It may be somebody else's, and never get into one. */
  seen: string | null;
}
/** Own orders: may the visitor still pay? Null when there is nothing to pay (yet, or any more). */
export function payWindow(s: Snapshot, stale = TIP_STALE_MS, local = Date.now()): Window | null {
  if (!s.owned || s.mode !== 'own' || !s.accepted || !s.signed || s.lock.state !== 'ok' || s.arrival.state !== 'waiting') return null;
  const unmined = s.view && onlySeen(s.view) ? s.view.payment!.txid : null;
  if (s.view && (s.view.payment && !unmined || s.view.state !== 'RESERVED' && !(s.view.state === 'PAID' && unmined))) return null;
  const again = Boolean(s.view?.received?.length || s.view?.problem?.code === 'payment_short' || s.view?.problem?.code === 'payment_late');
  const say = (state: Window['state'], left: number | null = null): Window => ({ state, left, again, seen: unmined });
  if (s.lost || !s.view || s.phase !== 'running') return say('desk-silent');
  // A payment was already too late: so is every later one, whatever height a public server names.
  if (!s.accepted.open || s.view.problem?.code === 'payment_late' || s.view.received?.some((r) => r.code === 'payment_late')) return say('over');
  if (s.view.problem?.code === 'zcash_unreachable') return say('desk-blind');
  if (!s.tip && !s.tipMissed) return say('height-asked');
  if (!s.tip || local - s.tip.local > stale) return say('height-unknown');
  const q = s.signed.quote;
  const left = q.payByHeight - s.tip.height;
  return say(left < MIN_BLOCKS_LEFT || q.expiry - s.tip.chainTime < MIN_SECONDS_LEFT ? 'over' : 'open', left);
}

export function fromSession(s: Snapshot, stale?: number): SlipModel {
  const v = s.view;
  const q = s.signed?.quote;
  const lines = tapeLines(s.events);
  const visitorPays = s.mode === 'own';
  const m: SlipModel = {
    kind: s.owned ? 'own' : 'watched', visitorPays, startedAt: s.startedAt, recipient: s.recipient ?? v?.recipient, orderId: q?.orderId ?? v?.orderId,
    waitingForQuote: s.phase === 'starting' || v?.state === 'RESERVING', seconds: null, over: false,
  };
  if (!v && !s.accepted) return m;
  if (v?.state === 'QUEUED') return { ...m, queue: v.queue, waitingForQuote: false };
  if (q) m.quote = { at: at(s, 'quoted'), zatoshi: q.zatoshi, payout: q.payout, drip: q.drip, signed: 'ok' };
  // For this browser's own run nothing goes past the quote before the browser has accepted it.
  if (s.owned && !q) return m;
  const finalAt = v?.reserve?.final || s.accepted ? (at(s, 'reserve_final') ?? s.startedAt) : null;
  const { proof } = s;
  const p = v?.payment;
  const { seen } = proof;
  // The transaction the desk names is where the desk says. That it pays for this order only the whole check shows.
  const found = Boolean(p && seen && proof.state !== 'refused' && seen.txid === p.txid && seen.height === p.height && seen.blockHash === p.blockHash);
  if (v?.reserve || q) {
    m.lock = {
      checked: s.lock.state === 'ok' || (!s.owned && proof.released),
      at: at(s, 'reserve_sent') ?? at(s, 'quoted'), tx: s.accepted?.reserveTx ?? v?.reserve?.tx ?? null, finalAt, expiry: q?.expiry ?? null, handle: s.lock.handle, value: s.lock.value,
      read: s.lock.state === 'ok' ? 'ok' : s.lock.state === 'checking' || s.lock.state === 'waiting' ? 'checking' : 'no', readAt: null,
    };
  }
  const window = payWindow(s, stale);
  if (window && q) m.request = { ...window, payTo: q.payTo, zatoshi: q.zatoshi, memo: q.memo, payByHeight: q.payByHeight };
  if (visitorPays && s.owned && v?.received?.length) m.received = v.received.map((r) => ({ zatoshi: BigInt(r.zat), txid: r.txid, code: r.code }));
  const payAsked = s.pay === 'asked' || s.pay === 'asking' || Boolean(v?.payment) || at(s, 'pay_accepted') !== null;
  if (payAsked) {
    m.pay = {
      checked: found && proof.state === 'ok', block: found ? seen!.height : null,
      at: at(s, 'pay_accepted') ?? at(s, 'seen_mempool') ?? at(s, 'mined'), txid: v?.payment?.txid ?? null, seenAt: at(s, 'seen_mempool') ?? at(s, 'mined'), mined: lines.some((l) => l.n === 1), refused: proof.state === 'refused',
      zatoshi: q?.zatoshi ?? null, memo: q?.memo ?? null, payTo: q?.payTo ?? null,
    };
  }
  if (v?.payment) {
    const need = q?.minConf ?? MIN_CONF;
    m.tape = {
      checked: found && proof.state === 'ok',
      lines, confirmations: Math.max(0, ...lines.map((l) => l.n ?? 0)), need, doneAt: lines.find((l) => l.n === need)?.at ?? null,
      broadcastAt: at(s, 'pay_broadcast') ?? at(s, 'seen_mempool'),
    };
  }
  const readOnChain = s.accepted && !v?.settle && s.arrival.state !== 'waiting';
  if (v?.settle || v?.state === 'SETTLING' || readOnChain) {
    m.release = { checked: proof.released || s.arrival.state === 'ok', named: Boolean(p) && proof.state === 'ok', at: at(s, 'settle_sent'), tx: v?.settle?.tx ?? null, finalAt: v?.settle?.final ? (at(s, 'settle_final') ?? null) : null };
  }
  if (s.owned && (v?.settle?.final || readOnChain)) {
    m.arrival = {
      at: at(s, 'settle_final'), handle: s.arrival.handle, value: s.arrival.value, gas: v?.settle?.dripFailed ? 0n : s.arrival.gas, what: visitorPays ? 'receipt' : s.arrival.what,
      read: s.arrival.state === 'ok' ? 'ok' : s.arrival.state === 'refused' || s.arrival.state === 'unavailable' ? 'no' : 'checking',
    };
    if (!visitorPays && s.arrival.state === 'ok' && !v?.settle?.dripFailed) m.onward = s.onward;
  }
  const end = at(s, 'done') ?? at(s, 'settle_final');
  if (v?.state === 'SETTLED' && end !== null && s.startedAt !== null) m.seconds = Math.round((end - s.startedAt) / 1000);
  m.over = (v?.state === 'SETTLED' && !s.owned) || s.arrival.state === 'ok';
  return m;
}

/** What "Pay with it" says while it is not done, and the button it offers. The done payment has a table instead. */
export function onwardWords(o: Onward): { text: string; button: string | null } {
  switch (o.state) {
    case 'no': return { text: '', button: `Pay ${usd(ONWARD)}, encrypted` };
    case 'encrypting': return { text: 'Your browser encrypts the amount. This can take half a minute; the first time it loads several MB.', button: null };
    case 'sent': return { text: 'Signed and sent. Waiting until BNB Chain has made it final…', button: null };
    case 'reading': return { text: 'Final. Your browser decrypts both sides…', button: null };
    case 'failed': return { text: `Not paid: ${o.why}. Nothing was sent, and your balance is there.`, button: 'Try again' };
    case 'unavailable':
      return o.final
        ? { text: 'Mined and final on BNB Chain. Your browser cannot show the numbers yet: Zama’s testnet or a public server is not answering.', button: 'Read again' }
        : { text: 'Signed and sent, not confirmed yet. This page sends the same transaction again, never a second one.', button: 'Look again' };
    case 'reverted': return { text: 'The token refused this payment. Nothing moved; a little gas was used. This address cannot try again in this run.', button: null };
    case 'zero': return { text: 'Mined, but the token moved an encrypted zero. It does that instead of failing when a balance does not cover the amount. Your balance is unchanged.', button: null };
    case 'wrong': return { text: 'Your browser does not confirm this payment: the two balances do not add up.', button: null };
    case 'elsewhere': return { text: 'This address has already sent its one payment, from another tab or window. This page does not make a second one.', button: null };
    case 'ok': return { text: 'Paid. This address never held BNB before this run, and it paid its own gas.', button: null };
  }
}

export interface Notice {
  text: string;
  action?: 'again' | 'retry-lock' | 'retry-arrival' | 'retry-proof';
  /** A run that ended without its result, as against one that is only late. */
  end: boolean;
}

const UNDERPAID = 'The release went through, but it moved less than the quoted amount. This run failed. The fault is the desk’s, and its owner is told.';

/** A reservation is usually final within 20 seconds of being sent. */
export const SLOW_RESERVE_MS = 60_000;

/** The words of docs/DESIGN-G2.md section 8 for a run of this tab; null when all is well. */
export function noticeFor(s: Snapshot, now: number, stale?: number): Notice | null {
  const v = s.view;
  const own = s.mode === 'own';
  if (v?.settle?.final && s.proof.state === 'refused') return { text: `Your browser does not confirm what the desk says about this run: ${s.proof.why}.`, action: 'retry-proof', end: true };
  const doubt: Notice | null = s.proof.state === 'unavailable' ? { text: `Not checked: ${s.proof.why}. What this slip says about the payment on Zcash is the word of the desk.`, action: 'retry-proof', end: false } : null;
  if (own && s.arrival.state === 'ok') return doubt;
  if (s.phase === 'gone') {
    if (!s.accepted) return { text: 'The desk does not know this run.', end: true, action: s.owned && !own ? 'again' : undefined };
    return { text: 'The desk does not know this order any more. Your browser can still look for its release on BNB Chain.', action: 'retry-arrival', end: true };
  }
  if (!v) return s.lost ? { text: 'The live desk is not answering. This page keeps asking.', end: false } : null;
  if (!s.owned) return watchedNotice(v, now) ?? doubt;
  const why = (f: readonly { why: string }[]) => f.map((x) => x.why).join('; ');

  if (s.quote.state === 'refused') return { text: `Your browser refused this quote: ${why(s.quote.failed)}. Nothing was paid.`, action: 'again', end: true };
  if (s.lock.state === 'zero') return { text: 'The desk cannot fill this order right now. Your browser saw a lock of 0 and did not pay.', action: 'again', end: true };
  // A payment that is in no block yet may be somebody else's. The visitor cannot have paid before the request was shown.
  const seenOnly = onlySeen(v);
  const mayBePaid = Boolean(v.payment) && !(seenOnly && !s.accepted);
  if (s.lock.state === 'refused' && !mayBePaid) return { text: `Your browser refused this order: ${why(s.lock.failed)}. Nothing was paid.`, action: 'again', end: true };
  if (s.gaveUp || v.problem?.code === 'reserve_failed') return { text: 'The reservation did not complete. Nothing was paid.', action: 'again', end: true };
  // Two ways a payment from the visitor's own wallet cannot release the order (4.1), then the ends of a run.
  if (own && v.state === 'RESERVED' && !seenOnly && payWindow(s, stale)?.again) return unfitting(s, payWindow(s, stale)!);
  if (v.problem?.code === 'left') return { text: 'This run was given up before it began. Nothing was paid.', action: 'again', end: true };
  switch (v.state) {
    case 'NO_INVENTORY':
      return { text: 'The desk cannot fill this order right now. Nothing was paid.', action: 'again', end: true };
    case 'NOT_PAID':
      return { text: 'This run was not paid: the payment could not be sent in time. Nothing was lost.', action: 'again', end: true };
    case 'ABANDONED':
      return { text: 'This run was given up: your browser did not ask for the payment in time. Nothing was paid. The lock returns to the desk when its time is over.', action: 'again', end: true };
    case 'EXPIRED':
      return own && v.received?.length
        ? { text: 'This order is over. What arrived for it could not release it, and the lock went back to the desk. Nothing is refunded automatically, and a payment that comes now is not released either.', action: 'again', end: true }
        : own
        ? { text: 'This order is over: the desk saw no payment for it in a block in time, and the lock went back to the desk. A payment that comes now is not released and not refunded automatically.', action: 'again', end: true }
        : { text: 'This order expired without a release. The lock went back to the desk.', action: 'again', end: true };
    case 'FAILED':
      if (v.problem?.code === 'underpaid') return { text: UNDERPAID, action: 'again', end: true };
      if (v.problem?.code !== 'recipient_blocked') return { text: 'This run stopped because of a problem on the desk’s side.', action: 'again', end: true };
  }
  if (s.accepted && (!v.payment || seenOnly) && s.lock.state === 'unavailable') {
    return { text: 'Your browser cannot read the lock again right now, so it does not show the payment request.', action: 'retry-lock', end: false };
  }
  if (s.lock.state === 'unavailable' && !mayBePaid) {
    return s.lock.failed.some((f) => f.field === 'lock')
      ? { text: 'Your browser could not decrypt the lock (Zama’s testnet relayer is not answering). Nothing was paid.', action: 'retry-lock', end: false }
      : { text: `Your browser could not finish its checks (${why(s.lock.failed)}). Nothing was paid.`, action: 'retry-lock', end: false };
  }
  if (s.quote.state === 'unavailable') return { text: `Your browser cannot check the quote yet (${why(s.quote.failed)}). Nothing was paid. It keeps trying.`, end: false };
  if (s.arrival.state === 'unavailable') {
    if (own) return { text: 'Released on BNB Chain. Your browser cannot read the receipt yet: a public server is not answering.', action: 'retry-arrival', end: false };
    return { text: 'Released on BNB Chain. The decryption service is not answering, so your browser cannot show the number yet.', action: 'retry-arrival', end: false };
  }
  if (s.arrival.state === 'refused') return { text: `Your browser does not confirm the result: ${s.arrival.why}.`, action: 'retry-arrival', end: true };
  if (v.state === 'RELEASE_QUEUED' && v.releaseAt) {
    return {
      text: `Paid and confirmed. The desk’s on-chain release limit for this hour is used up. It is a safety limit against a stolen key. Release at ${clock(v.releaseAt)} UTC, in ${mmss((v.releaseAt - now) / 1000)}.`,
      end: false,
    };
  }
  switch (v.problem?.code) {
    case 'zcash_unreachable':
      if ((v.payment && !seenOnly) || at(s, 'pay_broadcast') !== null) return { text: 'Your payment is sent. We cannot see new Zcash blocks right now. The desk releases as soon as it can; your dollars stay locked for you.', end: false };
      return own
        ? { text: 'The desk cannot see new Zcash blocks right now. Do not pay until it can. If you have paid already, the block your payment is in counts, not the moment the desk sees it.', end: false }
        : { text: 'We cannot see new Zcash blocks right now. The desk goes on as soon as it can; your dollars stay locked for you.', end: false };
    case 'release_delayed':
      return { text: 'Paid and confirmed. The release is delayed by a problem on our side. Your dollars stay locked for you.', end: false };
    case 'recipient_blocked':
      return { text: 'The token’s administrator has blocked this address; the release cannot go through.', end: true };
  }
  if (v.settle?.final && v.settle.dripFailed) return { text: 'Your dollars arrived. The desk had no gas left to add, so this address cannot send yet.', end: false };
  if (s.pay === 'refused' && !v.payment) return { text: 'The desk did not accept the request to pay. Nothing was paid.', action: 'again', end: true };
  if (s.lost) return { text: 'The live desk is not answering. This page keeps asking.', end: false };
  const sent = at(s, 'reserve_sent');
  if (v.state === 'RESERVING' && sent !== null && now - sent > SLOW_RESERVE_MS) {
    return { text: 'The desk has sent the reservation, but BNB Chain testnet has not confirmed it yet. Nothing was paid, and nothing will be until your browser has checked the lock.', end: false };
  }
  return doubt;
}

/** What arrived was too little or too late. States what is true, and does not ask for another payment. */
function unfitting(s: Snapshot, w: Window): Notice {
  const q = s.signed!.quote;
  const late = s.view!.problem?.code === 'payment_late' || s.view!.received?.some((r) => r.code === 'payment_late');
  const short = s.view!.received?.filter((r) => r.code === 'payment_short') ?? [];
  const what = late
    ? 'Your payment was mined after the last allowed block.'
    : short.length === 1 ? `A payment of ${zec(BigInt(short[0]!.zat))} test ZEC arrived; the quote asks for ${zec(q.zatoshi)}.` : 'What arrived is smaller than the quoted amount. Payments are not added up.';
  const rest: Record<Window['state'], string> = {
    open: `The order itself is still open: one new payment of the full amount, with the same memo, mined up to block ${group(q.payByHeight)}, would still release it. You do not have to pay again.`,
    over: late ? 'No other payment can release it any more. Do not pay this order again.' : 'Too little time is left for another payment. Do not pay this order again.',
    'height-asked': 'Your browser is looking up how much time is left. Do not pay this order again before it knows.',
    'height-unknown': 'Your browser cannot tell how much time is left. Do not pay this order again unless it can.',
    'desk-silent': 'The live desk is not answering. Do not pay this order again now.',
    'desk-blind': 'The desk cannot see new Zcash blocks right now. Do not pay this order again now.',
  };
  return { text: `${what} It cannot release this order, and it is not refunded automatically. ${rest[w.state]}`, end: false };
}

function watchedNotice(v: RunView, now: number): Notice | null {
  const say = (text: string, end = true): Notice => ({ text, end });
  if (v.problem?.code === 'left') return say('This run was given up before it began. Nothing was paid.');
  switch (v.state) {
    case 'NO_INVENTORY': return say('The desk could not fill this order. Nothing was paid.');
    case 'NOT_PAID': return say('This run was not paid: the payment could not be sent in time.');
    case 'ABANDONED': return say('This run was given up before the payment.');
    case 'EXPIRED': return say('This order expired without a release.');
    case 'FAILED': return say(v.problem?.code === 'underpaid' ? UNDERPAID : 'This run stopped because of a problem.');
    case 'RELEASE_QUEUED': return v.releaseAt ? say(`Paid and confirmed. The desk’s on-chain release limit for this hour is used up. Release at ${clock(v.releaseAt)} UTC, in ${mmss((v.releaseAt - now) / 1000)}.`, false) : null;
    default: return null;
  }
}

/** What a third party needs to check the run again. Holds no key; it does hold the amounts of this one order. */
export function receiptOf(s: Snapshot, mock: boolean): Record<string, unknown> | null {
  const v = s.view;
  if (!s.signed || !v?.reserve || !v.payment || !v.settle) return null;
  const { txid, pool, index } = v.payment;
  let nullifier: string | null = null;
  try {
    if (v.opening && isShieldedPool(pool)) nullifier = nullifierOf(s.signed.desk, { txid, pool, index, payKey: v.opening.payKey });
  } catch (e) {
    nullifier = errorText(e);
  }
  return {
    schema: 'cipherramp/receipt/1', ...(mock ? { mock: true, warning: 'Made by the mock API. Nothing in this file happened on any chain.' } : {}),
    chainId: 97, desk: s.signed.desk, quote: s.signed.quote, signature: s.signed.signature,
    reserve: { tx: v.reserve.tx, block: v.reserve.block }, lock: { handle: s.lock.handle, value: s.lock.value }, payment: v.payment, opening: v.opening ?? null,
    settle: { tx: v.settle.tx, block: v.settle.block, nullifier: v.settle.nullifier, nullifierComputedHere: nullifier },
    recipient: s.arrival.what === 'receipt' ? { paidHandle: s.arrival.handle, paid: s.arrival.value } : { balanceHandle: s.arrival.handle, balance: s.arrival.value, gasBalance: s.arrival.gas },
    ...(s.onward.tx ? { onward: { state: s.onward.state, tx: s.onward.tx, block: s.onward.block, to: s.onward.to, handle: s.onward.handle, left: s.onward.left, received: s.onward.received } } : {}),
  };
}
