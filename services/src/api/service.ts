// cr-api without its HTTP: which runs may begin, and what is done for each. DESIGN-G2 sections 6 and 7.
//
// No call from a visitor waits for a chain, a relayer or a wallet: requests read and write the database, and `pass`
// does the work behind them. All that counts is in the database, so the next process goes on where this one stopped.
import { randomBytes } from 'node:crypto';
import { type Address, getAddress, type Hex, hexToBytes, isAddress, sha256, zeroAddress } from 'viem';
import type { Created, CreateRun, Limited, Mode as OpenMode, QueueFull, RecentRun, Rejected, RunView, Status } from '../../../protocol/api.ts';
import { RUN_ID } from '../../../protocol/api.ts';
import type { DeskChain, DeskInfo } from '../bsc/chain.ts';
import { PUBLISHED_CHECKERS, QUOTE_DEFAULTS } from '../core/constants.ts';
import type { Log } from '../core/loop.ts';
import { errorText } from '../core/util.ts';
import type { DeskDb, Failing, OrderState } from '../desk/db.ts';
import { QuoteRefused, type QuoteService, unfit } from '../desk/quoteService.ts';
import { type Job, MAX_JOB_ZAT, type PayerHealth } from '../payer/service.ts';
import type { PayerClient } from '../payer/socket.ts';
import type { ZcashServer } from '../zcash/types.ts';
import { type Plan, planFor, readyAt, startEstimate } from './admission.ts';
import { type Facts, LATE_BLOCKS, type Mined, progress, reserveBy, UNDERPAID } from './progress.ts';
import { dayOf, type Mode, nextDay, type Run, RunStore } from './store.ts';
import { isReleased, paymentOf, runView } from './view.ts';

export const DEMO_ZAT = { min: 30_000, max: Number(MAX_JOB_ZAT) };
export const OWN_ZAT = { min: 20_000, max: 300_000 };
/** Demo runs between their admission and the block with their payment. */
export const PLACES = 3;
export const QUEUE = 3;
export const OPEN_OWN = 4;
export const PER_DAY = 3;
export const REQUESTS_PER_MINUTE = 120;
/** A place in the queue is lost after so long without a sign of the visitor's page. */
export const SILENT_MS = 30_000;

// Section 7.4, floors. In gas and drips, so that they follow the gas price and the desk's own settings.
const RESERVE_GAS_FLOOR = 7_000_000n; // ten reservations: 0.0007 tBNB at 0.1 gwei
const SETTLE_GAS_FLOOR = 12_000_000n; // twenty releases: 0.0012 tBNB
const DRIPS_FLOOR = 10n;
const INVENTORY_FLOOR = 4_000_000n;
const PAYER_FLOOR = 500_000;

/** Older than this, what we know counts as not known. */
const STALE_MS = 60_000;
const REFRESH_MS = 10_000;
const TIP_MS = 5_000;
const RESUME_MS = 30_000;
const DAY_MS = 86_400_000;
const ZCASH_BLOCK_MS = 25_000;

export interface Inventory {
  /** What the owner counted as free, in base units, and when (ms). The server cannot decrypt it. */
  free: bigint;
  at: number;
}
export interface ApiDeps {
  db: DeskDb;
  chain: DeskChain;
  quotes: Pick<QuoteService, 'quote' | 'reserve' | 'resume'>;
  payer: PayerClient;
  server: Pick<ZcashServer, 'latest'>;
  balance: (a: Address) => Promise<bigint>;
  relayer: { works: boolean; reads: boolean; trial: boolean; probe(): Promise<void> };
  inventory: Inventory;
  payTo: string;
  usdMicrosPerZec?: bigint;
  log: Log;
  now?: () => number;
}
export type Answer<T> = { status: number; body: T | Rejected };

interface World {
  info: DeskInfo;
  gasPrice: bigint;
  reserver: bigint;
  settler: bigint;
  desk: bigint;
}
const error = (status: number, text: string): { status: number; body: Rejected } => ({ status, body: { error: text } });
const fields = ['clientRunId', 'runSecretHash', 'mode', 'recipient', 'checker', 'zatoshi', 'wantsGas'];
/** Orders whose payout is not (or not any more) in the desk's free inventory. */
const TAKEN: readonly OrderState[] = ['RESERVE_SENT', 'RESERVED', 'PAYMENT_SEEN', 'CONFIRMED', 'SETTLE_SENT', 'SETTLED', 'UNDERPAID', 'EXPIRE_SENT'];

/** Why the watcher does not get to the end of a pass, for the visitor. Nobody would be released meanwhile. */
const FAILING: Record<Failing, string> = {
  bnb: 'BNB Chain testnet is not answering the desk',
  zcash: 'the public Zcash testnet server is not answering the desk',
  wallet: 'the wallet with which the desk sees payments is not answering',
  other: 'the part of the desk that watches for payments is not working',
};

export class ApiService {
  readonly #d: ApiDeps;
  readonly #store: RunStore;
  readonly #now: () => number;
  readonly #startedAt: number;
  #world: { v: World; at: number } | null = null;
  #tip: { height: number; at: number } | null = null;
  #payer: { v: PayerHealth; at: number } | null = null;
  /** When the payer's wallet last knew every block. Between two blocks it is behind for a moment, which means nothing. */
  #payerScanOkAt = -Infinity;
  /** When the watcher last said that its wallet knows every block. */
  #scanOkAt: number;
  readonly #jobs = new Map<string, Job>();
  readonly #mined = new Map<Hex, Mined>();
  readonly #polls = new Map<string, number>();
  readonly #asked = new Map<string, { n: number; at: number }>();
  /** Work behind the requests, one of each name at a time. */
  readonly #work = new Map<string, Promise<void>>();
  readonly #lastly = new Map<string, number>();
  #stopped = false;

  constructor(d: ApiDeps) {
    this.#d = d;
    this.#store = new RunStore(d.db);
    this.#now = d.now ?? Date.now;
    this.#startedAt = this.#scanOkAt = this.#now();
  }
  stop(): void {
    this.#stopped = true;
  }
  /** Resolves when nothing is being worked on. For tests and an orderly end. */
  async idle(): Promise<void> {
    while (this.#work.size) await Promise.all(this.#work.values());
  }
  /** Starts `f` unless it is still running or was started less than `everyMs` ago. */
  #behind(name: string, everyMs: number, f: () => Promise<void>): void {
    const now = this.#now();
    if (this.#stopped || this.#work.has(name) || now - (this.#lastly.get(name) ?? -Infinity) < everyMs) return;
    this.#lastly.set(name, now);
    this.#work.set(name, f().catch((e) => this.#d.log('work-failed', { what: name.split(':')[0], error: errorText(e) })).finally(() => this.#work.delete(name)));
  }

  // -- One pass -------------------------------------------------------------------------------------------------

  /** Looks at everything once. Waits for nothing outside this machine's database. */
  async pass(): Promise<void> {
    const now = this.#now();
    this.#behind('world', REFRESH_MS, () => this.#lookAtChain());
    this.#behind('tip', TIP_MS, async () => {
      const { height } = await this.#d.server.latest();
      this.#tip = { height, at: this.#now() };
    });
    this.#behind('payer', 1000, async () => {
      this.#payer = { v: await this.#d.payer.health(), at: this.#now() };
      if (this.#payer.v.scan.complete) this.#payerScanOkAt = this.#payer.at;
    });
    this.#behind('relayer', 1000, () => this.#d.relayer.probe());
    const w = this.#d.db.watcherReport();
    if (w?.scan.complete && now - w.atMs < STALE_MS) this.#scanOkAt = now;

    for (const run of this.#store.open()) {
      if (run.state === 'QUEUED') {
        if (now - (this.#polls.get(run.runId) ?? Math.max(run.createdAt, this.#startedAt)) > SILENT_MS) this.#giveUp(run);
      } else this.#advance(run);
    }
    for (const run of this.#store.settledShort()) {
      this.#d.db.write('underpaid', () => this.#store.update(run, UNDERPAID.patch, UNDERPAID.events, now));
      this.#d.log('run', { runId: run.runId, state: 'FAILED', problem: 'underpaid' });
    }
    this.#store.forgetVisitors(now);
    this.#giveBack();
    this.#admitWaiting();
    this.#resume();
    this.#split();
    for (const m of [this.#polls, this.#jobs]) for (const id of m.keys()) if (this.#store.run(id)?.finishedAt !== null) m.delete(id);
  }

  async #lookAtChain(): Promise<void> {
    const { chain, balance } = this.#d;
    const info = await chain.info();
    const [gasPrice, reserver, settler, desk] = await Promise.all([chain.gasPrice(), balance(info.reserver), balance(info.settler), balance(chain.desk)]);
    this.#world = { v: { info, gasPrice, reserver, settler, desk }, at: this.#now() };
  }

  /** Everything that is known about a run, written down if it is news; then what it needs next is started. */
  #advance(run: Run): void {
    const { db, log } = this.#d;
    const now = this.#now();
    const order = run.orderId ? db.order(run.orderId) : null;
    const settlement = order ? db.settlement(order.orderId) : null;
    const w = db.watcherReport();
    const facts: Facts = {
      now, order, settlement,
      payment: order && paymentOf(db, order.orderId), payments: order ? db.paymentsFor(order.orderId) : [],
      job: this.#jobs.get(run.runId) ?? null, reserveOpen: order !== null && db.openOutbox('reserver')?.orderId === order.orderId,
      reserveMined: this.#minedIn(order?.reserveTx ?? null, run.reserveBlock !== null), settleMined: this.#minedIn(settlement?.txHash ?? null, false),
      scan: w && now - w.atMs < STALE_MS ? w.scan : { height: w?.scan.height ?? 0, complete: false },
      zcashDown: this.#zcashDown(), limitedUntil: w?.limitedUntil ?? null, hold: (order && w?.holds[order.orderId]) ?? null,
    };
    const { patch, events } = progress(run, this.#store.events(run.runId), facts);
    if (Object.keys(patch).length || events.length) {
      db.write('run', () => this.#store.update(run, patch, events, now));
      if (patch.state) log('run', { runId: run.runId, state: patch.state, ...(patch.problem && { problem: patch.problem }) });
    }
    if (patch.state === undefined ? run.finishedAt !== null : this.#store.run(run.runId)!.finishedAt !== null) return;
    if (!order || order.state === 'QUOTED' || order.state === 'RESERVE_SENT') this.#behind(`reserve:${run.runId}`, 1000, () => this.#reserve(run.runId));
    if (order && run.payAt !== null && this.#jobs.get(run.runId)?.state !== 'mined') this.#behind(`pay:${run.runId}`, 1000, () => this.#pay(run.runId, order.orderId));
  }

  /** The block of a transaction. Asked for in the background until it is there; the next pass uses it. */
  #minedIn(hash: Hex | null, known: boolean): Mined | null {
    if (!hash || known) return null;
    const have = this.#mined.get(hash);
    if (!have) {
      this.#behind(`receipt:${hash}`, 1000, async () => {
        const r = await this.#d.chain.receipt(hash);
        if (r) this.#mined.set(hash, { block: r.block.toString(), dripFailed: r.dripFailed });
      });
    }
    return have ?? null;
  }

  /** From an admitted run to a decided reservation. The run and its order are linked in one write, so there is one order. */
  async #reserve(runId: string): Promise<void> {
    const { quotes, db, log } = this.#d;
    const run = this.#store.run(runId)!;
    const left = run.reserveBy! - this.#now();
    try {
      let { orderId } = run;
      if (!orderId) {
        const { zatoshi, recipient, checker, wantsGas } = run;
        const signed = await quotes.quote({ zatoshi, recipient, checker, wantsGas }, (id) => {
          const still = this.#store.run(runId)!;
          // Given up while the quote was made: an order without a run would be reserved by nobody.
          if (still.finishedAt !== null || still.orderId) throw new Error('the run is over');
          this.#store.update(still, { orderId: id }, [{ code: 'quoted' }], this.#now());
        });
        orderId = signed.quote.orderId;
      }
      await quotes.reserve(orderId, Date.now() + left);
    } catch (e) {
      if (!(e instanceof QuoteRefused)) throw e; // the next pass tries again until its time is over
      const now = this.#now();
      const problem = e.blocked ? 'recipient_blocked' : 'reserve_failed';
      db.write('run', () => {
        const still = this.#store.run(runId)!;
        // It counts against the visitor: the request was at fault, and it has used up a run that others share.
        if (still.finishedAt === null) this.#store.update(still, { state: 'FAILED', problem }, [{ code: problem }], now);
      });
      log('run', { runId, state: 'FAILED', problem });
    }
  }

  /** Hands the payment over, as often as needed: cr-payer keeps one job per order. */
  async #pay(runId: string, orderId: Hex): Promise<void> {
    const { payer, db, log } = this.#d;
    let job = await payer.job(orderId);
    if (!job) {
      const order = db.order(orderId)!;
      const { payTo, zatoshi, memo, payByHeight } = order.quote;
      const a = await payer.accept({ orderId, to: payTo, zat: zatoshi.toString(), memo, payByHeight });
      if ('job' in a) job = a.job;
      else {
        log('ALARM', { runId, why: `cr-payer did not take a payment: ${a.kind}` });
        job = { orderId, state: 'not_paid', txid: null, why: a.why, acceptedAt: this.#now() };
      }
    }
    this.#jobs.set(runId, job);
  }

  /** Reservations that an earlier process, or a run that was given up, left half done. */
  #resume(): void {
    const { db, quotes } = this.#d;
    if ([...this.#work.keys()].some((k) => k.startsWith('reserve:'))) return;
    if (!db.openOutbox('reserver') && !db.hasOrderIn('RESERVE_SENT')) return;
    this.#behind('resume', RESUME_MS, () => quotes.resume());
  }

  // -- Admission (7.2) ------------------------------------------------------------------------------------------

  #plan = (): Plan => planFor(this.#world?.v.info.maxSettlesPerHour ?? 0);
  #running = (): Run[] => this.#store.open().filter((r) => r.mode === 'demo' && r.state !== 'QUEUED' && r.tape === null);
  #waiting = (): Run[] => this.#store.open().filter((r) => r.state === 'QUEUED');

  #zcashDown(): boolean {
    const now = this.#now();
    return now - (this.#tip?.at ?? this.#startedAt) > STALE_MS / 2 || now - this.#scanOkAt > STALE_MS;
  }
  /** The desk's free inventory as far as it can be worked out: the owner's figure, less what orders took since. */
  #freeEstimate(): { free: bigint; empty: boolean } {
    const by = new Map(this.#d.db.payoutsSince(this.#d.inventory.at));
    return { free: TAKEN.reduce((left, s) => left - (by.get(s) ?? 0n), this.#d.inventory.free), empty: by.has('NO_INVENTORY') };
  }
  /** Why no run of this kind can begin, in words for the visitor. Null when one can. */
  pausedBecause(mode: Mode): string | null {
    const now = this.#now();
    const w = this.#world;
    if (!w && now - this.#startedAt < STALE_MS) return 'the desk is starting';
    if (!w || now - w.at > STALE_MS) return 'BNB Chain testnet is not answering';
    const { info, gasPrice, reserver, settler, desk } = w.v;
    if (info.paused) return 'the desk is paused by its owner';
    if (!this.#tip || now - this.#tip.at > STALE_MS / 2) return 'the public Zcash testnet server is not answering';
    const seen = this.#d.db.watcherReport();
    if (!seen || now - seen.atMs > STALE_MS) return 'the part of the desk that watches for payments is not answering';
    if (now - seen.passedAtMs > STALE_MS) return FAILING[seen.failing ?? 'other'];
    if (now - this.#scanOkAt > STALE_MS) return 'the desk cannot see new Zcash blocks right now';
    if (!this.#d.relayer.works) return "Zama's testnet relayer is not answering";
    if (!this.#d.relayer.reads) return "Zama's testnet is not decrypting new values right now";
    if (reserver < RESERVE_GAS_FLOOR * gasPrice || settler < SETTLE_GAS_FLOOR * gasPrice || desk < DRIPS_FLOOR * info.gasDrip) return 'the desk is out of test BNB for gas';
    const { free, empty } = this.#freeEstimate();
    if (empty || free < INVENTORY_FLOOR) return 'the desk is out of test dollars';
    if (this.#plan()[mode].capacity === 0 || this.#limits(mode).max < this.#limits(mode).min) return 'the limits of the desk leave no room for this';
    if (mode === 'own') return null;
    if (!this.#payer || now - this.#payer.at > STALE_MS / 3) return 'our test wallet is not answering';
    const p = this.#payer.v;
    if (now - this.#payerScanOkAt > STALE_MS) return 'our test wallet is reading the Zcash chain';
    if ((p.notes === 0 || p.spendable < PAYER_FLOOR) && !this.#notesComing(p)) return 'our test wallet is out of test ZEC';
    return null;
  }
  /** Change or a split is on its way, so an empty look at the wallet says nothing. */
  #notesComing = (p: PayerHealth) => p.splitting || p.needsSplit || p.open > 0;
  /** Things that pass by themselves within minutes. */
  #mustWait(mode: Mode): boolean {
    const { info } = this.#world!.v;
    if (info.openOrders >= info.maxOpenOrders) return true;
    if (this.#d.relayer.trial && this.#store.open().some((r) => r.state === 'RESERVING')) return true;
    const p = this.#payer?.v;
    return mode === 'demo' && !!p && (p.splitting || p.notes === 0);
  }
  #limits(mode: Mode): { min: number; max: number } {
    const rate = this.#d.usdMicrosPerZec ?? QUOTE_DEFAULTS.usdMicrosPerZec;
    const { maxOrder } = this.#world!.v.info;
    // The largest amount whose payout, rounded down, is still within the contract's limit.
    const most = Number(((maxOrder + 1n) * 100_000_000n - 1n) / rate);
    const { min, max } = mode === 'demo' ? DEMO_ZAT : OWN_ZAT;
    return { min, max: Math.min(max, most) };
  }

  /** When a run asked for now would begin: at once, at a time, or (null) nobody can say. */
  #startsAt(mode: Mode, position: number): number | null {
    const now = this.#now();
    const bucket = this.#plan()[mode];
    const level = this.#store.level(mode, bucket, now);
    if (this.#mustWait(mode)) return Math.max(now + 60_000, readyAt(bucket, level, position) ?? 0);
    if (mode === 'demo') return startEstimate(bucket, level, this.#running().map((r) => r.admittedAt!), PLACES, position, now);
    const open = this.#store.openOwn();
    const token = readyAt(bucket, level);
    if (token === null || (open.length < OPEN_OWN && token <= now)) return token;
    const place = open.length < OPEN_OWN ? token : Math.max(token, Math.min(...open.map((r) => this.#endOf(r))));
    // Whichever comes first: by itself, or from an order that nobody pays.
    return Math.min(place, ...open.filter((r) => this.#mayGiveBack(r)).map((r) => this.#unpaidUntil(r)));
  }
  /**
   * Whether, as far as anybody may know, this order can still turn out to be one that nobody paid. That it was paid is not told
   * before its release is on chain or its last block is past; until then the time in `#startsAt` may be too early.
   */
  #mayGiveBack(r: Run): boolean {
    const { db } = this.#d;
    if (!r.orderId) return true;
    if (isReleased(r, db.settlement(r.orderId))) return false;
    return this.#tip!.height <= db.order(r.orderId)!.quote.payByHeight + LATE_BLOCKS || !paymentOf(db, r.orderId, null);
  }
  /** When an own-wallet order gives its token back if no payment comes, at the usual pace of Zcash. */
  #unpaidUntil(r: Run): number {
    const tip = this.#tip!.height;
    const last = r.orderId ? this.#d.db.order(r.orderId)!.quote.payByHeight : tip + QUOTE_DEFAULTS.payWindowBlocks;
    return this.#now() + Math.max(1, last + LATE_BLOCKS + 1 - tip) * ZCASH_BLOCK_MS;
  }
  /** When a run that is not over is over at the latest, or for a demo run, usually. */
  #endOf(r: Run): number {
    const now = this.#now();
    const expiry = r.orderId ? this.#d.db.order(r.orderId)!.quote.expiry * 1000 : now + QUOTE_DEFAULTS.lockSeconds * 1000;
    return Math.max(now + 30_000, r.mode === 'demo' ? (r.admittedAt ?? now) + 180_000 : expiry);
  }
  #canStart(mode: Mode): boolean {
    if (this.pausedBecause(mode) || this.#mustWait(mode)) return false;
    return mode === 'demo' ? this.#running().length < PLACES : this.#store.openOwn().length < OPEN_OWN;
  }
  /** Inside write(). Takes a token; false when there is none. */
  #admit(run: Run, now: number): boolean {
    if (!this.#store.takeToken(run.mode, this.#plan()[run.mode], now)) return false;
    const ahead = this.#store.open().filter((r) => r.state === 'RESERVING').length;
    this.#store.update(run, { state: 'RESERVING', admittedAt: now, reserveBy: reserveBy(now, ahead) }, [{ code: 'admitted' }], now);
    return true;
  }
  /**
   * An own-wallet order that nobody paid gives back its token and its place, once no payment can release it any more:
   * otherwise a few visitors who only look close `/pay` for everybody. One with a payment that was never mined keeps its
   * token, for it was out for much longer than the 20 minutes that the bucket allows for; its place comes back when it expires.
   */
  #giveBack(): void {
    const { db } = this.#d;
    const now = this.#now();
    const w = db.watcherReport();
    if (!this.#world) return; // without the contract's limit the bucket would look empty
    for (const run of this.#store.ownWithToken(now - DAY_MS)) {
      const order = run.orderId ? db.order(run.orderId) : null;
      if (order && (paymentOf(db, order.orderId, null) || db.settlement(order.orderId))) continue;
      const closed = order !== null && w !== null && now - w.atMs < STALE_MS && w.scan.complete && w.scan.height > order.quote.payByHeight + LATE_BLOCKS;
      // RESERVE_FAILED is not here: such a reservation can still be mined, and then be paid and released.
      if (closed || (run.finishedAt !== null && (order === null || order.state === 'NO_INVENTORY'))) db.write('give-back', () => this.#store.giveBack(run, this.#plan().own, this.#now()));
    }
  }
  /** First come, first served. */
  #admitWaiting(): void {
    for (const run of this.#waiting()) {
      if (!this.#canStart('demo')) return;
      const now = this.#now();
      if (this.#store.level('demo', this.#plan().demo, now).tokens < 0.999999) return;
      if (!this.#d.db.write('admit', () => this.#admit(run, now))) return;
      this.#d.log('run', { runId: run.runId, state: 'RESERVING' });
      this.#advance(this.#store.run(run.runId)!);
    }
  }
  /** 7.5: only while no run needs the wallet. With no usable note at all the queue cannot move anyway. */
  #split(): void {
    const p = this.#payer?.v;
    if (!p?.needsSplit || p.open > 0 || this.#running().length || (this.#waiting().length && p.notes > 0)) return;
    this.#behind('split', 30_000, async () => {
      this.#payer = { v: { ...p, splitting: true, needsSplit: false }, at: this.#now() }; // nobody begins in between
      await this.#d.payer.split();
    });
  }
  #giveUp(run: Run): void {
    this.#d.db.write('left', () => this.#store.update(run, { state: 'ABANDONED', problem: 'left', counts: false }, [{ code: 'left' }], this.#now()));
    this.#d.log('run', { runId: run.runId, state: 'ABANDONED', problem: 'left' });
  }

  // -- What visitors ask ----------------------------------------------------------------------------------------

  /** Counts one request. The time from which more are taken, or null when this one is. */
  tooMany(ip: string): number | null {
    const now = this.#now();
    const [name] = this.#store.visitorNames(ip, now);
    const every = 60_000 / REQUESTS_PER_MINUTE;
    const old = this.#asked.get(name);
    const n = old ? Math.min(REQUESTS_PER_MINUTE, old.n + (now - old.at) / every) : REQUESTS_PER_MINUTE;
    if (this.#asked.size > 10_000) for (const [k, v] of this.#asked) if (now - v.at > 60_000) this.#asked.delete(k);
    if (n < 1) return now + Math.ceil((1 - n) * every);
    this.#asked.set(name, { n: n - 1, at: now });
    return null;
  }

  #wrong(b: unknown): string | null {
    if (typeof b !== 'object' || b === null || Array.isArray(b)) return 'the body is not an object';
    const r = b as Record<string, unknown>;
    const extra = Object.keys(r).find((k) => !fields.includes(k));
    if (extra !== undefined) return 'the body has a field that is not known';
    if (typeof r.clientRunId !== 'string' || !RUN_ID.test(r.clientRunId)) return 'clientRunId must be 32 hex characters';
    if (typeof r.runSecretHash !== 'string' || !/^0x[0-9a-f]{64}$/.test(r.runSecretHash)) return 'runSecretHash must be 32 bytes';
    if (r.mode !== 'demo' && r.mode !== 'own') return 'mode must be demo or own';
    for (const k of ['recipient', 'checker'] as const) if (typeof r[k] !== 'string' || !isAddress(r[k], { strict: false }) || r[k].toLowerCase() === zeroAddress) return `${k} is not an address`;
    for (const k of ['recipient', 'checker'] as const) if (PUBLISHED_CHECKERS.some((a) => a.toLowerCase() === (r[k] as string).toLowerCase())) return `${k} is the address whose key the website publishes`;
    if (typeof r.zatoshi !== 'string' || !/^[1-9]\d{0,9}$/.test(r.zatoshi)) return 'zatoshi must be a whole number as text';
    if (typeof r.wantsGas !== 'boolean') return 'wantsGas must be true or false';
    return null;
  }

  create(body: unknown, ip: string): Answer<Created | Limited | QueueFull> {
    const wrong = this.#wrong(body);
    if (wrong) return error(400, wrong);
    const r = body as CreateRun;
    const [recipient, checker] = [getAddress(r.recipient), getAddress(r.checker)];
    const old = this.#store.byClientId(r.clientRunId);
    if (old) {
      const same = old.secretHash === r.runSecretHash && old.mode === r.mode && old.recipient === recipient && old.checker === checker && old.zatoshi.toString() === r.zatoshi && old.wantsGas === r.wantsGas;
      return same ? { status: 200, body: { runId: old.runId, view: this.#view(old, false, 0) } } : error(400, 'this clientRunId was used for another run');
    }
    const paused = this.pausedBecause(r.mode);
    if (paused) return error(503, paused);
    const { min, max } = this.#limits(r.mode);
    const zat = Number(r.zatoshi);
    if (zat < min || zat > max) return error(400, `the amount must be between ${min} and ${max} zatoshi`);
    // Before it takes a run from the bucket that all visitors share.
    const no = unfit(this.#world!.v.info, this.#d.chain.desk, recipient, checker);
    if (no) return error(400, no);

    const now = this.#now();
    const names = this.#store.visitorNames(ip, now);
    const { open, today } = this.#store.ofVisitor(names, dayOf(now));
    if (open) return { status: 429, body: { scope: 'visitor', why: 'open', retryAt: this.#endOf(open) } };
    if (today(r.mode) >= PER_DAY) return { status: 429, body: { scope: 'visitor', why: 'day', retryAt: nextDay(now) } };

    const waiting = this.#waiting().length;
    const runId = randomBytes(16).toString('hex');
    const kind = this.#d.db.write('create', () => {
      // Whoever waits comes first, also in the moment between a free place and the next pass.
      const mayStart = this.#canStart(r.mode) && (r.mode === 'own' || waiting === 0) && this.#store.level(r.mode, this.#plan()[r.mode], now).tokens >= 0.999999;
      if (!mayStart && r.mode === 'own') return 'later';
      if (!mayStart && waiting >= QUEUE) return 'full';
      this.#store.insert({ runId, clientRunId: r.clientRunId, secretHash: r.runSecretHash, mode: r.mode, recipient, checker, zatoshi: BigInt(r.zatoshi), wantsGas: r.wantsGas, visitor: names[0], day: dayOf(now), createdAt: now });
      const run = this.#store.run(runId)!;
      if (!mayStart) this.#store.update(run, {}, [{ code: 'queued' }], now);
      else if (!this.#admit(run, now)) throw new Error('a token was there and is gone');
      return 'made';
    });
    if (kind === 'later') return { status: 429, body: { scope: 'global', retryAt: this.#startsAt('own', 1) ?? now + 3_600_000 } };
    if (kind === 'full') return { status: 409, body: { queueFull: true, retryAt: this.#startsAt('demo', waiting + 1) } };
    const run = this.#store.run(runId)!;
    this.#d.log('run', { runId, state: run.state, mode: r.mode });
    if (run.state !== 'QUEUED') this.#advance(run);
    return { status: 201, body: { runId, view: this.#view(this.#store.run(runId)!, false, 0) } };
  }

  #view(run: Run, secret: boolean, after: number): RunView {
    const now = this.#now();
    const c = { now, zcashTip: this.#tip?.height ?? 0, secret, after };
    if (run.state !== 'QUEUED') return runView(this.#store, run, c);
    const position = this.#waiting().findIndex((r) => r.runId === run.runId) + 1;
    const at = this.#world ? this.#startsAt('demo', position) : null;
    return runView(this.#store, run, { ...c, queue: { position, etaSeconds: Math.ceil(((at ?? now + 60_000) - now) / 1000) } });
  }
  /** Whether this is the 32-byte secret whose hash the run carries. */
  #knows(run: Run, secret: string | null): boolean {
    return secret !== null && /^0x[0-9a-f]{64}$/.test(secret) && sha256(hexToBytes(secret as Hex)) === run.secretHash;
  }

  get(id: string, after: number, secret: string | null): Answer<{ view: RunView }> {
    const run = this.#store.run(id);
    if (!run) return error(404, 'not found');
    const mine = this.#knows(run, secret);
    if (mine) this.#polls.set(id, this.#now()); // only the visitor's own page keeps a place in the queue
    return { status: 200, body: { view: this.#view(run, mine, after) } };
  }

  /** The browser has checked the lock. Refused unless our own reading of the order is RESERVED too. */
  pay(id: string, secret: string | null): Answer<Record<string, never>> {
    const run = this.#store.run(id);
    if (!run || !this.#knows(run, secret)) return error(404, 'not found');
    if (run.mode !== 'demo') return error(409, 'this order is paid from your own wallet');
    if (run.payAt !== null) return { status: 200, body: {} };
    this.#advance(run);
    const now = this.#store.run(id)!;
    if (now.state !== 'RESERVED' || this.#d.db.order(now.orderId!)?.state !== 'RESERVED') return error(409, 'this run is not waiting for a payment');
    this.#d.db.write('pay', () => this.#store.update(now, { payAt: this.#now(), state: 'PAYING' }, [{ code: 'pay_accepted' }], this.#now()));
    this.#d.log('run', { runId: id, state: 'PAYING' });
    this.#advance(this.#store.run(id)!);
    return { status: 202, body: {} };
  }

  leave(id: string, secret: string | null): Answer<Record<string, never>> {
    const run = this.#store.run(id);
    if (!run || !this.#knows(run, secret)) return error(404, 'not found');
    if (run.state === 'QUEUED') this.#giveUp(run);
    else if (run.problem !== 'left') return error(409, 'this run has begun');
    return { status: 200, body: {} };
  }

  status(): Answer<Status> {
    const now = this.#now();
    const w = this.#world?.v;
    if (!w) return error(503, this.pausedBecause('demo') ?? 'the desk is starting');
    const waiting = this.#waiting().length;
    const kind = (mode: Mode): { mode: OpenMode; reason: string | null; nextSlotAt: number | null } => {
      const reason = this.pausedBecause(mode);
      if (reason) return { mode: 'paused', reason, nextSlotAt: null };
      const ready = this.#canStart(mode) && this.#store.level(mode, this.#plan()[mode], now).tokens >= 0.999999 && (mode === 'own' || waiting === 0);
      return { mode: ready ? 'live' : 'full', reason: null, nextSlotAt: ready ? null : this.#startsAt(mode, mode === 'demo' ? waiting + 1 : 1) };
    };
    const { demo } = this.#plan();
    const { tokens } = this.#store.level('demo', demo, now);
    const within = (ms: number) => (demo.capacity === 0 ? 0 : Math.floor(tokens + ms / demo.everyMs + 1e-9));
    const [own, one] = [this.#limits('own'), this.#limits('demo')];
    const runs = this.#store.settled(10).map((r) => this.#recent(r)).filter((r) => r !== null);
    const times = runs.map((r) => r.seconds).sort((a, b) => a - b);
    return {
      status: 200,
      body: {
        backend: 'up', ...kind('demo'), own: kind('own'),
        queue: { running: this.#running().length, waiting, cap: QUEUE }, budget: { hourLeft: within(3_600_000), dayLeft: within(86_400_000) },
        limits: {
          minZat: own.min, maxZat: own.max, demoMinZat: one.min, demoMaxZat: one.max, maxOrder: w.info.maxOrder.toString(), drip: w.info.gasDrip.toString(),
          usdMicrosPerZec: Number(this.#d.usdMicrosPerZec ?? QUOTE_DEFAULTS.usdMicrosPerZec), minConf: QUOTE_DEFAULTS.minConf,
        },
        desk: this.#d.chain.desk, token: w.info.token, payTo: this.#d.payTo, zcashTip: this.#tip?.height ?? 0,
        lastRun: runs[0] ? { finishedAt: runs[0].finishedAt, seconds: runs[0].seconds } : null,
        recent: { finished: this.#store.settledCount(), medianSeconds: times.length ? times[Math.floor(times.length / 2)]! : null, runs },
        serverTime: now,
      },
    };
  }
  #recent(r: Run): RecentRun | null {
    const { db } = this.#d;
    const settlement = r.orderId && db.settlement(r.orderId);
    const reserveTx = r.orderId && db.order(r.orderId)!.reserveTx;
    if (!settlement || !settlement.txHash || !settlement.note || !reserveTx) return null;
    return { runId: r.runId, finishedAt: r.finishedAt!, seconds: Math.round((r.finishedAt! - r.admittedAt!) / 1000), reserveTx, settleTx: settlement.txHash, txid: settlement.note.txid };
  }
}
