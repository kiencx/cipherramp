// A stand-in for the desk's API (docs/DESIGN-G2.md 6.1) and, for the browser's own reads, for chain 97 and Zama.
// Development only: see mockEnabled(). Every hash it makes starts with deadbeef. It sends nothing anywhere.
import { randomBytes } from 'node:crypto';
import { type Address, type Hex, sha256 } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import type { FullStatus } from '../lib/api';
import { ALREADY_SPENT, TOO_LITTLE_GAS } from '../lib/fhe';
import { DEMO_ZAT, DESK, LIMITS, OWN_ZAT, PAY_TO, RATE, TOKEN } from '../lib/config';
import type { CreateRun, EventCode, ProblemCode, RunEvent, RunState, RunView } from '@cipherramp/protocol/api';
import { nullifierOf } from '@cipherramp/protocol/nullifier';
import { memoFor, payoutFor, type Quote, quoteDigest, quoteToJson, type SignedQuote, typedQuote } from '@cipherramp/protocol/quote';
import { hold } from './ledger';
import { COOKIE, type MockSettings, parseSettings, type Scenario } from './scenarios';

const TIP = 4_772_310;
const fake = (bytes = 32) => `deadbeef${randomBytes(bytes - 4).toString('hex')}`;
const hash = () => `0x${fake()}` as Hex;
/** The token of a desk that pays in something else. */
const OTHER_TOKEN: Address = '0xDeaDbeefdEAdbeefdEadbEEFdeadbeEFdEaDbeeF';
/** How long the public Zcash server stays silent for the browser after the release. */
const SILENCE_MS = 40_000;

interface Run {
  id: string;
  request: CreateRun;
  scenario: Scenario;
  /** Milliseconds of the mock's clock. */
  createdAt: number;
  signed: SignedQuote;
  payAt: number | null;
  leftAt: number | null;
  reserveTx: Hex; settleTx: Hex; txid: string; badTxid: string; blockHash: string; payKey: Hex;
  lock: Hex; paid: Hex; balance: Hex;
  balanceRefusals: number;
  onward: { raw: Hex; tx: Hex; from: Address; to: Address; amount: bigint; sentAt: number | null; left: Hex; received: Hex; moved: Hex } | null;
}
interface World {
  runs: Map<string, Run>;
  byClient: Map<string, Run>;
  signer: Hex;
  clock: { virtual: number; real: number; speed: number };
}
const world = ((globalThis as { __crMock?: World }).__crMock ??= {
  runs: new Map(), byClient: new Map(), signer: generatePrivateKey(), clock: { virtual: Date.now(), real: Date.now(), speed: 1 },
});
function tick(speed: number): number {
  const c = world.clock;
  const real = Date.now();
  c.virtual += (real - c.real) * c.speed;
  c.real = real;
  c.speed = speed;
  return Math.round(c.virtual);
}

type Step = [ms: number, code: EventCode, data?: RunEvent['data']];
/** What happens to a run and when, in milliseconds after its start (first list) and after `pay` (second list). */
export function script(scenario: Scenario, own = false): { before: Step[]; after: Step[] } {
  const start = scenario === 'queue' && !own ? 20_000 : 0; // an order of one's own is never queued
  const before: Step[] = [];
  if (start) before.push([0, 'queued']);
  before.push([start, 'admitted'], [start + 2_000, 'quoted']);
  if (scenario === 'reserve-failed') before.push([start + 30_000, 'reserve_failed']);
  else if (scenario === 'reserve-hangs') before.push([start + 121_000, 'reserve_failed']); // the desk's limit for one that nobody is before
  else {
    before.push([start + 9_000, 'reserve_sent'], [start + 20_000, 'reserve_final']);
    if (scenario === 'own-stranger') before.push([20_000, 'seen_mempool']); // together with the lock, so before the browser has checked it
    before.push(scenario === 'zero-lock' ? [start + 60_000, 'no_inventory'] : own ? [start + 1_830_000, 'expired'] : [start + 140_000, 'abandoned']);
  }
  const after: Step[] = [[0, 'pay_accepted']];
  if (scenario === 'not-paid') return { before, after: [...after, [20_000, 'not_paid']] };
  if (own) after.length = 0; // the visitor's own wallet pays; the desk only sees it arrive
  else after.push([3_000, 'pay_broadcast']);
  // What cannot release an order does not end it: it stays RESERVED until an exact payment comes or its time is over.
  if (scenario === 'own-short') return { before, after: [[4_000, 'payment_short'], [1_720_000, 'expired']] };
  if (scenario === 'own-late') return { before, after: [[28_000, 'payment_late'], [1_720_000, 'expired']] };
  if (scenario === 'own-short-exact') after.push([4_000, 'payment_short']);
  after.push([scenario === 'own-short-exact' ? 64_000 : 4_000, 'seen_mempool']);
  let [one, two, three] = scenario === 'own-short-exact' ? [88_000, 113_000, 141_000] : [28_000, 53_000, 81_000];
  if (scenario === 'slow-blocks') [two, three] = [95_000, 260_000];
  if (scenario === 'zcash-down') {
    after.push([10_000, 'zcash_unreachable'], [90_000, 'zcash_back']);
    [one, two, three] = [92_000, 95_000, 110_000];
  }
  let h = TIP + 1;
  after.push([one, 'mined', { height: h }]);
  if (scenario === 'reorg') {
    after.push([one + 14_000, 'orphaned', { height: h }]);
    [one, two, three] = [one + 24_000, two + 24_000, three + 24_000];
    h += 1;
    after.push([one, 'mined', { height: h }]);
  }
  after.push([two, 'confirmation', { height: h + 1, n: 2 }], [three, 'confirmation', { height: h + 2, n: 3 }]);
  let t = three + 1_500;
  if (scenario === 'blocked') return { before, after: [...after, [t, 'recipient_blocked']] };
  if (scenario === 'rate-limited') return { before, after: [...after, [t, 'release_queued']] };
  if (scenario === 'settler-no-gas') {
    after.push([t, 'release_delayed']);
    t += 90_000;
  }
  after.push([t, 'settle_sent'], [t + 11_000, 'settle_final'], [t + 11_000, scenario === 'underpaid' ? 'underpaid' : 'done']);
  return { before, after };
}

/** An order of /pay is paid by nobody here, or by itself 90 s after its lock. */
function ownPaidAt(run: Run, now: number): number | null {
  const at = run.createdAt + 110_000;
  return ['own-unpaid', 'own-stranger', 'order-gone'].includes(run.scenario) || now < at ? null : at;
}
function events(run: Run, now: number): RunEvent[] {
  const own = run.request.mode === 'own';
  const { before, after } = script(run.scenario, own);
  const paid = own ? ownPaidAt(run, now) : run.payAt;
  const all: [number, EventCode, RunEvent['data']][] = [
    ...before.filter(([ms]) => paid === null || run.createdAt + ms <= paid).map(([ms, code, data]) => [run.createdAt + ms, code, data] as [number, EventCode, RunEvent['data']]),
    ...(paid === null ? [] : after.map(([ms, code, data]) => [paid + ms, code, data] as [number, EventCode, RunEvent['data']])),
  ];
  if (run.leftAt !== null) all.push([run.leftAt, 'left', undefined]);
  return all.filter(([at]) => at <= now && (run.leftAt === null || at <= run.leftAt)).map(([at, code, data], i) => ({ seq: i + 1, at, code, ...(data ? { data } : {}) }));
}

function stateOf(codes: Set<string>, confirmations: number): RunState {
  const has = (c: EventCode) => codes.has(c);
  if (has('underpaid')) return 'FAILED';
  if (has('done')) return 'SETTLED';
  if (has('settle_sent')) return 'SETTLING';
  if (has('recipient_blocked')) return 'FAILED';
  if (has('release_queued')) return 'RELEASE_QUEUED';
  if (has('not_paid')) return 'NOT_PAID';
  if (has('expired')) return 'EXPIRED';
  if (has('left')) return 'ABANDONED';
  if (confirmations >= 3) return 'SETTLING'; // before there is a transaction to show
  if (confirmations > 0) return 'CONFIRMING';
  if (has('pay_broadcast') || has('seen_mempool')) return 'PAID';
  if (has('pay_accepted')) return 'PAYING';
  if (has('abandoned')) return 'ABANDONED';
  if (has('no_inventory')) return 'NO_INVENTORY';
  if (has('reserve_failed')) return 'FAILED';
  if (has('reserve_final')) return 'RESERVED';
  return has('admitted') ? 'RESERVING' : 'QUEUED';
}

/** Of an order paid from the visitor's own wallet a stranger learns nothing about the payment (services/src/api/view.ts). */
const RESERVATION: readonly string[] = ['queued', 'admitted', 'quoted', 'reserve_sent', 'reserve_final', 'reserve_failed', 'no_inventory', 'left', 'expired'];
const RELEASE: readonly string[] = ['settle_sent', 'settle_final', 'done', 'drip_failed'];
function view(run: Run, now: number, after: number, secret: boolean): RunView {
  const ev = events(run, now);
  const codes = new Set(ev.map((e) => e.code));
  let mined: number | null = null;
  let tip = TIP;
  let confirmations = 0;
  for (const e of ev) {
    const h = Number(e.data?.height ?? 0);
    if (e.code === 'mined') [mined, confirmations, tip] = [h, 1, h];
    if (e.code === 'orphaned') [mined, confirmations] = [null, 0];
    if (e.code === 'confirmation') [confirmations, tip] = [Number(e.data!.n), h];
  }
  const last = (...c: EventCode[]) => ev.findLast((e) => c.includes(e.code))?.code;
  const problem = last('seen_mempool', 'left', 'zcash_unreachable', 'zcash_back', 'release_delayed', 'settle_sent', 'recipient_blocked', 'reserve_failed', 'no_inventory', 'not_paid', 'abandoned', 'expired', 'payment_short', 'payment_late', 'underpaid');
  const q = run.signed.quote;
  const demo = run.request.mode === 'demo';
  const tells = (c: string) => demo || secret || RESERVATION.includes(c) || (codes.has('settle_sent') && RELEASE.includes(c));
  const told = ev.filter((e) => tells(e.code));
  const state = stateOf(codes, confirmations);
  const hidden = !demo && !secret && !codes.has('settle_sent') && (['PAID', 'CONFIRMING', 'RELEASE_QUEUED', 'SETTLING'].includes(state) || codes.has('recipient_blocked'));
  const out: RunView = {
    runId: run.id, mode: run.request.mode, seq: told.at(-1)?.seq ?? 0, serverTime: now, zcashTip: demo || secret ? tip : TIP, state: hidden ? 'RESERVED' : state,
    events: told.filter((e) => e.seq > after),
  };
  if (out.state === 'QUEUED') out.queue = { position: 1, etaSeconds: Math.max(0, Math.round((run.createdAt + 20_000 - now) / 1000)) };
  if (codes.has('quoted')) Object.assign(out, { orderId: q.orderId, recipient: q.recipient, checker: q.checker });
  if (codes.has('quoted') && secret) out.signedQuote = { desk: run.signed.desk, quote: quoteToJson(q), signature: run.signed.signature };
  if (codes.has('reserve_sent')) out.reserve = { tx: run.reserveTx, block: '150000100', final: codes.has('reserve_final') };
  if ((codes.has('pay_broadcast') || codes.has('seen_mempool')) && (demo || secret)) {
    out.payment = {
      txid: run.scenario === 'false-txid' ? run.badTxid : run.txid, pool: 'ironwood', index: 0, height: mined, confirmations,
      blockHash: mined ? (run.scenario === 'false-block' ? run.badTxid : run.blockHash) : null,
    };
  }
  if (codes.has('settle_sent')) {
    out.settle = {
      tx: run.settleTx, block: '150000400', final: codes.has('settle_final'), dripFailed: run.scenario === 'drip-failed',
      nullifier: nullifierOf(DESK, { txid: run.txid, pool: 'ironwood', index: 0, payKey: run.payKey }),
    };
  }
  if (!demo && secret && (codes.has('payment_short') || codes.has('payment_late'))) {
    out.received = [{ zat: codes.has('payment_short') ? String(q.zatoshi - 1_000n) : String(q.zatoshi), txid: run.badTxid, code: codes.has('payment_short') ? 'payment_short' : 'payment_late' }];
  }
  if ((out.state === 'SETTLED' || codes.has('underpaid')) && (demo || secret)) out.opening = { payKey: run.payKey };
  if (out.state === 'RELEASE_QUEUED') out.releaseAt = (Math.floor(run.createdAt / 3_600_000) + 1) * 3_600_000;
  if (problem && !['zcash_back', 'settle_sent', 'seen_mempool'].includes(problem) && tells(problem)) out.problem = { code: problem as ProblemCode, text: `mock: ${problem}` };
  return out;
}

async function newRun(request: CreateRun, scenario: Scenario, now: number): Promise<Run> {
  const orderId = `0x${fake()}` as Hex;
  const zatoshi = BigInt(request.zatoshi);
  const honest: Quote = {
    orderId, recipient: request.recipient, checker: request.checker, token: TOKEN, payout: payoutFor(zatoshi, RATE), zatoshi, payTo: PAY_TO, memo: memoFor(orderId),
    payByHeight: TIP + 36, minConf: 3, expiry: Math.floor(now / 1000) + 30 * 60 + (scenario === 'queue' ? 20 : 0), drip: request.wantsGas ? LIMITS.gasDrip : 0n, salt: `0x${randomBytes(32).toString('hex')}`,
  };
  const other = privateKeyToAccount(generatePrivateKey()).address;
  const lies: Partial<Record<Scenario, Partial<Quote>>> = {
    'lie-recipient': { recipient: other }, 'lie-checker': { checker: other }, 'lie-zatoshi': { zatoshi: zatoshi * 2n, payout: payoutFor(zatoshi * 2n, RATE) },
    'lie-payout': { payout: honest.payout / 2n }, 'lie-payTo': { payTo: `utest1mock${'q'.repeat(90)}` }, 'lie-memo': { memo: memoFor(hash()) }, 'lie-minConf': { minConf: 1 },
    'lie-payByHeight': { payByHeight: TIP + 5 }, 'lie-expiry': { expiry: honest.expiry - 25 * 60 }, 'lie-drip': { drip: 0n }, 'lie-token': { token: other },
  };
  const quote = { ...honest, ...lies[scenario], ...(scenario === 'other-token' && { token: OTHER_TOKEN }) };
  const signer = privateKeyToAccount(scenario === 'lie-signature' ? generatePrivateKey() : world.signer);
  return {
    id: randomBytes(16).toString('hex'), request, scenario, createdAt: now, payAt: null, leftAt: null, onward: null,
    balanceRefusals: scenario === 'relayer-down-balance' || scenario === 'own-relayer-down' ? 5 : 0,
    signed: { desk: DESK, quote, signature: await signer.signTypedData(typedQuote(DESK, quote)) },
    reserveTx: hash(), settleTx: hash(), txid: fake(), badTxid: fake(), blockHash: fake(), payKey: `0x${randomBytes(32).toString('hex')}`, lock: hash(), paid: hash(), balance: hash(),
  };
}

const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { 'cache-control': 'no-store', 'x-cipherramp-mock': 'nothing here is real' } });

const pausedBecause = (scenario: Scenario, own: boolean): string | null =>
  scenario === 'paused' ? 'the public Zcash testnet server is not answering' : scenario === 'payer-empty' && !own ? 'our test wallet is out of test ZEC' : null;
function status({ scenario }: MockSettings, now: number): FullStatus {
  const full = scenario === 'full' || scenario === 'full-queue';
  const reason = pausedBecause(scenario, false);
  return {
    backend: 'up', mode: reason ? 'paused' : full ? 'full' : 'live', reason, nextSlotAt: full ? now + 340_000 : null,
    queue: { running: 1, waiting: scenario === 'full' ? 3 : full ? 1 : 0, cap: 3 }, budget: { hourLeft: full ? 0 : 5, dayLeft: 40 },
    limits: {
      minZat: OWN_ZAT.min, maxZat: OWN_ZAT.max, demoMinZat: DEMO_ZAT.min, demoMaxZat: DEMO_ZAT.max, maxOrder: String(LIMITS.maxOrder), drip: String(LIMITS.gasDrip),
      usdMicrosPerZec: Number(RATE), minConf: 3,
    },
    own: { mode: scenario === 'paused' ? 'paused' : full ? 'full' : 'live', reason: scenario === 'paused' ? reason : null, nextSlotAt: full ? now + 340_000 : null },
    recent: {
      finished: 41, medianSeconds: 151,
      runs: [148, 139, 171].map((seconds, i) => ({
        runId: `${i}`.repeat(32), finishedAt: now - (i + 1) * 600_000, seconds, reserveTx: `0xdeadbeef${String(i).repeat(56)}` as Hex, settleTx: `0xdeadbeef${String(i + 3).repeat(56)}` as Hex,
        txid: `deadbeef${String(i + 6).repeat(56)}`,
      })),
    },
    desk: DESK, token: TOKEN, payTo: PAY_TO, zcashTip: TIP, lastRun: { finishedAt: now - 600_000, seconds: 148 }, serverTime: now,
  };
}

/** Answers for the chain and Zama in the place of the public servers (mock/client.ts asks). */
async function chain(path: string[], request: Request, now: number, scenario: Scenario): Promise<Response> {
  const runs = [...world.runs.values()];
  const [what, id] = path;
  const held = hold(what ?? '', id, () => request.json(), now, scenario);
  if (held) return json(await held);
  if (what === 'info') return json({ token: scenario === 'other-token' ? OTHER_TOKEN : TOKEN, quoteSigner: privateKeyToAccount(world.signer).address, maxOrder: String(LIMITS.maxOrder), gasDrip: String(LIMITS.gasDrip) });
  if (what === 'now') return json({ now: Math.floor(now / 1000) });
  if (what === 'order') {
    const run = runs.find((r) => r.signed.quote.orderId === id);
    const codes = new Set(run ? events(run, now).map((e) => e.code) : []);
    if (!run || !codes.has('reserve_sent')) return json({ status: 'None' });
    const q = run.signed.quote;
    const { recipient, checker, expiry, drip } = q;
    const gone = run.scenario === 'order-gone' && now - run.createdAt > 60_000;
    return json({ status: gone ? 'Expired' : codes.has('settle_sent') ? 'Settled' : 'Reserved', recipient, checker, expiry, drip: String(drip), quoteHash: quoteDigest(DESK, q), locked: run.lock, paid: run.paid });
  }
  const moved = (r: Run) => r.onward?.sentAt != null && now - r.onward.sentAt > (r.scenario === 'onward-stuck' ? 130_000 : 11_000);
  if (what === 'prepare') {
    const { from, to, amount } = (await request.json()) as { from: Address; to: Address; amount: string };
    const run = runs.find((r) => r.signed.quote.recipient === from);
    if (!run || run.scenario === 'onward-fails') return json({ error: TOO_LITTLE_GAS });
    if (run.scenario === 'onward-elsewhere') return json({ error: ALREADY_SPENT });
    run.onward ??= { raw: hash(), tx: hash(), from, to, amount: BigInt(amount), sentAt: null, left: hash(), received: hash(), moved: hash() };
    return json({ raw: run.onward.raw, tx: run.onward.tx });
  }
  if (what === 'spent') return json({ spent: runs.some((r) => r.onward?.from === id && moved(r)) });
  if (what === 'broadcast') {
    const { raw } = (await request.json()) as { raw: Hex };
    const sent = runs.find((r) => r.onward?.raw === raw)?.onward;
    if (sent) sent.sentAt ??= now;
    return json({ ok: Boolean(sent) });
  }
  if (what === 'health') {
    const down = scenario === 'paused' ? ['zcash'] : scenario === 'relayer-down-lock' ? ['zama'] : [];
    return json({ down, block: 150_000_400, tip: TIP, accounts: { paused: false, openOrders: 2, gas: ['0.0312', '0.0468', '0.0451'] } });
  }
  if (what === 'receipt') {
    const spent = runs.find((r) => r.onward?.tx === id);
    if (spent) return json(spent.onward!.sentAt === null || (spent.scenario === 'onward-stuck' && !moved(spent)) ? null : { ok: spent.scenario !== 'onward-reverts', block: '150000500', final: moved(spent), dripFailed: false, reserved: null, settled: null, cost: '58191400000000', transfers: [{ from: spent.onward!.from, to: spent.onward!.to, amount: spent.onward!.moved }] });
    const run = runs.find((r) => r.reserveTx === id || r.settleTx === id);
    if (!run) return json(null);
    const settle = run.settleTx === id;
    const codes = new Set(events(run, now).map((e) => e.code));
    if (!codes.has(settle ? 'settle_sent' : 'reserve_sent')) return json(null);
    const v = view(run, now, 0, true);
    const { orderId } = run.signed.quote;
    return json({
      ok: true, block: settle ? '150000400' : '150000100', final: codes.has(settle ? 'settle_final' : 'reserve_final'), dripFailed: settle && run.scenario === 'drip-failed',
      reserved: settle ? null : { orderId, quoteHash: quoteDigest(DESK, run.signed.quote) }, settled: settle ? { orderId: run.scenario === 'other-order' ? run.lock : orderId, nullifier: run.scenario === 'other-payment' ? run.lock : v.settle!.nullifier } : null,
    });
  }
  if (what === 'balance') {
    const onward = runs.find((r) => moved(r) && [r.onward!.from, r.onward!.to].includes(id as Address))?.onward;
    if (onward) return json({ handle: onward.from === id ? onward.left : onward.received });
  }
  if (what === 'balance') return json({ handle: runs.find((r) => r.signed.quote.recipient === id)?.balance ?? `0x${'0'.repeat(64)}` });
  if (what === 'gas') {
    const run = runs.find((r) => r.signed.quote.recipient === id);
    return json({ wei: run && run.scenario !== 'drip-failed' ? String(run.signed.quote.drip) : '0' });
  }
  if (what === 'decrypt') {
    const { handle, account } = (await request.json()) as { handle: Hex; account: Address };
    const spent = runs.find((r) => r.onward && [r.onward.left, r.onward.received, r.onward.moved].includes(handle));
    if (spent?.onward) {
      const { left, from, to, sentAt } = spent.onward;
      const amount = spent.scenario === 'onward-zero' ? 0n : spent.onward.amount;
      if (account !== (handle === left ? from : to)) return json({ error: 'NotEntitledError' });
      if (spent.scenario === 'onward-unread' && now - sentAt! < 130_000) return json({ error: 'unavailable' });
      return json({ value: String(handle === left ? spent.signed.quote.payout - amount : amount) });
    }
    const run = runs.find((r) => [r.lock, r.paid, r.balance].includes(handle));
    if (!run) return json({ error: 'unavailable' });
    const q = run.signed.quote;
    const readers = handle === run.balance ? [q.recipient] : [q.recipient, q.checker];
    if (!readers.includes(account)) return json({ error: 'NotEntitledError' });
    if (handle === run.lock && run.scenario === 'relayer-down-lock') return json({ error: 'unavailable' });
    if (handle !== run.lock && run.balanceRefusals-- > 0) return json({ error: 'unavailable' });
    const less = handle !== run.lock && ['short-release', 'underpaid'].includes(run.scenario) ? 1n : 0n;
    return json({ value: String(run.scenario === 'zero-lock' ? 0n : q.payout - less) });
  }
  return json({ error: 'unknown' }, 404);
}

/** What the public Zcash server knows, whatever the desk says. */
function zcashTx(txid: string, now: number): Response {
  const runs = [...world.runs.values()];
  const v = (r: Run) => view(r, now, 0, true);
  const run = runs.find((r) => r.txid === txid);
  const tip = Math.max(TIP, ...runs.filter((r) => r === run || r.badTxid === txid).map((r) => v(r).zcashTip));
  if (run?.scenario === 'zcash-silent') {
    const end = events(run, now).find((e) => e.code === 'done')?.at;
    if (end === undefined || now - end < SILENCE_MS) return json({ error: 'the public Zcash server is not answering' }, 503);
  }
  const height = (run && run.scenario !== 'no-payment' && v(run).payment?.height) ?? null;
  return json({ height: height || null, blockHash: height ? run!.blockHash : null, tip });
}

export async function handle(request: Request, path: string[]): Promise<Response> {
  const cookie = new RegExp(`(?:^|; )${COOKIE}=([^;]*)`).exec(request.headers.get('cookie') ?? '')?.[1];
  const settings = parseSettings(cookie);
  const now = tick(settings.speed);
  const [root, id, action] = path;
  const secret = /^Bearer (0x[0-9a-f]{64})$/.exec(request.headers.get('authorization') ?? '')?.[1] as Hex | undefined;

  if (root === 'mock') return chain(path.slice(1), request, now, settings.scenario);
  if (settings.scenario === 'unreachable') return json({ error: 'the live desk is not answering' }, 503); // the forwarder's words
  if (settings.scenario === 'starting' && root !== 'zcash') return json({ error: 'the desk is starting' }, 503);
  if (root === 'status') return json(status(settings, now));
  if (root === 'zcash' && id === 'tip') {
    // Blocks pass only where a test waits for the end of the window to pay.
    const unpaid = ['own-unpaid', 'own-stranger'].includes(settings.scenario) ? [...world.runs.values()].findLast((r) => r.scenario === settings.scenario) : undefined;
    return json({ tip: TIP + (unpaid ? Math.floor((now - unpaid.createdAt) / 25_000) : 0) });
  }
  if (root === 'zcash' && id === 'tx') return zcashTx(action ?? '', now);
  if (root !== 'runs') return json({ error: 'not found' }, 404);

  if (!id && request.method === 'POST') {
    const body = (await request.json()) as CreateRun;
    const known = world.byClient.get(body.clientRunId);
    if (known) return json({ runId: known.id, view: view(known, now, 0, false) });
    const own = body.mode === 'own';
    const paused = pausedBecause(settings.scenario, own);
    if (paused) return json({ error: paused }, 503);
    if (settings.scenario === 'visitor-limit') return json({ scope: 'visitor', why: 'day', retryAt: now + 8 * 3_600_000 }, 429);
    if (settings.scenario === 'visitor-open') return json({ scope: 'visitor', why: 'open', retryAt: now + 180_000 }, 429);
    if (own && ['full', 'full-queue'].includes(settings.scenario)) return json({ scope: 'global', retryAt: now + 340_000 }, 429);
    if (settings.scenario === 'full') return json({ queueFull: true, retryAt: now + 340_000 }, 409);
    const run = await newRun(body, settings.scenario === 'full-queue' ? 'queue' : settings.scenario, now);
    world.runs.set(run.id, run);
    world.byClient.set(body.clientRunId, run);
    return json({ runId: run.id, view: view(run, now, 0, false) }, 201);
  }
  const run = world.runs.get(id ?? '');
  if (!run) return json({ error: 'not found' }, 404);
  const mine = secret !== undefined && sha256(secret) === run.request.runSecretHash;
  if (request.method === 'GET') return json({ view: view(run, now, Number(new URL(request.url).searchParams.get('after') ?? 0) || 0, mine) });
  if (!mine) return json({ error: 'not found' }, 404);
  if (action === 'leave') {
    if (run.leftAt === null && view(run, now, 0, true).state !== 'QUEUED') return json({ error: 'this run has begun' }, 409);
    run.leftAt ??= now;
    return json({});
  }
  if (action === 'pay') {
    if (run.request.mode === 'own') return json({ error: 'this order is paid from your own wallet' }, 409);
    if (run.payAt !== null) return json({ ok: true });
    if (view(run, now, 0, true).state !== 'RESERVED') return json({ error: 'not reserved' }, 409);
    run.payAt = now;
    return json({ ok: true }, 202);
  }
  return json({ ok: true });
}
