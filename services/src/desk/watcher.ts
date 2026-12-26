// The watcher: sees payments, settles, expires. docs/DESIGN.md section 9.
//
// Nothing is remembered outside the database except the last heights, so a restart continues where it stopped.
// `tick()` does one pass over everything; call it again after every wallet event and every couple of seconds.
import { type Address, type Hex, isAddressEqual, type LocalAccount } from 'viem';
import type { Fhe } from '../bsc/fhe.ts';
import type { Call, DeskChain, OnchainStatus } from '../bsc/chain.ts';
import { MIN_LOCK_SECONDS, ZERO_HANDLE } from '../core/constants.ts';
import { isShieldedPool, nullifierOf, type Opening, paymentKey } from '../core/nullifier.ts';
import { orderIdInMemo, quoteDigest } from '../core/quote.ts';
import { errorText, within } from '../core/util.ts';
import type { Scan, WalletTx, WatchWallet, ZcashServer } from '../zcash/types.ts';
import type { DeskDb, Failing, Hold, OrderRow, OrderState, OutboxRow, PaymentRow, WatcherReport } from './db.ts';
import { isPayment, judge } from './matching.ts';
import { Outbox } from './outbox.ts';

const FINAL_CONFIRMATIONS = 100;
const REPORT_EVERY_MS = 10_000;
/** How nodes say that the sender cannot pay for its transaction. */
export const NO_GAS = /insufficient funds|exceeds the balance|insufficient balance/i;
/** The contract's limit is per clock hour. An answer read this soon after the turn is taken to be about the hour before. */
const HOUR_BEGINS_S = 60;
/** Receipts read at the same time. */
const READERS = 4;
/** A settlement that is on chain although we do not know for which note. */
const UNKNOWN_NOTE = { note: null, height: null, blockHash: null, nullifier: null, payKey: null, txHash: null, onChain: true } as const;

/** Orders whose notes can be judged differently from one pass to the next. The others are judged when something about them changes. */
const OPEN: readonly OrderState[] = ['RESERVE_SENT', 'RESERVED', 'PAYMENT_SEEN', 'CONFIRMED', 'NO_INVENTORY', 'SETTLE_SENT', 'EXPIRE_SENT'];

export interface WatcherDeps {
  db: DeskDb;
  wallet: WatchWallet;
  server: ZcashServer;
  chain: DeskChain;
  settler: LocalAccount;
  fhe: Fhe;
  deskKey: Uint8Array;
  /** The same contract for the questions beside the passes, where a caller counts those of `chain` as progress of a pass. */
  beside?: DeskChain;
  log?: (event: string, data?: Record<string, unknown>) => void;
  /** Test hook: called after each database write and each broadcast. */
  onStep?: (label: string) => void;
  rebroadcastMs?: number;
  replaceAfterMs?: number;
  lostAfterMs?: number;
  /** How often failed reservations are looked up on chain. */
  sweepMs?: number;
  /** How long one attempt to read a receipt may take, and the first wait before the next; the waits double up to a minute. */
  decryptTimeoutMs?: number;
  receiptRetryMs?: number;
}

/** T-W17: refuses to run with a wallet that could spend, or with roles that share a key. */
export async function assertSafeSetup(wallet: WatchWallet, chain: DeskChain, settler: Address): Promise<void> {
  if (wallet.info.has_spend_key !== false) throw new Error('refusing to start: the watcher wallet holds a spending key');
  const i = await chain.info();
  const roles = [i.owner, i.reserver, i.settler, i.quoteSigner].map((a) => a.toLowerCase());
  if (new Set(roles).size !== roles.length) throw new Error('refusing to start: two desk roles share one address');
  if (!isAddressEqual(i.settler, settler)) throw new Error('refusing to start: this key is not the desk settler');
}

export class Watcher {
  readonly #d: WatcherDeps;
  readonly #outbox: Outbox;
  readonly #log: (event: string, data?: Record<string, unknown>) => void;
  /** The wallet's scan at the start of the pass. A pass must not mix payments of one height with a later one. */
  #scan: Scan = { height: 0, complete: false };
  /** The scan of the last pass that judged the payments it had read: as far as anyone may conclude that one is missing. */
  #judged: Scan = { height: 0, complete: false };
  /** Orders that were open in the last pass, and those with a note that changed since. Null: this process has judged none yet. */
  #again: Set<Hex> | null = null;
  /** Transactions with a changed note that names no order. */
  #strays = new Set<string>();
  #reconciledAt = -1;
  #busy = false;
  #queue: (() => void)[] = [];
  #saidWhy = new Map<string, string>();
  /** The clock hour (chain time) in which the contract said RateLimited. */
  #limitedHour = -1;
  /** Receipts that are being read or could not be read yet. Reading goes on beside the passes, which never wait for it. */
  readonly #receipts = new Map<Hex, { reading: Promise<void> | null; notBefore: number; waitMs: number }>();
  #stopped = false;
  #sweptAt = 0;
  readonly #holds = new Map<Hex, Hold>();
  #reported = { text: '', at: 0 };
  #passedAt = Date.now();
  #failing: Failing | null = null;
  /** Who is asked just now: the one to name should the pass fail. */
  #at: Failing = 'other';

  private constructor(d: WatcherDeps) {
    this.#d = d;
    this.#log = d.log ?? (() => {});
    this.#outbox = new Outbox({
      db: d.db, chain: d.chain, role: 'settler', account: d.settler,
      onMined: (row) => this.#log(`${row.action}-mined`, { orderId: row.orderId, tx: row.hash }),
      ...(d.onStep && { onStep: d.onStep }), ...(d.rebroadcastMs !== undefined && { rebroadcastMs: d.rebroadcastMs }),
      ...(d.replaceAfterMs !== undefined && { replaceAfterMs: d.replaceAfterMs }), ...(d.lostAfterMs !== undefined && { lostAfterMs: d.lostAfterMs }),
    });
  }
  static async start(d: WatcherDeps): Promise<Watcher> {
    await assertSafeSetup(d.wallet, d.chain, d.settler.address);
    d.db.bindDesk(d.chain.desk);
    return new Watcher(d);
  }

  // -- Payments in (9.4, 9.5) -----------------------------------------------------------------------------------

  /** Call before closing the database: a receipt that arrives later is dropped, and read again by the next process. */
  stop(): void {
    this.#stopped = true;
  }
  /** Resolves when no receipt is being read. */
  async idle(): Promise<void> {
    await Promise.all([...this.#receipts.values()].map((r) => r.reading));
  }

  /** One transaction reported by the wallet. Reports that arrive during a pass wait for the next one. */
  onTx(tx: WalletTx): void {
    this.#queue.push(() => this.#recordTx(tx));
    if (!this.#busy) this.#drain();
  }
  /** The wallet dropped a transaction it had reported. */
  onGone(txid: string): void {
    this.#queue.push(() => this.#recordGone(txid));
    if (!this.#busy) this.#drain();
  }
  #drain(): void {
    for (const f of this.#queue.splice(0)) f();
  }

  /** Recording the same report again changes nothing. */
  #recordTx(tx: WalletTx): void {
    const { db } = this.#d;
    for (const n of tx.received) {
      if (!isPayment(n) || !isShieldedPool(n.pool)) continue;
      const id = { txid: tx.txid.toLowerCase(), pool: n.pool, index: n.index };
      const old = db.payment(id);
      const mined = tx.status === 'confirmed';
      const next: PaymentRow = old
        ? { ...old }
        : { ...id, zat: 0n, memo: null, status: '', height: null, blockHash: null, orphaned: false, usedOnChain: false, class: null, surplus: null };
      next.zat = BigInt(n.zat);
      next.memo = n.memo;
      next.status = tx.status;
      if (mined) {
        const moved = old?.height !== tx.height || (tx.block_hash !== null && old?.blockHash !== null && tx.block_hash !== old?.blockHash);
        next.height = tx.height;
        next.blockHash = moved ? tx.block_hash : (old?.blockHash ?? tx.block_hash);
        next.orphaned = false;
      } else if ((old && old.height !== null) || tx.status === 'failed') {
        // It was mined and is not any more, or it never will be.
        next.height = null;
        next.blockHash = null;
        next.orphaned = true;
      }
      this.#save(old, next, 'payment');
    }
  }

  #recordGone(txid: string): void {
    for (const p of this.#d.db.paymentsOf(txid.toLowerCase())) this.#save(p, { ...p, status: 'gone', height: null, blockHash: null, orphaned: true }, 'orphan');
  }

  #save(old: PaymentRow | null, next: PaymentRow, label: string): void {
    const same = old && (Object.keys(next) as (keyof PaymentRow)[]).every((k) => old[k] === next[k]);
    if (same) return;
    this.#d.db.write(label, () => this.#d.db.savePayment(next));
    if (label !== 'class') {
      for (const p of old ? [old, next] : [next]) {
        const id = orderIdInMemo(p.memo);
        if (id) this.#again?.add(id);
        else this.#strays.add(p.txid);
      }
    }
    if (!old || old.status !== next.status || old.height !== next.height) {
      this.#log('payment', { txid: next.txid, status: next.status, height: next.height, orphaned: next.orphaned });
    }
  }

  async #reconcile(): Promise<void> {
    const { height, complete } = this.#scan;
    if (!complete || height === this.#reconciledAt) return;
    const list = await this.#d.wallet.list();
    for (const tx of list) this.#recordTx(tx);
    const listed = new Set(list.map((t) => t.txid.toLowerCase()));
    for (const txid of this.#d.db.liveTxids()) if (!listed.has(txid)) this.#recordGone(txid);
    this.#reconciledAt = height;
  }

  // -- One pass -------------------------------------------------------------------------------------------------

  async tick(): Promise<void> {
    if (this.#busy) throw new Error('a pass is already running');
    this.#busy = true;
    this.#at = 'other';
    try {
      this.#drain();
      this.#scan = { ...this.#d.wallet.scan };
      this.#at = 'bnb';
      await this.#advanceOutbox();
      this.#at = 'wallet';
      await this.#reconcile();
      this.#at = 'other';
      await this.#recordBlockHashes();
      this.#judgeAll();
      this.#judged = this.#scan;
      this.#at = 'bnb'; // but for one question in #settle
      await this.#settleReady();
      await this.#expireOverdue();
      await this.#sweepFailed();
      this.#readReceipts();
      await this.#checkFinal();
      this.#failing = null;
      this.#passedAt = Date.now();
    } catch (e) {
      this.#failing = this.#at;
      throw e;
    } finally {
      this.#busy = false;
    }
  }

  async #recordBlockHashes(): Promise<void> {
    for (const p of this.#d.db.paymentsWithoutHash()) {
      const blockHash = await this.#d.server.blockHash(p.height!).catch(() => null);
      if (blockHash) this.#save(p, { ...p, blockHash }, 'block-hash');
    }
  }

  #judge(order: OrderRow, notes = this.#d.db.paymentsFor(order.orderId)) {
    const s = this.#d.db.settlement(order.orderId);
    return judge(order, notes, s !== null, s?.note ?? null, this.#scan);
  }
  /** R-W5. Counts only when the wallet's last word is a completed scan. */
  #confirmed(order: OrderRow, note: PaymentRow): boolean {
    const { height, complete } = this.#scan;
    return complete && height >= note.height! + order.quote.minConf - 1;
  }

  /**
   * The orders to judge in this pass. Every one in the first pass of a process, so nothing is missed that changed while
   * none ran. After that the open ones, those that were open a pass ago, those with a note that changed, and failed
   * reservations as long as one can still turn up on chain.
   */
  #toJudge(): OrderRow[] {
    const { db } = this.#d;
    if (!this.#again) return db.orders();
    const open = db.ordersIn(...OPEN);
    const have = new Set(open.map((o) => o.orderId));
    return [...open, ...[...new Set([...this.#again, ...db.unsweptFailures()])].filter((id) => !have.has(id)).flatMap((id) => db.order(id) ?? [])];
  }
  #judgeAll(): void {
    const { db } = this.#d;
    const orders = this.#toJudge();
    const again = this.#again;
    const changed = again ? [...[...this.#strays].flatMap((t) => db.paymentsOf(t)), ...[...again].filter((id) => !db.order(id)).flatMap((id) => db.paymentsFor(id))] : db.payments();
    const strays = changed.filter((p) => {
      const id = orderIdInMemo(p.memo);
      return !id || !db.order(id);
    });
    for (const p of strays) this.#save(p, { ...p, class: p.orphaned ? 'ORPHANED' : 'UNMATCHED' }, 'class');
    for (const order of orders) {
      const v = this.#judge(order);
      for (const [p, c] of v.classes) {
        const surplus = c === 'OVERPAID' ? p.zat - order.quote.zatoshi : null;
        this.#save(p, { ...p, class: c, surplus }, 'class');
      }
      if (order.state !== 'RESERVED' && order.state !== 'PAYMENT_SEEN' && order.state !== 'CONFIRMED') continue;
      const next = v.winner ? (this.#confirmed(order, v.winner) ? 'CONFIRMED' : 'PAYMENT_SEEN') : v.waiting ? 'PAYMENT_SEEN' : 'RESERVED';
      // Between two scans the confirmation test is false for a moment; that is not news.
      if (next === order.state || (order.state === 'CONFIRMED' && next === 'PAYMENT_SEEN' && !this.#d.wallet.scan.complete)) continue;
      db.write(`state-${next}`, () => db.setState(order.orderId, next));
      this.#log('order', { orderId: order.orderId, state: next });
    }
    this.#again = new Set(orders.filter((o) => OPEN.includes(o.state)).map((o) => o.orderId));
    this.#strays.clear();
  }

  // -- Settling -------------------------------------------------------------------------------------------------

  /** R-W6: the server itself shows the transaction in the same block. Throws when the server cannot be asked. */
  async #serverAgrees(note: { txid: string }, height: number, hash: string | null, minConf: number): Promise<string | null> {
    const { server } = this.#d;
    const [at, block, tip] = await Promise.all([server.txHeight(note.txid), server.blockHash(height), server.latest()]);
    if (at !== height) return `the server has the transaction at ${at ?? 'no'} height, the wallet at ${height}`;
    if (hash === null || block !== hash) return 'the block at that height has changed';
    if (tip.height - height + 1 < minConf) return 'the server counts fewer confirmations';
    return null;
  }

  /**
   * The wallet itself has this payment in this block, for this order. cr-api writes into the same database, so a row there
   * is not enough for a signature.
   */
  async #walletHas(order: OrderRow, note: PaymentRow): Promise<boolean> {
    const tx = (await this.#d.wallet.list()).find((t) => t.txid.toLowerCase() === note.txid);
    return tx?.status === 'confirmed' && tx.height === note.height
      && tx.received.some((n) => isPayment(n) && n.pool === note.pool && n.index === note.index && BigInt(n.zat) === note.zat && orderIdInMemo(n.memo) === order.orderId);
  }

  #skip(order: OrderRow, why: string): void {
    if (this.#saidWhy.get(order.orderId) === why) return;
    this.#saidWhy.set(order.orderId, why);
    this.#log('not-settling', { orderId: order.orderId, why });
  }

  async #settleReady(): Promise<void> {
    const ready = this.#d.db.ordersIn('CONFIRMED');
    if (!ready.length || (await this.#hourIsFull())) return;
    for (const order of ready) {
      if (this.#d.db.openOutbox('settler')) return; // one open transaction at a time
      const { winner } = this.#judge(order);
      if (winner && this.#confirmed(order, winner)) await this.#settle(order, winner);
      if (await this.#hourIsFull()) return;
    }
  }

  /** The contract counts settlements per clock hour. Once it says the hour is full, wait for the next one. */
  async #hourIsFull(): Promise<boolean> {
    return this.#limitedHour >= 0 && this.#limitedHour === Math.floor((await this.#d.chain.latestTimestamp()) / 3600);
  }

  /**
   * A paid order that cannot be settled now. It stays CONFIRMED, so it is tried again and never expired; a person
   * is told, except about the hourly limit, which passes by itself.
   */
  async #cannotSettle(order: OrderRow, revert: string): Promise<void> {
    const { db, chain } = this.#d;
    if (revert === 'RateLimited') {
      const time = await chain.latestTimestamp();
      if (time % 3600 < HOUR_BEGINS_S) return; // asked again on the next pass
      this.#limitedHour = Math.floor(time / 3600);
      this.#holds.delete(order.orderId);
      return this.#log('rate-limited', { orderId: order.orderId, retryAt: (this.#limitedHour + 1) * 3600 });
    }
    const [recipient, desk] = await Promise.all([chain.isBlocked(order.quote.recipient), chain.isBlocked(chain.desk)]);
    const why = recipient ? 'the token blocks the recipient' : desk ? 'the token blocks the desk' : `the contract answers ${revert}`;
    if (db.alarmOnce(order.orderId, `paid, but cannot be settled: ${why}. Not expired; the owner must act`)) {
      this.#log('ALARM', { orderId: order.orderId, why });
    }
    this.#holds.set(order.orderId, recipient ? 'recipient_blocked' : desk ? 'desk_blocked' : 'refused');
    this.#skip(order, why);
  }

  /**
   * Sends for an order. A settler without gas must not keep the pass from reading receipts and from everything else
   * that costs nothing: it is told to a person, and tried again on the next pass. False when nothing was sent.
   */
  async #send(orderId: Hex, call: Call, alongside: (hash: Hex) => void): Promise<Hex | null> {
    const { db } = this.#d;
    try {
      const hash = await this.#outbox.send(orderId, call, alongside);
      this.#holds.delete(orderId);
      return hash;
    } catch (e) {
      const text = `${(e as Error).message} ${(e as { details?: string }).details ?? ''}`;
      if (db.openOutbox('settler') || !NO_GAS.test(text)) throw e;
      this.#holds.set(orderId, 'no_gas');
      if (db.alarmOnce(orderId, `cannot ${call.fn}: the settler has no gas; send tBNB to its address`)) this.#log('ALARM', { orderId, why: 'the settler has no gas' });
      return null;
    }
  }

  /** What the database does not show by itself, for cr-api. Written when it changes, and every ten seconds as a sign of life. */
  publish(): void {
    const { db } = this.#d;
    // Not further than what was judged: cr-api calls a payment missing once the scan is past its last block.
    const { height } = this.#judged;
    const complete = this.#judged.complete && this.#d.wallet.scan.complete;
    const holds = Object.fromEntries([...this.#holds].filter(([id]) => db.order(id)?.state === 'CONFIRMED'));
    const r = { scan: { height, complete }, passedAtMs: this.#passedAt, failing: this.#failing, limitedUntil: this.#limitedHour < 0 ? null : (this.#limitedHour + 1) * 3600, holds };
    const text = JSON.stringify([r.limitedUntil, r.holds, height, r.failing]);
    if (text === this.#reported.text && Date.now() - this.#reported.at < REPORT_EVERY_MS) return;
    this.#reported = { text, at: Date.now() };
    db.saveWatcherReport({ atMs: Date.now(), ...r } satisfies WatcherReport);
  }

  async #settle(order: OrderRow, note: PaymentRow): Promise<void> {
    const { db, chain, deskKey, settler } = this.#d;
    if (order.lockedValue !== order.quote.payout) return this.#skip(order, 'the lock was never seen to equal the quote'); // R-W9
    this.#at = 'zcash';
    const disagreement = await this.#serverAgrees(note, note.height!, note.blockHash, order.quote.minConf);
    this.#at = 'bnb';
    if (disagreement) return this.#skip(order, disagreement);

    const opening: Opening = { txid: note.txid, pool: note.pool, index: note.index, payKey: paymentKey(deskKey, note) };
    const nullifier = nullifierOf(chain.desk, opening);
    const base = { orderId: order.orderId, note: { txid: note.txid, pool: note.pool, index: note.index }, height: note.height, blockHash: note.blockHash, nullifier, payKey: opening.payKey };

    // R-W8, from the chain and not from our own records. One after the other: a transaction of ours that was given up
    // can still be mined in between, and `used` with an order read as open afterwards must mean another order.
    const used = await chain.paymentUsed(nullifier);
    const onchain = await chain.order(order.orderId);
    if (!(await this.#stays(order, onchain.status, used ? nullifier : null))) return this.#skip(order, 'the newest block says something that is not final yet');
    if (onchain.status === 'Settled') {
      const byThis = used || (await chain.paymentUsed(nullifier, true));
      const txHash = byThis ? await this.#minedSettle(order.orderId) : null;
      db.write('already-settled', () => {
        // Settled for this note, or for one we cannot name.
        db.link(byThis ? { ...base, txHash, onChain: true } : { ...UNKNOWN_NOTE, orderId: order.orderId });
        db.setState(order.orderId, 'SETTLE_SENT');
      });
      return this.#log('already-settled', { orderId: order.orderId });
    }
    if (onchain.status === 'Expired') {
      db.write('already-expired', () => db.setState(order.orderId, 'EXPIRED'));
      return this.#log('already-expired', { orderId: order.orderId });
    }
    if (onchain.status !== 'Reserved') return this.#skip(order, 'the order is not on chain');
    if (onchain.quoteHash.toLowerCase() !== quoteDigest(chain.desk, order.quote).toLowerCase()) return this.#skip(order, 'the order on chain carries another quote');
    if (used) {
      this.#save(note, { ...note, usedOnChain: true }, 'used-on-chain');
      return this.#log('payment-already-used', { orderId: order.orderId, txid: note.txid });
    }
    const call = { fn: 'settle', args: [order.orderId, nullifier] } as const;
    const revert = await chain.dryRun(settler.address, { ...call, args: [...call.args] });
    if (revert) return this.#cannotSettle(order, revert);
    this.#at = 'wallet';
    const has = await this.#walletHas(order, note);
    this.#at = 'bnb';
    if (!has) return this.#skip(order, 'the wallet does not have this payment');

    const hash = await this.#send(order.orderId, { ...call, args: [...call.args] }, (txHash) => {
      db.link({ ...base, txHash, onChain: false });
      db.setState(order.orderId, 'SETTLE_SENT');
    });
    if (hash) this.#log('settle-sent', { orderId: order.orderId, tx: hash });
  }

  /**
   * Whether a final block says so too. A block of BNB Chain can be replaced, and what is written down about an order that is
   * over is never looked at again. Nothing to ask while the order is Reserved and its payment (`nullifier`) not used.
   */
  async #stays(order: OrderRow, status: OnchainStatus, nullifier: Hex | null = null): Promise<boolean> {
    const { chain } = this.#d;
    if (nullifier && !(await chain.paymentUsed(nullifier, true))) return false;
    return (status === 'Reserved' && !nullifier) || (await chain.order(order.orderId, true)).status === status;
  }

  /** The settlement of ours that was mined, also one that was given up or replaced. */
  async #minedSettle(orderId: Hex): Promise<Hex | null> {
    const { db, chain } = this.#d;
    for (const row of db.outbox('settler').filter((r) => r.orderId === orderId && r.action === 'settle')) {
      for (const { hash } of [row, ...db.replaced(row.id)]) if ((await chain.receipt(hash))?.ok) return hash;
    }
    return null;
  }

  async #advanceOutbox(): Promise<void> {
    const { db } = this.#d;
    const o = await this.#outbox.advance((row) => this.#mayResend(row));
    if (o.kind === 'idle' || o.kind === 'waiting') return;
    const id = o.row.orderId;
    if (o.row.action === 'settle') {
      const nullifier = db.settlement(id)?.nullifier;
      // Settled by an earlier transaction of ours that was given up: did it name the same note?
      const other = o.kind === 'done' && !o.byUs && !!nullifier && !(await this.#d.chain.paymentUsed(nullifier, true));
      if (o.kind === 'done') {
        const tx = o.byUs ? o.row.hash : other ? null : await this.#minedSettle(id);
        this.#outbox.close(o, () => {
          if (!other) {
            if (tx) db.setSettleTx(id, tx);
            return db.settledOnChain(id);
          }
          db.unlink(id);
          db.link({ ...UNKNOWN_NOTE, orderId: id });
          db.alarm(id, 'settled on chain for a note this database cannot name');
        });
      } else {
        this.#outbox.close(o, () => this.#reopen(id));
        if (o.why === 'reverted') db.alarmOnce(id, 'a settlement transaction reverted; it is evaluated again');
      }
    } else if (o.kind === 'done') this.#outbox.close(o, () => db.setState(id, 'EXPIRED'));
    else this.#outbox.close(o, () => this.#reopen(id));
    this.#log(`${o.row.action}-${o.kind}`, { orderId: id, tx: o.row.hash, ...(o.kind === 'failed' && { why: o.why }) });
  }

  /** Back to the state from which the rules decide again. Call inside write(). */
  #reopen(id: Hex): void {
    const { db } = this.#d;
    db.unlink(id);
    const { lockedValue } = db.order(id)!;
    db.setState(id, lockedValue === null ? 'RESERVE_SENT' : lockedValue === 0n ? 'NO_INVENTORY' : 'RESERVED');
  }

  /**
   * A settlement that is signed but not on chain must not go out if its payment was undone in the meantime. It is
   * then dropped, and its nonce goes to the next transaction. Had the bytes already reached the network, the chain
   * shows the order as settled and #settle finds that out.
   */
  async #mayResend(row: OutboxRow): Promise<boolean> {
    const { db } = this.#d;
    if (row.action !== 'settle') return true;
    const s = db.settlement(row.orderId);
    const order = db.order(row.orderId);
    if (!s?.note || !order) return true;
    let undone: string | null;
    try {
      undone = await this.#serverAgrees(s.note, s.height!, s.blockHash, order.quote.minConf);
    } catch {
      return false; // cannot check now; look again on the next pass
    }
    if (!undone) return true;
    db.write('abandon-settle', () => {
      db.closeOutbox(row, 'abandoned', undone);
      this.#reopen(row.orderId);
    });
    this.#log('settle-abandoned', { orderId: row.orderId, why: undone });
    return false;
  }

  // -- Expiring (9.6) -------------------------------------------------------------------------------------------

  /**
   * Whether the public server knows no block in time for the payments that are not waited for any more. The wallet has read
   * far past them, so this only catches a wallet that is wrong; an order is not expired on the word of one witness.
   */
  async #neverMined(order: OrderRow, notes: PaymentRow[]): Promise<boolean> {
    const { db, server } = this.#d;
    for (const n of notes) {
      if (n.height !== null || n.usedOnChain || n.zat < order.quote.zatoshi) continue;
      let at: number | null;
      try {
        at = await server.txHeight(n.txid);
      } catch {
        return false; // cannot check now; look again on the next pass
      }
      if (at === null || at > order.quote.payByHeight) continue;
      db.alarmOnce(order.orderId, 'the public server has a payment for it in a block in time, and the wallet does not. Not expired; a person must look at the wallet of the watcher');
      return false;
    }
    return true;
  }

  async #expireOverdue(): Promise<void> {
    const { db, chain, settler } = this.#d;
    // RESERVE_SENT too: the quote process may have stopped after its reservation went out. The chain says whether it did.
    const open = db.ordersIn('RESERVE_SENT', 'RESERVED', 'PAYMENT_SEEN', 'CONFIRMED', 'NO_INVENTORY');
    if (!open.length || db.openOutbox('settler')) return;
    const now = await chain.finalTimestamp();
    for (const order of open) {
      const { payByHeight, minConf, expiry } = order.quote;
      if (now <= expiry || !this.#scan.complete || this.#scan.height < payByHeight + minConf) continue;
      let paid = false;
      if (order.state !== 'NO_INVENTORY') {
        // An order with a payment is never expired, whatever keeps it from being settled.
        const notes = db.paymentsFor(order.orderId);
        const v = this.#judge(order, notes);
        if (v.winner && order.state === 'RESERVE_SENT') {
          db.alarmOnce(order.orderId, 'paid, but its lock was never read. Not expired; start the quote service, which reads it');
        }
        if (v.winner || v.waiting || !(await this.#neverMined(order, notes))) continue;
        paid = notes.some((n) => n.usedOnChain && !n.orphaned);
      }
      const onchain = await chain.order(order.orderId);
      if (!(await this.#stays(order, onchain.status))) continue;
      if (onchain.status === 'Expired') {
        db.write('already-expired', () => db.setState(order.orderId, 'EXPIRED'));
        continue;
      }
      if (onchain.status === 'Settled') {
        db.write('already-settled', () => {
          db.link({ ...UNKNOWN_NOTE, orderId: order.orderId });
          db.setState(order.orderId, 'SETTLE_SENT');
        });
        continue;
      }
      if (paid) {
        db.alarmOnce(order.orderId, 'its payment is already used on chain, but the order is open. Not expired; the owner must act');
        continue;
      }
      const revert = await chain.dryRun(settler.address, { fn: 'expire', args: [order.orderId] });
      if (revert) {
        this.#skip(order, `expire would revert: ${revert}`);
        continue;
      }
      const hash = await this.#send(order.orderId, { fn: 'expire', args: [order.orderId] }, () => db.setState(order.orderId, 'EXPIRE_SENT'));
      if (hash) this.#log('expire-sent', { orderId: order.orderId, tx: hash });
      return; // one open transaction at a time
    }
  }

  /**
   * A reservation that was written off may be on chain all the same: a parked one that was mined late, or one whose
   * receipt never showed. Its lock must not stay forgotten, so each is looked up until it can no longer be mined. One
   * that is found goes back to RESERVE_SENT, from where its lock is read, and it settles or expires like any other.
   */
  async #sweepFailed(): Promise<void> {
    const { db, chain, settler } = this.#d;
    if (Date.now() - this.#sweptAt < (this.#d.sweepMs ?? 15_000)) return;
    this.#sweptAt = Date.now();
    for (const orderId of db.unsweptFailures()) {
      const { order, time } = await chain.finalView(orderId, settler.address);
      if (order.status !== 'None') {
        db.write('found-reservation', () => {
          if (db.order(orderId)!.state === 'RESERVE_FAILED') db.setState(orderId, 'RESERVE_SENT');
        });
        this.#log('reservation-found', { orderId, status: order.status });
      } else if (time + MIN_LOCK_SECONDS >= db.order(orderId)!.quote.expiry) db.write('swept', () => db.setSwept(orderId));
    }
  }

  // -- After settlement (9.7, 9.5) ------------------------------------------------------------------------------

  /** Starts to read the receipts that are due. A relayer that is down or hangs must not hold up anything else. */
  #readReceipts(): void {
    const { db } = this.#d;
    let free = READERS - [...this.#receipts.values()].filter((r) => r.reading).length;
    for (const s of db.unreadSettlements()) {
      const r = this.#receipts.get(s.orderId) ?? { reading: null, notBefore: 0, waitMs: this.#d.receiptRetryMs ?? 2000 };
      if (r.reading || Date.now() < r.notBefore || free <= 0) continue;
      free--;
      this.#receipts.set(s.orderId, r);
      r.reading = this.#readPaid(s.orderId)
        .then((paid) => {
          if (paid === null) return; // the final block is not there yet
          this.#queue.push(() => this.#recordPaid(s.orderId, paid));
          if (!this.#busy && !this.#stopped) this.#drain();
        })
        .catch((e) => {
          if (r.notBefore === 0) this.#log('paid-not-readable', { orderId: s.orderId, error: errorText(e) });
          r.notBefore = Date.now() + r.waitMs;
          r.waitMs = Math.min(r.waitMs * 2, 60_000);
        })
        .finally(() => (r.reading = null));
    }
  }
  async #readPaid(orderId: Hex): Promise<bigint | null> {
    const { chain, beside = chain, fhe } = this.#d;
    const read = async () => {
      const { paid } = await beside.order(orderId, true);
      return paid === ZERO_HANDLE ? null : fhe.decrypt(paid, chain.desk);
    };
    return within(this.#d.decryptTimeoutMs ?? 60_000, 'the decryption of a receipt', read());
  }
  #recordPaid(orderId: Hex, paid: bigint): void {
    const { db } = this.#d;
    this.#receipts.delete(orderId);
    if (db.settlement(orderId)?.paid !== null) return; // read twice
    const state = paid === db.order(orderId)!.quote.payout ? 'SETTLED' : 'UNDERPAID';
    db.write(`state-${state}`, () => {
      db.setPaid(orderId, paid);
      db.setState(orderId, state);
      if (state === 'UNDERPAID') db.alarm(orderId, 'the token moved less than the quoted payout');
    });
    this.#log('order', { orderId, state });
  }

  async #checkFinal(): Promise<void> {
    const { db, server } = this.#d;
    if (!this.#scan.complete) return;
    for (const s of db.uncheckedSettlements(this.#scan.height - FINAL_CONFIRMATIONS + 1)) {
      try {
        const [at, hash] = [await server.txHeight(s.note!.txid), await server.blockHash(s.height!)];
        const result = at === s.height && hash === s.blockHash ? 'final' : 'reorged_after_settle';
        db.write('final-check', () => {
          db.setFinalCheck(s.orderId, result);
          if (result !== 'final') db.alarm(s.orderId, 'the payment was undone by a reorganisation after settlement');
        });
        this.#log('final-check', { orderId: s.orderId, result });
      } catch {
        // The server cannot be asked now; the next pass tries again.
      }
    }
  }

  /** Opening of an order's nullifier, for the taker. Only once the settlement is on chain. */
  static opening(db: DeskDb, orderId: Hex): Opening | null {
    const s = db.settlement(orderId);
    return s?.onChain && s.note && s.payKey ? { ...s.note, payKey: s.payKey } : null;
  }
}
