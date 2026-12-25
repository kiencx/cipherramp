// A Zcash network and payer wallets on it. `arrived` is what the network got: the truth the tests ask about.
import type { WalletTx } from '../../src/zcash/types.ts';
import { SendError } from '../../src/zcash/zwallet.ts';
import { txid } from './fakes.ts';

/**
 * `lost-reply`: the network gets it, the wallet is told it failed. `refused`: neither. The crashes end the wallet process;
 * `crash-as-failed` before the network gets it, with the mark in the wallet file that zingolib sets first.
 */
export type Mode = 'ok' | 'lost-reply' | 'refused' | 'crash-before-send' | 'crash-as-failed' | 'crash-after-send';
export const EXPIRY = 40;

export class FakeNetwork {
  tip = 1000;
  up = true;
  /** How many blocks after its arrival a transaction is mined; `Infinity`: never. */
  mineAfter = 1;
  readonly arrived = new Map<string, { at: number; expiry: number; mined: number | null }>();
  builds = 0;

  block(): void {
    this.tip++;
    for (const a of this.arrived.values()) {
      if (a.mined === null && this.tip >= a.at + this.mineAfter && (a.expiry === 0 || this.tip <= a.expiry)) a.mined = this.tip;
    }
  }
  mined = () => [...this.arrived.values()].filter((a) => a.mined !== null).length;
  async latest() {
    if (!this.up) throw new Error('server unavailable');
    return { height: this.tip, hash: '' };
  }
  async txHeight(id: string) {
    if (!this.up) throw new Error('server unavailable');
    return this.arrived.get(id)?.mined ?? null;
  }
}

export class FakePayerWallet {
  readonly net: FakeNetwork;
  complete = true;
  mode: Mode = 'ok';
  /** So many builds fail for lack of a spendable note. */
  noFunds = 0;
  /** Never notices that a transaction was mined. */
  blind = false;
  expiryDelta = EXPIRY;
  readonly txs = new Map<string, WalletTx>();
  /** The scanned height the payer had last been told when it asked for each build. */
  readonly builtAt: number[] = [];
  /** Every try to send, with the height of the network at that time. */
  readonly tries: { id: string; at: number }[] = [];
  #told = 0;

  constructor(net = new FakeNetwork()) {
    this.net = net;
  }
  get scan() {
    if (this.complete) this.#told = this.net.tip;
    return { height: this.net.tip, complete: this.complete };
  }
  async list(): Promise<WalletTx[]> {
    this.net.block(); // time passes at each look
    for (const [id, t] of this.txs) {
      const mined = this.net.arrived.get(id)?.mined ?? null;
      if (mined !== null && !this.blind) this.txs.set(id, { ...t, status: 'confirmed', height: mined });
      else if (t.status === 'calculated' && t.expiry_height && this.net.tip >= t.expiry_height) this.txs.set(id, { ...t, status: 'failed' });
    }
    return [...this.txs.values()];
  }
  async build(to: string, zat: bigint, memo: string) {
    this.builtAt.push(this.#told);
    if (this.noFunds-- > 0) throw new SendError('Insufficient balance', 'never');
    const id = txid(0xa000 + ++this.net.builds);
    const expiry_height = this.expiryDelta === 0 ? 0 : this.net.tip + this.expiryDelta;
    this.txs.set(id, {
      txid: id, status: 'calculated', height: this.net.tip + 1, block_hash: null, expiry_height, kind: 'sent', fee: 2000, received: [],
      sent: [{ pool: 'ironwood', index: 0, zat: Number(zat), memo, to }],
    });
    return { txid: id, expiryHeight: expiry_height };
  }
  /** One transaction to ourselves; it is mined with the next blocks. */
  readonly splits: { zat: bigint; parts: number }[] = [];
  async split(_to: string, zat: bigint, parts: number): Promise<string> {
    if (this.mode === 'refused') throw new SendError('the server did not answer', 'unknown');
    const id = txid(0xb000 + this.splits.push({ zat, parts }));
    for (const [old, t] of this.txs) this.txs.set(old, { ...t, received: t.received.map((n) => ({ ...n, spend: 'mempool' })) });
    this.net.arrived.set(id, { at: this.net.tip, expiry: this.net.tip + EXPIRY, mined: null });
    this.fund(id, Array.from({ length: parts }, () => Number(zat)), 'mempool');
    return id;
  }
  /** Gives the wallet notes. */
  fund(id: string, zats: number[], status: WalletTx['status'] = 'confirmed'): void {
    this.txs.set(id, {
      txid: id, status, height: this.net.tip, block_hash: null, expiry_height: this.net.tip + EXPIRY, kind: 'received', fee: null, sent: [],
      received: zats.map((zat, index) => ({ pool: 'ironwood', index, zat, memo: null, spend: 'unspent', scope: 'external' })),
    });
  }
  /** As `broadcast` of zwallet/src/main.rs: what was not sent yet or `failed` can be sent until it expires. */
  async broadcast(id: string): Promise<void> {
    const { mode, net } = this;
    const t = this.txs.get(id);
    this.tries.push({ id, at: net.tip });
    if (!t || !['calculated', 'failed'].includes(t.status)) throw new SendError(`already ${t?.status}, not sending it again`, 'unknown');
    if (t.status === 'failed' && t.expiry_height && net.tip >= t.expiry_height) throw new SendError('already failed, and too old to be sent', 'unknown');
    if (mode === 'crash-as-failed') this.txs.set(id, { ...t, status: 'failed' });
    if (mode === 'crash-before-send' || mode === 'crash-as-failed') throw new Error('zwallet ended');
    const gets = net.up && mode !== 'refused';
    if (gets && !net.arrived.has(id)) net.arrived.set(id, { at: net.tip, expiry: t.expiry_height!, mined: null });
    if (mode === 'crash-after-send') throw new Error('zwallet ended');
    const told = gets && mode === 'ok';
    this.txs.set(id, { ...t, status: told ? 'mempool' : 'calculated' });
    if (!told) throw new SendError('the server did not answer', 'unknown');
  }
}
