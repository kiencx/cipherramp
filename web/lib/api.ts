// This site's own API (docs/DESIGN-G2.md 6.1). Answers are checked for form here, so that nothing of another shape
// reaches a link or a comparison; whether they are true is for lib/taker.ts.
import { isAddress } from 'viem';
import { type CreateRun, RUN_STATES, type RunEvent, type RunView, type Status } from '@cipherramp/protocol/api';

export type Created =
  | { ok: true; view: RunView }
  | { ok: false; kind: Refusal; retryAt: number | null; reason?: string };
/** `visitor`: this network's runs of today are used up. `open`: one of its runs is not over. `often`: too many requests. */
export type Refusal = 'visitor' | 'open' | 'often' | 'global' | 'queueFull' | 'paused' | 'unavailable' | 'rejected';
/** What the forwarder says when the machine is silent, or there is none. Every other reason of a 503 is the desk's own. */
const SILENT = /^the live desk is not/;
export type Got = { ok: true; view: RunView } | { ok: false; kind: 'gone' | 'unavailable' };
/** /status does without the list of finished runs when it is missing or malformed; the front page never needs it. */
export type FullStatus = Omit<Status, 'recent'> & { recent?: Status['recent'] };
export interface Api {
  status(): Promise<FullStatus | null>;
  create(run: CreateRun): Promise<Created>;
  get(id: string, after: number, secret?: string): Promise<Got>;
  pay(id: string, secret: string): Promise<'accepted' | 'refused' | 'unavailable'>;
  leave(id: string, secret: string): Promise<void>;
  zcashTip(): Promise<number>;
  /** Read by this site itself from a public Zcash server, not by the desk. */
  zcashTx(txid: string): Promise<ZcashTx>;
}
export interface ZcashTx {
  height: number | null;
  blockHash: string | null;
  tip: number;
}

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const count = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const hash = (v: unknown) => typeof v === 'string' && /^0x[0-9a-f]{64}$/i.test(v);
const hex64 = (v: unknown) => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);
export const isRunId = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{32}$/.test(v);

/** null when anything has another form than 6.1 says. The quote is left as it is: lib/taker.ts parses it strictly. */
export function parseRunView(v: unknown): RunView | null {
  if (!isObject(v) || !isRunId(v.runId) || !count(v.seq) || !count(v.serverTime) || !count(v.zcashTip)) return null;
  if (v.mode !== 'demo' && v.mode !== 'own') return null;
  if (!(RUN_STATES as readonly unknown[]).includes(v.state) || !Array.isArray(v.events)) return null;
  const optional = (x: unknown, good: (x: unknown) => boolean) => x === undefined || good(x);
  const tx = (x: unknown) => isObject(x) && hash(x.tx) && typeof x.block === 'string' && /^\d{1,20}$/.test(x.block) && typeof x.final === 'boolean';
  const good =
    optional(v.queue, (q) => isObject(q) && count(q.position) && count(q.etaSeconds)) &&
    optional(v.orderId, hash) && optional(v.recipient, (a) => typeof a === 'string' && isAddress(a)) &&
    optional(v.checker, (a) => typeof a === 'string' && isAddress(a)) && optional(v.reserve, tx) &&
    optional(v.payment, (p) => isObject(p) && hex64(p.txid) && typeof p.pool === 'string' && count(p.index) && (p.height === null || count(p.height)) && (p.blockHash === null || hex64(p.blockHash)) && count(p.confirmations)) &&
    optional(v.settle, (s) => tx(s) && hash((s as Json).nullifier) && typeof (s as Json).dripFailed === 'boolean') &&
    optional(v.received, (l) => Array.isArray(l) && l.length <= 100 && l.every((r: unknown) => isObject(r) && typeof r.zat === 'string' && /^\d{1,16}$/.test(r.zat) && hex64(r.txid) && (r.code === 'payment_short' || r.code === 'payment_late'))) &&
    optional(v.releaseAt, count) && optional(v.opening, (o) => isObject(o) && hash(o.payKey)) &&
    optional(v.problem, (p) => isObject(p) && typeof p.code === 'string' && typeof p.text === 'string') &&
    v.events.every((e: unknown) => isObject(e) && count(e.seq) && count(e.at) && typeof e.code === 'string' && optional(e.data, isObject));
  return good ? (v as unknown as RunView) : null;
}
const goodRecent = (r: unknown): boolean =>
  isObject(r) && count(r.finished) && (r.medianSeconds === null || count(r.medianSeconds)) && Array.isArray(r.runs) && r.runs.length <= 50 &&
  r.runs.every((x: unknown) => isObject(x) && isRunId(x.runId) && count(x.finishedAt) && count(x.seconds) && hash(x.reserveTx) && hash(x.settleTx) && hex64(x.txid));
export function parseStatus(v: unknown): FullStatus | null {
  if (!isObject(v) || v.backend !== 'up' || !['live', 'full', 'paused'].includes(v.mode as string)) return null;
  const { queue: q, budget: b, lastRun: l } = v;
  if (!isObject(q) || ![q.running, q.waiting, q.cap].every(count) || !isObject(b) || !count(b.hourLeft) || !count(b.dayLeft)) return null;
  if (!(v.nextSlotAt === null || count(v.nextSlotAt)) || !(v.reason === null || typeof v.reason === 'string') || !count(v.serverTime)) return null;
  // Orders of /pay have a state of their own: they go on when only our payer wallet is empty.
  const o = v.own;
  if (!isObject(o) || !['live', 'full', 'paused'].includes(o.mode as string) || !(o.reason === null || typeof o.reason === 'string')) return null;
  if (l !== null && !(isObject(l) && count(l.finishedAt) && count(l.seconds))) return null;
  const { recent, ...rest } = v;
  return { ...rest, ...(goodRecent(recent) ? { recent } : {}) } as unknown as FullStatus;
}

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
const caller = (fetcher: Fetch) => async (path: string, timeoutMs: number, init: RequestInit = {}): Promise<{ status: number; body: unknown } | null> => {
  try {
    const r = await fetcher(`/api${path}`, { ...init, cache: 'no-store', signal: AbortSignal.timeout(timeoutMs) });
    return { status: r.status, body: await r.json().catch(() => null) };
  } catch {
    return null;
  }
};
const post = (body: unknown, secret?: string): RequestInit => ({
  method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', ...(secret ? { authorization: `Bearer ${secret}` } : {}) },
});

export const makeApi = (fetcher: Fetch): Api => {
  const call = caller(fetcher);
  return {
    async status() {
      const r = await call('/status', 4_000);
      return r?.status === 200 ? parseStatus(r.body) : null;
    },
    async create(run) {
      const r = await call('/runs', 12_000, post(run));
      const b = isObject(r?.body) ? r.body : {};
      if (r && (r.status === 200 || r.status === 201)) {
        const view = parseRunView(b.view);
        return view ? { ok: true, view } : { ok: false, kind: 'unavailable', retryAt: null };
      }
      const retryAt = count(b.retryAt) ? b.retryAt : null;
      if (r?.status === 429) return { ok: false, kind: b.scope !== 'visitor' ? 'global' : b.why === 'day' ? 'visitor' : b.why === 'open' ? 'open' : 'often', retryAt };
      if (r?.status === 409) return { ok: false, kind: 'queueFull', retryAt };
      if (r?.status === 503 && typeof b.error === 'string' && !SILENT.test(b.error)) return { ok: false, kind: 'paused', retryAt, reason: b.error.slice(0, 120) };
      return { ok: false, kind: r?.status === 400 ? 'rejected' : 'unavailable', retryAt };
    },
    async get(id, after, secret) {
      const r = await call(`/runs/${id}?after=${after}`, 10_000, secret ? { headers: { authorization: `Bearer ${secret}` } } : {});
      if (r?.status === 404) return { ok: false, kind: 'gone' };
      const view = r?.status === 200 && isObject(r.body) ? parseRunView(r.body.view) : null;
      return view && view.runId === id ? { ok: true, view } : { ok: false, kind: 'unavailable' };
    },
    async pay(id, secret) {
      const r = await call(`/runs/${id}/pay`, 12_000, post({}, secret));
      if (r?.status === 200 || r?.status === 202) return 'accepted';
      return r && r.status >= 400 && r.status < 500 && r.status !== 429 ? 'refused' : 'unavailable';
    },
    async leave(id, secret) {
      await call(`/runs/${id}/leave`, 5_000, post({}, secret));
    },
    async zcashTip() {
      const r = await call('/zcash/tip', 10_000);
      if (r?.status !== 200 || !isObject(r.body) || !count(r.body.tip)) throw new Error('the Zcash height is not available');
      return r.body.tip;
    },
    async zcashTx(txid) {
      const r = await call(`/zcash/tx/${txid}`, 10_000);
      const b = r?.status === 200 && isObject(r.body) ? r.body : null;
      if (!b || !count(b.tip) || !(b.height === null ? b.blockHash === null : count(b.height) && hex64(b.blockHash))) throw new Error('the public Zcash server did not answer');
      return b as unknown as ZcashTx;
    },
  };
};
export const api: Api = makeApi((url, init) => fetch(url, init));

/** Events in order, each once: a lost or doubled answer changes nothing. */
export function mergeEvents(have: readonly RunEvent[], more: readonly RunEvent[]): RunEvent[] {
  const bySeq = new Map(have.map((e) => [e.seq, e]));
  for (const e of more) if (!bySeq.has(e.seq)) bySeq.set(e.seq, e);
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}
