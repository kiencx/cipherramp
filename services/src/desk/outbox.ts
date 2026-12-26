// Sends desk transactions so that a crash at any point loses nothing and sends nothing twice: DESIGN section 9.4.
// The signed transaction is stored before it is broadcast; after a crash the same bytes are sent again.
// One transaction per role is open at a time, so nonces never depend on an unfinished one. `inTurn` queues callers.
//
// A transaction that is taken by the network but not mined is replaced by the same call with the same nonce at a
// higher gas price. All versions share one nonce, so at most one is ever mined; each is remembered, because it may
// be an older one. The number of replacements and their price are limited. After that a person is told.
import { type Hex, type LocalAccount, parseTransaction } from 'viem';
import { type Call, type DeskChain, MAX_GAS_PRICE, reprice } from '../bsc/chain.ts';
import { errorText } from '../core/util.ts';
import type { Action, DeskDb, OutboxRow, Role } from './db.ts';

export type Outcome =
  | { kind: 'idle' }
  | { kind: 'waiting' }
  /** The effect is on chain and final. `byUs` is false when another transaction caused it. `row` has the hash that was mined. */
  | { kind: 'done'; row: OutboxRow; byUs: boolean }
  /** The effect is not on chain and none of these bytes can bring it there any more. */
  | { kind: 'failed'; row: OutboxRow; why: string }
  /** Nothing was decided for a long time. The bytes may still be mined, so the effect may still come. */
  | { kind: 'parked'; row: OutboxRow; why: string };

const EFFECT = { reserve: ['Reserved', 'Settled', 'Expired'], settle: ['Settled'], expire: ['Expired'] } as const;
/** How long a transaction found open at start is followed before it may be parked, however old it is. */
const PARK_AFTER_START_MS = 60_000;
export const MAX_REPLACEMENTS = 5;
/** Answers after which a higher price can help: the node has these bytes, or finds them too cheap. */
const TAKEN = /already known|already imported|known transaction|underpriced|gas price|fee too low/i;

const priceOf = (raw: Hex): bigint => parseTransaction(raw).gasPrice ?? 0n;
/** The next price for the same nonce. Nodes ask for 10% more. */
const step = (price: bigint): bigint => price + price / 4n + 1n;

export interface OutboxOptions {
  db: DeskDb;
  chain: DeskChain;
  role: Role;
  account: LocalAccount;
  onStep?: (label: string) => void;
  /** Called once per transaction and process, when it is first seen in a block; final or not. */
  onMined?: (row: OutboxRow) => void;
  rebroadcastMs?: number;
  /** How long one gas price is given before a higher one is tried. */
  replaceAfterMs?: number;
  /** How long the nonce must look used, without a receipt of ours, before a final block is asked whether that is so. */
  lostAfterMs?: number;
  /** After this long without any decision the transaction is given up, so that others can be sent. Never when not set. */
  parkAfterMs?: number;
}

export class Outbox {
  readonly #o: OutboxOptions;
  readonly #db: DeskDb;
  readonly #chain: DeskChain;
  readonly role: Role;
  #lastBroadcast = 0; // 0: not in this process, so an open row found at start is sent again at once
  /** Whether the network took the bytes of the last broadcast in this process. */
  #taken = false;
  #lostSince = 0; // 0: the nonce does not look used
  /** The open row, and when this process first looked at it. */
  #open = { id: -1, sinceMs: 0 };
  #seen = -1;
  /** Jobs that wait for their turn, in the order in which they came. */
  #waiting: { by: number; run: () => Promise<void> }[] = [];
  #serving = false;
  lastError: string | null = null;

  constructor(o: OutboxOptions) {
    this.#o = o;
    this.#db = o.db;
    this.#chain = o.chain;
    this.role = o.role;
  }

  /**
   * Runs one job at a time. Of those that wait, the one with the earliest `by` is next, and of equal ones the first that
   * came. A job that ends badly holds up nobody, and one that is not here yet is not waited for.
   */
  inTurn<T>(job: () => Promise<T>, by = Infinity): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      // `async`: a job that throws before its first promise ends badly too, and not the queue with it.
      this.#waiting.push({ by, run: () => (async () => job())().then(resolve, reject) });
      void this.#serve();
    });
  }
  async #serve(): Promise<void> {
    if (this.#serving) return;
    this.#serving = true;
    while (this.#waiting.length) {
      const next = this.#waiting.reduce((a, b) => (b.by < a.by ? b : a));
      this.#waiting.splice(this.#waiting.indexOf(next), 1);
      await next.run();
    }
    this.#serving = false;
  }

  /**
   * Signs, stores the row together with `alongside` in one database transaction, then broadcasts. The role must
   * have no open transaction; callers that run side by side use `inTurn`.
   */
  async send(orderId: Hex, call: Call, alongside: (hash: Hex) => void): Promise<Hex> {
    if (this.#db.openOutbox(this.role)) throw new Error(`${this.role} still has an open transaction`);
    // An RPC node may lag behind; our own finished transactions give a lower bound.
    const { address } = this.#o.account;
    const [mined, ours] = [await this.#chain.minedNonce(address), this.#db.nonceAfterOurs(this.role)];
    // More than our own records show only counts once it is final: a nonce that is too high leaves a gap, and then this
    // transaction is never mined and nothing else of this role can be sent.
    if (mined > ours && (await this.#chain.finalView(orderId, address)).nonce < mined) throw new Error(`the nonce of the ${this.role} is not final yet`);
    const nonce = Math.max(mined, ours);
    let { raw, hash } = await this.#chain.sign(this.#o.account, call, nonce);
    // Bytes that were given up may still wait in the network with this nonce; ours must pay enough to take their place.
    const waiting = this.#db.abandonedWith(this.role, nonce).map(priceOf);
    const price = waiting.reduce((most, p) => (p > most ? p : most), 0n);
    if (price > 0n) {
      const enough = step(price) < MAX_GAS_PRICE ? step(price) : MAX_GAS_PRICE;
      if (enough > priceOf(raw)) ({ raw, hash } = await reprice(this.#o.account, raw, enough));
    }
    this.#db.write(`outbox-${call.fn}`, () => {
      this.#db.addOutbox({ role: this.role, orderId, action: call.fn as Action, nonce, raw, hash });
      alongside(hash);
    });
    await this.#broadcast(raw);
    return hash;
  }

  async #broadcast(raw: Hex): Promise<void> {
    this.#lastBroadcast = Date.now();
    try {
      await this.#chain.broadcast(raw);
      this.lastError = null;
      this.#taken = true;
    } catch (e) {
      // "already known" and "nonce too low" are normal here, and any other error is settled by reading the chain.
      this.lastError = errorText(e);
      this.#taken = TAKEN.test(this.lastError);
    }
    this.#o.onStep?.('broadcast');
  }

  /**
   * Moves the open transaction forward by one look at the chain. `mayResend` is asked before any bytes go out
   * again, the same or dearer ones; `false` holds them back. The caller records every other outcome than idle and
   * waiting with `close`.
   */
  async advance(mayResend: (row: OutboxRow) => Promise<boolean> = async () => true): Promise<Outcome> {
    const row = this.#db.openOutbox(this.role);
    if (!row) return { kind: 'idle' };
    const now = Date.now();
    if (this.#open.id !== row.id) {
      this.#open = { id: row.id, sinceMs: now };
      this.#lostSince = 0;
    }
    const older = this.#db.replaced(row.id);
    for (const { raw, hash } of [row, ...older]) {
      const receipt = await this.#chain.receipt(hash);
      if (!receipt) continue;
      const mined = { ...row, raw, hash };
      if (this.#seen !== row.id) {
        this.#seen = row.id;
        this.#o.onMined?.(mined);
      }
      if (!receipt.final) return { kind: 'waiting' };
      return receipt.ok ? { kind: 'done', row: mined, byUs: true } : { kind: 'failed', row: mined, why: 'reverted' };
    }
    const { address } = this.#o.account;
    const happened = (status: string) => (EFFECT[row.action] as readonly string[]).includes(status);
    if (happened((await this.#chain.order(row.orderId, true)).status)) return { kind: 'done', row, byUs: false };
    if ((await this.#chain.minedNonce(address)) > row.nonce) {
      // Used by another transaction, or by ours while the node that was asked for the receipt lags behind. Only one
      // final block that has the nonce used and the order without the effect decides that ours can never be mined.
      this.#lostSince ||= now;
      if (now - this.#lostSince < (this.#o.lostAfterMs ?? 30_000)) return { kind: 'waiting' };
      const at = await this.#chain.finalView(row.orderId, address);
      return at.nonce > row.nonce && !happened(at.order.status) ? { kind: 'failed', row, why: 'nonce used by another transaction' } : { kind: 'waiting' };
    }
    this.#lostSince = 0;
    if (now - row.createdMs >= (this.#o.parkAfterMs ?? Infinity) && now - this.#open.sinceMs >= PARK_AFTER_START_MS) {
      return { kind: 'parked', row, why: 'neither mined nor refused for a long time' };
    }
    const again = now - this.#lastBroadcast >= (this.#o.rebroadcastMs ?? 15_000);
    const late = now - (older[0]?.atMs ?? row.createdMs) >= (this.#o.replaceAfterMs ?? 45_000);
    if (late && this.#lastBroadcast > 0) {
      const price = this.#taken && older.length < MAX_REPLACEMENTS ? await this.#higherPrice(row.raw) : null;
      if (price !== null) {
        if (await mayResend(row)) await this.#replace(row, price);
        return { kind: 'waiting' };
      }
      const why = this.#taken ? 'is stuck: it is not mined at the highest gas price we pay' : 'is not accepted by the network';
      this.#db.alarmOnce(row.orderId, `the ${row.action} transaction of the ${this.role} ${why}. Nothing else of this role can be sent; a person must look`);
    }
    if (again && (await mayResend(row))) await this.#broadcast(row.raw);
    return { kind: 'waiting' };
  }

  /** Null when no price is left that is both high enough for a replacement (nodes ask for 10% more) and within our limit. */
  async #higherPrice(raw: Hex): Promise<bigint | null> {
    const old = priceOf(raw);
    const asked = await this.#chain.gasPrice();
    const want = asked > step(old) ? asked : step(old);
    const price = want < MAX_GAS_PRICE ? want : MAX_GAS_PRICE;
    return price * 100n >= old * 110n ? price : null;
  }
  /** Stored before it is sent, like the first version. */
  async #replace(row: OutboxRow, price: bigint): Promise<void> {
    const { raw, hash } = await reprice(this.#o.account, row.raw, price);
    this.#db.write(`replace-${row.action}`, () => this.#db.replaceOutbox(row, raw, hash));
    await this.#broadcast(raw);
  }

  /** Marks the row finished together with the caller's own changes. */
  close(o: Extract<Outcome, { row: OutboxRow }>, alongside: () => void): void {
    this.#db.write(`${o.kind}-${o.row.action}`, () => {
      if (o.kind === 'done') this.#db.closeOutbox(o.row, 'done', o.byUs ? null : 'effect was already on chain');
      else this.#db.closeOutbox(o.row, o.kind === 'failed' ? 'failed' : 'abandoned', o.why);
      alongside();
    });
  }
}
