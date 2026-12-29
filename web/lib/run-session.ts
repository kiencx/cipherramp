// One run as this browser lives it: makes the keys, polls the desk, checks what the desk says against chain 97, lets
// the payment happen only when every check has passed, and reads the result. docs/DESIGN-G2.md sections 2, 4 and 6.
// Two kinds: `demo` (our test wallet pays, the recipient's key is made here) and `own` (the visitor pays from their own
// Zcash wallet to an address of theirs; only the checker key is made here).
import { type Address, type Hex, isAddress, isAddressEqual, sha256 } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { type Api, mergeEvents, type Refusal, type ZcashTx } from './api';
import type { DeskReader, Receipt } from './chain';
import type { Handed } from './noir';
import type { Shared } from './share';
import { DEMO_ZAT, DESK, ONWARD, TOKEN } from './config';
import { ALREADY_SPENT, type OpenReader, type OpenSender } from './fhe';
import { errorText, group } from './format';
import { isOver, type RunEvent, type RunView } from '@cipherramp/protocol/api';
import { ZERO_HANDLE } from '@cipherramp/protocol/constants';
import { isShieldedPool, nullifierOf } from '@cipherramp/protocol/nullifier';
import { quoteToJson, random32, type SignedQuote, type SignedQuoteJson } from '@cipherramp/protocol/quote';
import { type Asked, checkQuote, checkReservation, compareWithRequest, type Failure, parseSignedQuote } from './taker';

export interface SessionDeps {
  api: Api;
  chain: DeskReader;
  openReader: OpenReader;
  openSender: OpenSender;
  /** sessionStorage for demo runs: the keys die with the tab. localStorage for own orders, until the visitor removes them. */
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null;
  storageKey?: string;
  /** Divides every wait. 1 except against the mock and in tests. */
  speed?: number;
}
export type Kind = 'demo' | 'own';
interface Saved {
  mode: Kind;
  createdAt: number;
  clientRunId: string;
  runSecret: Hex;
  recipient: Address;
  /** Null for an own order: that key is in the visitor's wallet and is never asked for. */
  recipientKey: Hex | null;
  checkerKey: Hex;
  zatoshi: string;
  runId: string | null;
  /** Own orders: the quote whose lock this browser has read and accepted. */
  accepted?: { signed: SignedQuoteJson; reserveTx: Hex };
  /** Own orders: the payment was handed to a wallet in this browser. Kept, so that a reload does not ask for it again. */
  handed?: Handed;
  /** The onward transfer of a demo run. `raw` is the signed transaction: sent again as it is, never made twice. */
  onward?: { key: Hex; raw: Hex | null; tx: Hex | null };
}
export type CheckState = 'waiting' | 'checking' | 'ok' | 'refused' | 'unavailable';
export interface Proof {
  /** `ok`: the chain released this order for this very payment, and Zcash has it in the named block, deep enough. */
  state: CheckState;
  /** `refused`: what is wrong. `unavailable`: who did not answer. */
  why: string | null;
  /** The transaction as a public Zcash server showed it, last asked. */
  seen: { txid: string; height: number; blockHash: string; depth: number } | null;
  /** The receipt on BNB Chain releases this order. For somebody else's run: and that of the lock locked it. */
  released: boolean;
}
export interface Snapshot {
  phase: 'idle' | 'starting' | 'running' | 'stopped' | 'gone';
  mode: Kind;
  /** True when the keys of this run are in this browser. */
  owned: boolean;
  recipient: Address | null;
  checker: Address | null;
  zatoshi: bigint | null;
  startedAt: number | null;
  view: RunView | null;
  events: readonly RunEvent[];
  clock: { server: number; local: number } | null;
  /** The quote this browser has checked. Later answers cannot change it. */
  signed: SignedQuote | null;
  quote: { state: CheckState; failed: readonly Failure[] };
  lock: { state: CheckState | 'zero'; failed: readonly Failure[]; handle: Hex | null; value: bigint | null };
  /** Own orders: where this browser saw the lock it accepted, and that the order was still open on chain then. */
  accepted: { reserveTx: Hex; open: boolean } | null;
  /** Own orders: the Zcash height and the chain's time, as last read. `local` is this browser's clock at that moment. */
  tip: { height: number; chainTime: number; local: number } | null;
  /** The height was asked for and did not come. Before that, no height only means that the first answer is on its way. */
  tipMissed: boolean;
  pay: 'no' | 'asking' | 'asked' | 'refused';
  /** Own orders: what a wallet in this browser was handed, and what it said. */
  handed: Handed | null;
  /** `receipt`: what the order paid, read with the checker key. `balance`: read with the recipient's key. */
  arrival: { state: CheckState; what: 'balance' | 'receipt'; handle: Hex | null; value: bigint | null; gas: bigint | null; why: string | null };
  /** What this browser found out itself about the payment and the release the desk names. */
  proof: Proof;
  onward: Onward;
  /** The desk has not answered for a while. */
  lost: boolean;
  /** This browser gave the reservation up: section 8. */
  gaveUp: boolean;
  startError: { kind: Refusal; retryAt: number | null; reason?: string } | null;
}
/** The payment a one-button run can end with. `failed`: nothing was signed. `unavailable`: signed and sent, and no answer
 *  yet about it, or about its amounts when it is `final`. No second try after the other four: `reverted`, `zero` and
 *  `wrong` are final, and with `elsewhere` another tab has sent this address's one transaction. */
export interface Onward {
  state: 'no' | 'encrypting' | 'sent' | 'reading' | 'ok' | 'failed' | 'unavailable' | 'reverted' | 'zero' | 'wrong' | 'elsewhere';
  to: Address | null;
  tx: Hex | null;
  final: boolean;
  block: bigint | null;
  left: bigint | null;
  received: bigint | null;
  /** The amount as everybody sees it: the ciphertext in the token's event. */
  handle: Hex | null;
  why: string | null;
}
const NO_ONWARD: Onward = { state: 'no', to: null, tx: null, final: false, block: null, left: null, received: null, handle: null, why: null };
export const IDLE: Snapshot = {
  phase: 'idle', mode: 'demo', owned: false, recipient: null, checker: null, zatoshi: null, startedAt: null, view: null, events: [], clock: null, signed: null,
  quote: { state: 'waiting', failed: [] }, lock: { state: 'waiting', failed: [], handle: null, value: null }, accepted: null, tip: null, tipMissed: false, pay: 'no', handed: null,
  arrival: { state: 'waiting', what: 'balance', handle: null, value: null, gas: null, why: null }, proof: { state: 'waiting', why: null, seen: null, released: false }, onward: NO_ONWARD,
  lost: false, gaveUp: false, startError: null,
};

/** While the desk answers it decides when a reservation is given up (services/src/api/progress.ts: 2 minutes and half a
 *  minute more for each one before it, longer while its transaction is under way, which is given up after 10 minutes). This
 *  browser stops by itself when the desk was silent for so long, or past everything the desk may take. */
const RESERVE_SILENT_MS = 90_000;
const RESERVE_LONGEST_MS = 20 * 60_000;
const TIP_EVERY_MS = 20_000;
const PEEK_EVERY_MS = 5_000;
/** Long enough for a slow phone to load the 5 MB the first encryption needs. */
const ENCRYPT_MS = 120_000;
/** Confirmations the desk waits for, where the quote that says so is not known. */
export const MIN_CONF = 3;
/** A height this old says nothing about how many blocks are left. */
export const TIP_STALE_MS = 120_000;

/** Own orders: a payment was seen, and it is in no Zcash block. Anybody can send one with the number of this order, and one that
 *  is never mined, so for this browser the order is not paid by it. */
export const onlySeen = (v: RunView): boolean => v.mode === 'own' && v.payment !== undefined && v.payment.height === null;

/** Where Zcash has the payment, against what the desk says. `behind`: that server cannot know yet. */
function placed(p: NonNullable<RunView['payment']>, z: ZcashTx, need: number): { state: 'ok' | 'behind' } | { state: 'wrong'; why: string } {
  if (z.height !== null && z.height !== p.height) return { state: 'wrong', why: `Zcash has that transaction in block ${group(z.height)}, not where the desk says` };
  if (z.height !== null && z.blockHash !== p.blockHash) return { state: 'wrong', why: `Zcash has another block ${group(z.height)} than the desk names` };
  if (p.height === null) return { state: 'wrong', why: 'the desk names no block for that transaction' };
  if (z.tip - p.height + 1 < need) return { state: 'behind' };
  return z.height === null ? { state: 'wrong', why: 'that transaction is in no Zcash block' } : { state: 'ok' };
}

/** A whole number from min to max, each equally likely. */
export function randomZat(min = DEMO_ZAT.min, max = DEMO_ZAT.max): bigint {
  const span = max - min + 1;
  const top = Math.floor(2 ** 32 / span) * span;
  for (;;) {
    const n = crypto.getRandomValues(new Uint32Array(1))[0]!;
    if (n < top) return BigInt(min + (n % span));
  }
}
async function within<T>(ms: number, why: string, work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, no) => (timer = setTimeout(() => no(new Error(why)), ms)))]);
  } finally {
    clearTimeout(timer);
  }
}
const onlyUnavailable = (f: readonly Failure[]) => f.length > 0 && f.every((x) => x.unavailable);
const isKey = (v: unknown): v is Hex => typeof v === 'string' && /^0x[0-9a-f]{64}$/.test(v);

export class RunSession {
  #d: SessionDeps;
  #s: Snapshot = IDLE;
  #listeners = new Set<() => void>();
  #keys: Saved | null = null;
  #runId: string | null = null;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #misses = 0;
  #life = 0;
  #tipAskedAt = 0;
  /** False when the browser refused to store the keys. */
  #kept = true;
  #peekedAt = 0;

  constructor(d: SessionDeps) {
    this.#d = d;
  }
  subscribe = (l: () => void): (() => void) => {
    this.#listeners.add(l);
    return () => this.#listeners.delete(l);
  };
  snapshot = (): Snapshot => this.#s;
  /** The desk's clock, carried on since its last answer. The visitor's own clock may be wrong. */
  now = (): number => (this.#s.clock ? this.#s.clock.server + (Date.now() - this.#s.clock.local) : Date.now());

  #set(patch: Partial<Snapshot>): void {
    this.#s = { ...this.#s, ...patch };
    for (const l of this.#listeners) l();
  }
  get #speed() {
    return this.#d.speed ?? 1;
  }
  #wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms / this.#speed));
  get #key() {
    return this.#d.storageKey ?? 'cipherramp/run/1';
  }
  /** `handed`: this tab has just decided on that part. Otherwise what is stored stays: it may be another tab's. */
  #save(handed = false): void {
    if (!handed && this.#keys?.runId) {
      const v = this.#stored();
      if (v) this.#keys.handed = v.handed;
    }
    try {
      this.#d.storage?.setItem(this.#key, JSON.stringify(this.#keys));
      this.#kept = true;
    } catch {
      this.#kept = false;
      // Storage is off: the run works, a reload does not find it again.
    }
  }
  #load(): Saved | null {
    try {
      const v = JSON.parse(this.#d.storage?.getItem(this.#key) ?? 'null') as Saved | null;
      if (!v || !isKey(v.checkerKey) || !isKey(v.runSecret) || !isAddress(v.recipient)) return null;
      return v.mode === 'own' ? { ...v, recipientKey: null } : isKey(v.recipientKey) ? v : null;
    } catch {
      return null;
    }
  }

  /** Ends polling; the keys stay in the browser's storage. */
  close(): void {
    this.#life++;
    clearTimeout(this.#timer);
  }
  /** Forgets the run and its keys. */
  reset(): void {
    this.close();
    this.#keys = null;
    this.#runId = null;
    try {
      this.#d.storage?.removeItem(this.#key);
    } catch {
      // nothing was stored
    }
    this.#set(IDLE);
  }

  // Own orders lie in localStorage, so two tabs can show the same one. What was handed to a wallet is therefore decided
  // on the stored record, never on this tab's copy of it.
  /** This order as stored now. `undefined`: storage does not work, only this tab knows. Null: removed, or another order. */
  #stored(): Saved | null | undefined {
    if (!this.#d.storage || !this.#kept) return undefined;
    const v = this.#load();
    return v && v.clientRunId === this.#keys?.clientRunId ? v : null;
  }
  /** Would a reload find this run? True as well when storage holds it and takes no more writes. */
  #isStored(): boolean {
    return this.#load()?.clientRunId === this.#keys?.clientRunId;
  }
  /** Another tab may have changed the record. */
  reread = (): void => {
    const v = this.#stored();
    if (!v || !this.#keys) return;
    if (JSON.stringify(v.handed ?? null) === JSON.stringify(this.#s.handed)) return;
    this.#keys.handed = v.handed;
    this.#set({ handed: v.handed ?? null });
  };
  #isOrder(orderId: Hex): boolean {
    return this.#s.mode === 'own' && this.#keys !== null && this.#s.signed?.quote.orderId === orderId;
  }
  #hold(handed: Handed | null): void {
    this.#keys!.handed = handed ?? undefined;
    this.#save(true);
    this.#set({ handed });
  }
  /** Right before a wallet gets the payment. False: it must not, because it was handed over already or the order is gone. */
  hand(orderId: Hex, attempt: string): boolean {
    if (!this.#isOrder(orderId)) return false;
    const stored = this.#stored();
    if (stored === null) return false;
    const before = stored ? stored.handed : this.#keys!.handed;
    if (before && before.state !== 'back') {
      this.reread();
      return false;
    }
    const found = this.#isStored(); // also when an earlier write was refused: a reload finds what is there
    this.#hold({ state: 'asked', txid: null, attempt });
    if (this.#kept || !found) return true;
    // Storage held this order and refuses now: a reload would not know of the payment, so there is none.
    this.#keys!.handed = before;
    this.#set({ handed: before ?? null });
    return false;
  }
  /** The wallet's answer to that attempt, or (`back`) the visitor's word that nothing was sent. The answer may come
   *  after the order was removed, and after another tab made an attempt of its own: only `sent` replaces that. */
  answered(orderId: Hex, attempt: string, handed: Handed | null): void {
    if (!this.#isOrder(orderId)) return;
    const stored = this.#stored();
    if (stored === null) {
      if (handed?.state === 'sent') this.#set({ handed }); // removed in another tab: said here, not stored again
      return;
    }
    const before = stored ? stored.handed : this.#keys!.handed;
    const known = before?.state === 'sent' && before.attempt === attempt; // a tab that still showed the question does not undo it
    if (handed?.state === 'sent' || (before?.attempt === attempt && !known)) this.#hold(handed);
    else this.reread();
  }

  /** Without an argument the one-button run; with one, an order the visitor pays from their own Zcash wallet. */
  async start(own?: { recipient: Address; zatoshi: bigint }): Promise<void> {
    this.reset();
    const recipientKey = own ? null : generatePrivateKey();
    this.#keys = {
      mode: own ? 'own' : 'demo', createdAt: Date.now(), clientRunId: random32().slice(2, 34), runSecret: random32(), checkerKey: generatePrivateKey(), recipientKey,
      recipient: own ? own.recipient : privateKeyToAccount(recipientKey!).address, zatoshi: (own ? own.zatoshi : randomZat()).toString(), runId: null,
    };
    this.#save(); // before the first request, so that a reload repeats it instead of making another run
    await this.#create();
  }
  /** Goes on with this browser's run after a reload. False when there is none. */
  async resume(runId?: string): Promise<boolean> {
    const saved = this.#load();
    if (!saved || (runId !== undefined && saved.runId !== runId)) return false;
    this.close();
    this.#keys = saved;
    if (!saved.runId) await this.#create();
    else {
      this.#own();
      this.#recall();
      this.#follow(saved.runId);
    }
    return true;
  }
  /** Somebody else's run: what anyone with the link sees. */
  watch(runId: string): void {
    this.close();
    this.#set({ ...IDLE, phase: 'starting' });
    this.#follow(runId);
  }

  #own(): void {
    const k = this.#keys!;
    this.#set({
      ...IDLE, phase: 'starting', mode: k.mode, owned: true, zatoshi: BigInt(k.zatoshi), startedAt: k.createdAt, recipient: k.recipient, checker: privateKeyToAccount(k.checkerKey).address,
      handed: k.handed ?? null,
      onward: { ...IDLE.onward, tx: k.onward?.tx ?? null, to: k.onward ? privateKeyToAccount(k.onward.key).address : null },
    });
  }
  /** An own order whose lock was accepted before the reload. Its window to pay may be nearly over now, which is no
   *  reason to refuse a quote that may already be paid; whether it may still be paid is decided by payWindow(). */
  #recall(): void {
    const a = this.#keys!.accepted;
    const p = a && parseSignedQuote(a.signed);
    if (!p?.ok || compareWithRequest(p.signed, this.#asked).length) return;
    this.#set({ signed: p.signed, quote: { state: 'ok', failed: [] }, accepted: { reserveTx: a!.reserveTx, open: false } });
    void this.checkLockAfterwards();
  }
  get #asked(): Asked {
    return { recipient: this.#s.recipient!, checker: this.#s.checker!, zatoshi: this.#s.zatoshi!, wantsGas: true };
  }
  async #create(): Promise<void> {
    const life = ++this.#life;
    const k = this.#keys!;
    this.#own();
    const a = this.#asked;
    for (let attempt = 0; ; attempt++) {
      const r = await this.#d.api.create({
        clientRunId: k.clientRunId, runSecretHash: sha256(k.runSecret), mode: k.mode, recipient: a.recipient, checker: a.checker, zatoshi: k.zatoshi, wantsGas: true,
      });
      if (life !== this.#life) return;
      if (r.ok) {
        k.runId = r.view.runId;
        this.#save();
        this.#runId = r.view.runId;
        this.#apply(r.view);
        this.#schedule();
        return;
      }
      if (r.kind === 'unavailable' && attempt < 2) {
        await this.#wait(2_000);
        if (life !== this.#life) return;
        continue;
      }
      const { kind, retryAt, reason } = r;
      this.reset();
      this.#set({ startError: { kind, retryAt, ...(reason && { reason }) } });
      return;
    }
  }
  #follow(runId: string): void {
    this.#life++;
    this.#runId = runId;
    this.#misses = 0;
    void this.#poll();
  }

  #schedule(): void {
    clearTimeout(this.#timer);
    const v = this.#s.view;
    if (this.#s.phase === 'stopped' || this.#s.phase === 'gone') return;
    if (v && isOver(v.state)) return;
    const every = typeof document !== 'undefined' && document.hidden ? 10_000 : v?.state === 'QUEUED' ? 5_000 : 2_000;
    this.#timer = setTimeout(() => void this.#poll(), Math.max(100, every / this.#speed));
  }
  async #poll(): Promise<void> {
    const life = this.#life;
    const r = await this.#d.api.get(this.#runId!, this.#s.events.at(-1)?.seq ?? 0, this.#keys?.runSecret);
    if (life !== this.#life) return;
    if (r.ok) {
      this.#misses = 0;
      this.#apply(r.view);
    } else if (r.kind === 'gone') {
      this.#set({ phase: 'gone' });
      void this.#askChain();
    } else if (++this.#misses >= 2) {
      this.#set({ lost: true });
      this.#watchReservation();
      if (this.#misses % 10 === 2) void this.#askChain();
    }
    if (this.#s.mode === 'own' && this.#s.accepted && (!this.#s.view?.payment || onlySeen(this.#s.view))) void this.#readTip();
    this.#schedule();
  }
  #apply(view: RunView): void {
    if (this.#s.view && view.seq < this.#s.view.seq) return; // an older answer that came late
    const events = mergeEvents(this.#s.events, view.events);
    this.#set({
      phase: this.#s.phase === 'stopped' ? 'stopped' : 'running', view, events, clock: { server: view.serverTime, local: Date.now() }, lost: false,
      startedAt: events[0]?.at ?? view.serverTime, mode: view.mode,
    });
    this.#watchReservation();
    void this.#peek();
    // The desk opens a payment with its last answer.
    if (view.settle?.final && (view.opening || isOver(view.state)) && this.#s.proof.state === 'waiting') void this.checkProof();
    void this.#advance();
  }
  /** Section 8, "server restarts during reservation". Safe to say "nothing was paid": this browser has not asked. */
  #watchReservation(): void {
    const { view, events, owned, phase, accepted, lost, clock } = this.#s;
    if (!owned || phase !== 'running' || !view || view.reserve?.final || accepted || isOver(view.state)) return;
    const admitted = events.find((e) => e.code === 'admitted')?.at;
    const silent = lost && this.now() - clock!.server > RESERVE_SILENT_MS / this.#speed;
    if (admitted !== undefined && (silent || this.now() - admitted > RESERVE_LONGEST_MS)) this.#stop({ gaveUp: true });
  }
  #stop(patch: Partial<Snapshot>): void {
    clearTimeout(this.#timer);
    this.#set({ ...patch, phase: 'stopped' });
  }

  async #advance(): Promise<void> {
    const s = this.#s;
    if (!s.owned || s.phase !== 'running' || !s.view) return;
    if (!s.signed && s.view.signedQuote && s.quote.state !== 'checking') await this.#readQuote(s.view.signedQuote);
    else if (s.signed && !s.accepted && s.view.reserve?.final && (['RESERVED', 'NO_INVENTORY'].includes(s.view.state) || (s.view.state === 'PAID' && onlySeen(s.view))) && s.lock.state === 'waiting') await this.checkLock();
    else if (s.lock.state === 'ok' && s.pay === 'no' && s.view.state === 'RESERVED') await this.#pay();
    if (this.#s.signed && this.#s.view?.settle?.final && this.#s.arrival.state === 'waiting') await this.checkArrival();
  }
  async #readQuote(json: unknown): Promise<void> {
    const life = this.#life;
    this.#set({ quote: { state: 'checking', failed: [] } });
    const p = parseSignedQuote(json);
    const failed = p.ok ? await checkQuote({ chain: this.#d.chain, zcashTip: this.#d.api.zcashTip }, this.#asked, p.signed) : [p.failure];
    if (life !== this.#life) return;
    // After a reload in the middle of a paid run the time left is naturally shorter. That only matters before paying.
    const v = this.#s.view;
    const paid = v !== null && !onlySeen(v) && (Boolean(v.payment) || ['PAYING', 'PAID', 'CONFIRMING', 'RELEASE_QUEUED', 'SETTLING', 'SETTLED'].includes(v.state));
    const counts = paid ? failed.filter((f) => f.field !== 'payByHeight' && f.field !== 'expiry') : failed;
    if (p.ok && counts.length === 0) {
      this.#set({ signed: p.signed, quote: { state: 'ok', failed: [] }, ...(paid ? { pay: 'asked' as const } : {}) });
      if (paid) void this.checkLockAfterwards();
      else void this.#advance();
    } else if (onlyUnavailable(counts)) this.#set({ quote: { state: 'unavailable', failed: counts } }); // tried again with the next answer
    else this.#stop({ quote: { state: 'refused', failed: counts } });
  }
  /** All checks, then the payment (demo) or the payment request (own). Also the "Try again" button. */
  checkLock = async (): Promise<void> => {
    const { signed, view, lock } = this.#s;
    if (this.#s.accepted) return this.checkLockAfterwards();
    if (!signed || !view?.reserve || lock.state === 'checking' || lock.state === 'ok') return;
    const life = this.#life;
    const reserveTx = view.reserve.tx;
    this.#set({ lock: { ...lock, state: 'checking', failed: [] } });
    const reader = this.#d.openReader(this.#keys!.checkerKey);
    reader.catch(() => {}); // surfaces below, in the lock check
    const decrypt = async (h: Hex, c: Address) => (await reader).decrypt(h, c);
    const until = Date.now() + 20_000 / this.#speed;
    for (let wait = 1_000; ; wait = Math.min(wait * 2, 8_000)) {
      const r = await checkReservation({ chain: this.#d.chain, zcashTip: this.#d.api.zcashTip, decrypt }, this.#asked, signed, reserveTx);
      if (life !== this.#life) return;
      if (r.ok) {
        if (this.#s.mode === 'own') {
          this.#keys!.accepted = { signed: { desk: signed.desk, quote: quoteToJson(signed.quote), signature: signed.signature }, reserveTx };
          this.#save(); // before the request is shown: whoever pays it must find the order again
          this.#set({ lock: { state: 'ok', failed: [], handle: r.handle, value: r.locked }, accepted: { reserveTx, open: true } });
          return this.#readTip(true);
        }
        this.#set({ lock: { state: 'ok', failed: [], handle: r.handle, value: r.locked } });
        return this.#pay();
      }
      const seen = { failed: r.failed, handle: r.handle, value: r.locked };
      if (r.locked === 0n) return this.#stop({ lock: { state: 'zero', ...seen } });
      if (!onlyUnavailable(r.failed)) return this.#stop({ lock: { state: 'refused', ...seen } });
      if (Date.now() + wait / this.#speed > until) return this.#set({ lock: { state: 'unavailable', ...seen } });
      if (r.handle && this.#s.lock.handle !== r.handle) this.#set({ lock: { ...this.#s.lock, handle: r.handle } });
      await this.#wait(wait);
      if (life !== this.#life) return;
    }
  };
  /** After a reload: reads the lock of a quote that was accepted before. It never starts a payment of ours. */
  checkLockAfterwards = async (): Promise<void> => {
    const { signed, lock } = this.#s;
    if (!signed || lock.state === 'checking') return;
    const k = this.#keys; // polling starts again meanwhile, so the run is what must be the same
    this.#set({ lock: { ...lock, state: 'checking', failed: [] } });
    try {
      const o = await this.#d.chain.order(signed.quote.orderId, true);
      const value = await (await this.#d.openReader(this.#keys!.checkerKey)).decrypt(o.locked, signed.desk);
      if (k !== this.#keys) return;
      const good = value === signed.quote.payout;
      this.#set({
        lock: { state: good ? 'ok' : 'refused', failed: good ? [] : [{ field: 'lock', why: 'the locked amount is not the quoted one' }], handle: o.locked, value },
        ...(this.#s.accepted ? { accepted: { ...this.#s.accepted, open: good && o.status === 'Reserved' } } : {}),
      });
    } catch (e) {
      if (k !== this.#keys) return;
      this.#set({ lock: { ...this.#s.lock, state: 'unavailable', failed: [{ field: 'lock', why: errorText(e), unavailable: true }] } });
    }
    void this.#advance();
  };
  /** Own orders: how much of the window to pay is left, from two public sources and not from the desk. */
  async #readTip(now = false): Promise<void> {
    if (!now && Date.now() - this.#tipAskedAt < TIP_EVERY_MS / this.#speed) return;
    this.#tipAskedAt = Date.now();
    const life = this.#life;
    try {
      const [height, chainTime] = await Promise.all([this.#d.api.zcashTip(), this.#d.chain.now()]);
      if (life === this.#life) this.#set({ tip: { height, chainTime, local: Date.now() } });
    } catch {
      // The last reading grows old, and payWindow() stops trusting it.
      if (life === this.#life && !this.#s.tipMissed) this.#set({ tipMissed: true });
    }
  }
  async #pay(): Promise<void> {
    if (this.#s.mode !== 'demo' || this.#s.lock.state !== 'ok' || this.#s.pay !== 'no') return;
    const life = this.#life;
    this.#set({ pay: 'asking' });
    for (let attempt = 0; attempt < 20; attempt++) {
      const r = await this.#d.api.pay(this.#runId!, this.#keys!.runSecret);
      if (life !== this.#life) return;
      if (r !== 'unavailable') return this.#set({ pay: r === 'accepted' ? 'asked' : 'refused' });
      await this.#wait(2_000);
      if (life !== this.#life) return;
    }
    this.#set({ pay: 'no' });
  }

  /** Before the end: looks the payment up as soon as the desk names its block, so that the slip need not take its word. */
  async #peek(): Promise<void> {
    const { view, signed, proof, phase } = this.#s;
    const p = view?.payment;
    if (phase !== 'running' || !p || p.height === null || p.blockHash === null || proof.state !== 'waiting') return;
    const need = signed?.quote.minConf ?? MIN_CONF;
    const same = proof.seen?.txid === p.txid && proof.seen.height === p.height && proof.seen.blockHash === p.blockHash;
    if (same && (p.confirmations < need || proof.seen!.depth >= need)) return;
    if (Date.now() - this.#peekedAt < PEEK_EVERY_MS / this.#speed) return;
    this.#peekedAt = Date.now();
    const life = this.#life;
    const z = await this.#d.api.zcashTx(p.txid).catch(() => null);
    // Another answer than the desk's proves nothing yet: a block may be on its way to that server. checkProof decides.
    if (life === this.#life && z) this.#saw(p.txid, z);
  }
  #saw(txid: string, z: ZcashTx): void {
    const seen = z.height === null || z.blockHash === null ? null : { txid, height: z.height, blockHash: z.blockHash, depth: z.tip - z.height + 1 };
    this.#set({ proof: { ...this.#s.proof, seen } });
  }
  /**
   * Is it true what the desk says about the payment? The release on BNB Chain must name the number that is computed here
   * from the payment, and Zcash must have it in that block, deep enough: the same as in recorded mode. For a stranger's
   * look at an own order nothing about the payment is in the view, and only the chain's side is checked. Silence is not
   * a failure. Also the "Try again" button.
   */
  checkProof = async (): Promise<void> => {
    if (['checking', 'ok'].includes(this.#s.proof.state) || !this.#s.view?.settle?.final) return;
    const life = this.#life;
    const say = (p: Partial<Proof>) => life === this.#life && this.#set({ proof: { ...this.#s.proof, ...p } });
    say({ state: 'checking', why: null });
    const { owned } = this.#s;
    const told = owned || this.#s.view.mode === 'demo'; // the desk shows a payment to whom it may
    if (told && !(this.#s.view.payment && this.#s.view.opening)) {
      const r = await this.#d.api.get(this.#runId!, this.#s.events.at(-1)?.seq ?? 0, this.#keys?.runSecret);
      if (life !== this.#life) return;
      if (r.ok) this.#apply(r.view);
    }
    const { view, signed } = this.#s;
    const { payment: p, opening, settle, reserve } = view!;
    const orderId = (signed?.quote.orderId ?? view!.orderId)?.toLowerCase();
    if (!p && told) return void say({ state: 'unavailable', why: 'the desk has not named the payment' });
    if (p && !opening) return void say({ state: 'unavailable', why: 'the desk has not shown which payment the release names' });
    if (p && !isShieldedPool(p.pool)) return void say({ state: 'refused', why: 'the desk names a pool that is not shielded' });
    const number = p && nullifierOf(DESK, { txid: p.txid, pool: p.pool as 'ironwood', index: p.index, payKey: opening!.payKey }).toLowerCase();
    let released: Receipt | null = null;
    let locked: Receipt | null = null;
    let found = !p;
    let silent = '';
    const until = Date.now() + 20_000 / this.#speed;
    for (let wait = 1_000; ; wait = Math.min(wait * 2, 8_000)) {
      const ask = (have: Receipt | null, tx: Hex) => have ?? this.#d.chain.receipt(tx).then((r) => (r?.final ? r : null), () => null);
      const [a, b, z]: [Receipt | null, Receipt | null, ZcashTx | null] = await Promise.all([
        ask(released, settle!.tx), owned || !reserve ? null : ask(locked, reserve.tx), found ? null : this.#d.api.zcashTx(p!.txid).catch(() => null),
      ]);
      if (life !== this.#life) return;
      [released, locked] = [a, b];
      if (a && !(a.ok && a.settled?.orderId.toLowerCase() === orderId)) return void say({ state: 'refused', why: 'the named transaction on BNB Chain did not release this order' });
      if (a && number && a.settled!.nullifier.toLowerCase() !== number) return void say({ state: 'refused', why: 'the release on BNB Chain names another Zcash payment' });
      if (b && !(b.ok && b.reserved?.orderId.toLowerCase() === orderId)) return void say({ state: 'refused', why: 'the named transaction on BNB Chain did not lock this order' });
      const chainOk = Boolean(a) && (owned || !reserve || Boolean(b));
      if (chainOk) say({ released: true });
      silent = chainOk ? '' : 'a public server of BNB Chain is not answering or is behind';
      if (z) {
        this.#saw(p!.txid, z);
        const at = placed(p!, z, signed?.quote.minConf ?? MIN_CONF);
        if (at.state === 'wrong') return void say({ state: 'refused', why: at.why });
        found = at.state === 'ok';
        if (!found) silent ||= 'the public Zcash server is behind';
      } else if (!found) silent ||= 'the public Zcash server is not answering';
      if (!silent) return void say({ state: 'ok' });
      if (Date.now() + wait / this.#speed > until) return void say({ state: 'unavailable', why: silent });
      await this.#wait(wait);
      if (life !== this.#life) return;
    }
  };

  /** The desk is silent or has forgotten the order. The chain still knows whether it was released. */
  async #askChain(): Promise<void> {
    const { signed, accepted, arrival } = this.#s;
    if (!signed || !accepted || arrival.state === 'ok' || arrival.state === 'checking') return;
    const o = await this.#d.chain.order(signed.quote.orderId, true).catch(() => null);
    if (o?.status === 'Settled') await this.checkArrival();
  }
  /** The result, from the chain, with a key made here. Also the "Try again" button. */
  checkArrival = async (): Promise<void> => {
    const { signed, view, arrival, mode, accepted } = this.#s;
    if (!signed || (!view?.settle && !accepted) || arrival.state === 'checking' || arrival.state === 'ok') return;
    const life = this.#life;
    const q = signed.quote;
    const k = this.#keys!;
    // A demo run reads its whole balance with the recipient's key. An own order reads the receipt of the release with
    // the checker key, and so does a demo run that has already paid someone.
    const receipt = mode === 'own' || Boolean(k.onward?.tx);
    let seen: Snapshot['arrival'] = { ...arrival, what: receipt ? 'receipt' : 'balance', why: null };
    this.#set({ arrival: { ...seen, state: 'checking' } });
    const refuse = (why: string) => life === this.#life && this.#set({ arrival: { ...seen, state: 'refused', why } });
    const until = Date.now() + 20_000 / this.#speed;
    for (let wait = 1_000; ; wait = Math.min(wait * 2, 8_000)) {
      try {
        const [r, o] = await Promise.all([view?.settle ? this.#d.chain.receipt(view.settle.tx) : null, this.#d.chain.order(q.orderId, true)]);
        const final = view?.settle ? r?.final : o.status === 'Settled';
        if (final) {
          if (view?.settle && !(r!.ok && r!.settled?.orderId.toLowerCase() === q.orderId.toLowerCase())) return void refuse('that transaction did not release this order');
          if (!isAddressEqual(q.token, TOKEN)) return void refuse('the order pays another token');
          // Another server than the one with the receipt may answer, and be behind it. A handle of zero reads as 0 dollars.
          if (r && o.asOf !== undefined && o.asOf < r.block) throw new Error('that server is behind');
          const [handle, gas] = receipt
            ? [o.paid, r?.dripFailed ? 0n : q.drip]
            : await Promise.all([this.#d.chain.balanceHandle(q.recipient), this.#d.chain.gas(q.recipient)]);
          if (handle === ZERO_HANDLE || o.paid === ZERO_HANDLE) throw new Error('that server is behind');
          seen = { ...seen, handle, gas };
          if (life !== this.#life) return;
          this.#set({ arrival: { ...seen, state: 'checking' } });
          const value = await (await this.#d.openReader(receipt ? k.checkerKey : k.recipientKey!)).decrypt(handle, receipt ? DESK : q.token);
          if (life !== this.#life) return;
          if (value !== q.payout && !receipt) {
            // Another tab with a copy of this run may have paid someone already. The receipt does not change.
            const paid = await (await this.#d.openReader(k.checkerKey)).decrypt(o.paid, DESK);
            if (life !== this.#life) return;
            if (paid === q.payout) {
              seen = { ...seen, what: 'receipt', handle: o.paid, gas: r?.dripFailed ? 0n : q.drip };
              return void this.#set({ arrival: { ...seen, value: paid, state: 'ok' } });
            }
          }
          if (value !== q.payout) return void refuse(receipt ? 'the released amount is not the quoted one' : 'the balance is not the quoted amount');
          this.#set({ arrival: { ...seen, value, state: 'ok' } });
          if (k.onward?.raw) void this.sendOnward();
          return;
        }
      } catch {
        // asked again below
      }
      if (life !== this.#life) return;
      if (Date.now() + wait / this.#speed > until) return this.#set({ arrival: { ...seen, state: 'unavailable' } });
      await this.#wait(wait);
      if (life !== this.#life) return;
    }
  };

  /** Pays a part of the new balance from the new address to a second new one, with the gas that arrived. */
  sendOnward = async (): Promise<void> => {
    const { signed, arrival, onward, mode } = this.#s;
    const k = this.#keys;
    if (!k?.recipientKey || mode !== 'demo' || !signed || arrival.state !== 'ok' || !['no', 'failed', 'unavailable'].includes(onward.state)) return;
    const life = this.#life;
    k.onward ??= { key: generatePrivateKey(), raw: null, tx: null };
    this.#save();
    const to = privateKeyToAccount(k.onward.key).address;
    const set = (p: Partial<Snapshot['onward']>) => life === this.#life && this.#set({ onward: { ...this.#s.onward, to, ...p } });
    const mined = onward.final; // only the numbers are missing
    try {
      set({ state: mined ? 'reading' : k.onward.raw ? 'sent' : 'encrypting', why: null });
      if (!k.onward.raw) {
        // An answer that comes after the limit is dropped here: only what is stored below is ever sent.
        const { raw, tx } = await within(ENCRYPT_MS / this.#speed, 'the amount was not encrypted within two minutes, because Zama’s testnet or your connection is slow',
          this.#d.openSender(k.recipientKey).then((x) => x.prepare(to, ONWARD)));
        if (life !== this.#life) return;
        k.onward = { ...k.onward, raw, tx };
        this.#save(); // before it is sent: after a reload the same transaction is sent again, not a second one
        if (!this.#kept && this.#isStored()) {
          k.onward = { ...k.onward, raw: null, tx: null }; // a reload would find the run and not this payment
          throw new Error('this browser could not note the payment down');
        }
      }
      if (!mined) {
        set({ state: 'sent', tx: k.onward.tx });
        await (await this.#d.openSender(k.recipientKey)).broadcast(k.onward.raw!);
      }
    } catch (e) {
      // Nothing was sent: say why. Something is noted down: it may have left, so go on and look for it.
      if (!k.onward.raw) return void set(errorText(e) === ALREADY_SPENT ? { state: 'elsewhere' } : { state: 'failed', why: errorText(e) });
    }
    let until = Date.now() + 90_000 / this.#speed;
    const later = async () => {
      if (Date.now() > until) {
        set({ state: 'unavailable' });
        return false;
      }
      await this.#wait(2_000);
      return life === this.#life;
    };
    for (;;) {
      const r = await this.#d.chain.receipt(k.onward.tx!).catch(() => undefined);
      if (r?.final && !r.ok) return void set({ state: 'reverted', final: true });
      if (r?.final) {
        set({ state: 'reading', final: true, block: r.block, handle: r.transfers[0]?.amount ?? null });
        break;
      }
      if (r === null && !mined && Date.now() > until) {
        // Two tabs signed at the same moment: only one of the two can ever be mined. First the count, then the receipt again.
        const spent = await this.#d.openSender(k.recipientKey).then((x) => x.spent()).catch(() => false);
        const mine = spent && (await this.#d.chain.receipt(k.onward.tx!).catch(() => 'silent'));
        if (spent && mine === null) return void set({ state: 'elsewhere', tx: null });
      }
      if (!(await later())) return;
    }
    until = Date.now() + 90_000 / this.#speed;
    for (;;) {
      try {
        const read = async (key: Hex, who: Address) => {
          const handle = await this.#d.chain.balanceHandle(who);
          if (handle === ZERO_HANDLE) throw new Error('that server is behind');
          return (await this.#d.openReader(key)).decrypt(handle, TOKEN);
        };
        const [left, received] = await Promise.all([read(k.recipientKey, signed.quote.recipient), read(k.onward.key, to)]);
        const had = signed.quote.payout;
        if (received === ONWARD && left === had) throw new Error('a server is behind'); // the balance from before the payment
        const state = received === 0n && left === had ? 'zero' : left === had - ONWARD && received === ONWARD ? 'ok' : 'wrong';
        return void set({ left, received, state });
      } catch {
        if (!(await later())) return;
      }
    }
  };

  /** What a private receipt link of this run holds. Null until this browser has read what the order paid. */
  shared = (): Shared | null => {
    const { owned, signed, view, arrival } = this.#s;
    if (!owned || !this.#keys || !signed || !view?.settle?.final || arrival.state !== 'ok') return null;
    return { orderId: signed.quote.orderId, settleTx: view.settle.tx, key: this.#keys.checkerKey };
  };

  async leaveQueue(): Promise<void> {
    if (this.#runId && this.#keys) await this.#d.api.leave(this.#runId, this.#keys.runSecret);
    this.reset();
  }
}
