// In-memory stand-ins for chain 97, Zama and Zcash. The desk follows the rules of ConfidentialDesk that matter to the
// services: status checks, one use per nullifier, roles, nonces, finality. Transactions are really signed and parsed.
import { type Address, decodeFunctionData, encodeFunctionData, type Hex, keccak256, type LocalAccount, numberToHex, parseTransaction, recoverTransactionAddress, toHex, type TransactionSerialized } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { deskAbi } from '../../src/bsc/abi.ts';
import type { Call, DeskChain, DeskInfo, FinalView, OnchainOrder, OnchainStatus, Receipt } from '../../src/bsc/chain.ts';
import type { Encrypted, Fhe } from '../../src/bsc/fhe.ts';
import { MIN_LOCK_SECONDS, TOKEN, ZERO_HANDLE } from '../../src/core/constants.ts';
import type { ReceivedNote, Scan, TxStatus, WalletInfo, WalletTx, WatchWallet, ZcashServer } from '../../src/zcash/types.ts';

/** Fixed test keys. Public; never fund them. */
export const account = (n: number): LocalAccount => privateKeyToAccount(numberToHex(n, { size: 32 }));
export const OWNER = account(0xa1);
export const RESERVER = account(0xa2);
export const SETTLER = account(0xa3);
export const QUOTE_SIGNER = account(0xa4);
export const DESK: Address = '0x00000000000000000000000000000000000d35c0';
export const DESK_KEY = new Uint8Array(32).fill(0x11);


export class FakeDesk implements DeskChain, Fhe {
  readonly desk = DESK;
  /** Every state an order has had, with the block it began in. */
  readonly #orders = new Map<Hex, { block: bigint; order: OnchainOrder }[]>();
  readonly #values = new Map<Hex, bigint>();
  /** The block in which each nullifier was used. */
  readonly #used = new Map<Hex, bigint>();
  readonly #nonces = new Map<string, number>();
  /** The block in which each nonce was used. */
  readonly #usedAt = new Map<string, bigint[]>();
  readonly #receipts = new Map<Hex, { ok: boolean; block: bigint }>();
  #pool: { hash: Hex; from: string; nonce: number; price: bigint; call: Call }[] = [];
  #handles = 0;
  block = 1000n;
  time = 1_800_000_000;
  free = 1_000_000_000n;
  tokenShort = false;
  revertWith: string | null = null;
  /** `drop`: a broadcast fails and nothing is sent. `lose-reply`: it is sent, but fails. `hold`: it stays unmined. */
  network: 'ok' | 'drop' | 'lose-reply' | 'hold' = 'ok';
  /** What the RPC suggests as gas price, and the least the block producers take; cheaper transactions stay in the pool. */
  price = 100_000_000n;
  minPrice = 0n;
  /** Addresses the token refuses. `unreadable`: its view reverts. */
  readonly blocked = new Set<string>();
  unreadable = false;
  maxSettlesPerHour = 1000;
  /** The desk has no gas for recipients. */
  dripFails = false;
  readonly #hours = new Map<number, number>();
  finality = 2n;
  decryptable = true;
  /** Every transaction that was mined, in order. */
  readonly mined: { fn: string; orderId: Hex; ok: boolean; nullifier?: Hex }[] = [];
  readonly broadcasts: Hex[] = [];
  over: Partial<DeskInfo> = {};

  #handle(v: bigint): Hex {
    const h = keccak256(toHex(`handle ${++this.#handles}`));
    this.#values.set(h, v);
    return h;
  }
  async info(): Promise<DeskInfo> {
    return {
      token: TOKEN, owner: OWNER.address, reserver: RESERVER.address, settler: SETTLER.address, quoteSigner: QUOTE_SIGNER.address,
      maxOrder: 10_000_000n, maxOpenOrders: 20, openOrders: 0, gasDrip: 500_000_000_000_000n, maxSettlesPerHour: this.maxSettlesPerHour, paused: false, ...this.over,
    };
  }
  #now(id: Hex): OnchainOrder | undefined {
    return this.#orders.get(id)?.at(-1)?.order;
  }
  /** With `final`, the state as of the newest final block, by the same rule as `receipt`. */
  async order(id: Hex, final = false): Promise<OnchainOrder> {
    if (final) this.block++; // time passes whenever somebody waits
    const upTo = final ? this.block - this.finality : this.block;
    const none = { status: 'None' as OnchainStatus, recipient: DESK, checker: DESK, expiry: 0, drip: 0n, quoteHash: ZERO_HANDLE, locked: ZERO_HANDLE, paid: ZERO_HANDLE };
    return this.#orders.get(id)?.findLast((s) => s.block <= upTo)?.order ?? none;
  }
  async finalView(id: Hex, account: Address): Promise<FinalView> {
    const order = await this.order(id, true);
    const upTo = this.block - this.finality;
    return { order, nonce: (this.#usedAt.get(account.toLowerCase()) ?? []).filter((b) => b <= upTo).length, time: this.time - 2 };
  }
  /** Changes an order as if it had been so for a long time. */
  patchOrder(id: Hex, patch: Partial<OnchainOrder>): void {
    this.#orders.set(id, [{ block: 0n, order: { ...this.#now(id)!, ...patch } }]);
  }
  /** Changes an order in the newest block, which is not final yet. */
  change(id: Hex, patch: Partial<OnchainOrder>): void {
    this.#orders.set(id, [...(this.#orders.get(id) ?? []), { block: this.block, order: { ...this.#now(id)!, ...patch } }]);
  }
  /** As if it had been used for a long time, or in the newest block, which is not final yet. */
  useNullifier(n: Hex, block = 0n): void {
    this.#used.set(n, block);
  }
  /** Takes back what `useNullifier` did, as a replaced block would. */
  forgetNullifier(n: Hex): void {
    this.#used.delete(n);
  }
  async paymentUsed(n: Hex, final = false): Promise<boolean> {
    if (final) this.block++;
    const at = this.#used.get(n);
    return at !== undefined && (!final || at <= this.block - this.finality);
  }
  async isBlocked(a: Address): Promise<boolean> {
    return this.unreadable || this.blocked.has(a.toLowerCase());
  }
  /** Lets the chain's clock run up to `time`. */
  async waitUntil(time: number): Promise<void> {
    this.time = Math.max(this.time, time);
  }
  async latestTimestamp(): Promise<number> {
    return this.time;
  }
  async finalTimestamp(): Promise<number> {
    return this.time - 2;
  }
  #check(from: Address, call: Call): string | null {
    if (this.revertWith) return this.revertWith;
    const want = call.fn === 'reserve' ? RESERVER : SETTLER;
    if (from.toLowerCase() !== want.address.toLowerCase()) return 'NotAuthorized';
    const o = this.#now(call.args[0]);
    if (call.fn === 'reserve') return [DESK, TOKEN].includes(call.args[1]) || call.args[2] === TOKEN || call.args[3] <= this.time + MIN_LOCK_SECONDS ? 'BadParams' : o ? 'BadStatus' : null;
    if (o?.status !== 'Reserved') return 'BadStatus';
    if (call.fn === 'settle') {
      if (this.#used.has(call.args[1])) return 'PaymentAlreadyUsed';
      if ((this.#hours.get(Math.floor(this.time / 3600)) ?? 0) >= this.maxSettlesPerHour) return 'RateLimited';
      return this.blocked.has(o.recipient.toLowerCase()) || this.blocked.has(DESK) ? '0xdeadbeef' : null;
    }
    return this.time > o.expiry ? null : 'NotExpired';
  }
  async dryRun(from: Address, call: Call): Promise<string | null> {
    return this.#check(from, call);
  }
  async minedNonce(a: Address): Promise<number> {
    return this.#nonces.get(a.toLowerCase()) ?? 0;
  }
  /** Addresses that cannot pay for a transaction. */
  readonly noGas = new Set<string>();
  async sign(by: LocalAccount, call: Call, nonce: number): Promise<{ raw: Hex; hash: Hex }> {
    if (this.noGas.has(by.address)) throw new Error('The total cost (gas * gas fee + value) of executing this transaction exceeds the balance of the account.');
    const data = encodeFunctionData({ abi: deskAbi, functionName: call.fn, args: call.args } as never);
    const raw = await by.signTransaction({ type: 'legacy', chainId: 97, to: DESK, data, nonce, gas: 1_000_000n, gasPrice: this.price });
    return { raw, hash: keccak256(raw) };
  }
  async gasPrice(): Promise<bigint> {
    return this.price;
  }
  async broadcast(raw: Hex): Promise<void> {
    const hash = keccak256(raw);
    this.broadcasts.push(hash);
    if (this.network === 'drop') throw new Error('connection reset');
    if (this.#receipts.has(hash) || this.#pool.some((t) => t.hash === hash)) throw new Error('already known');
    const tx = parseTransaction(raw);
    const from = (await recoverTransactionAddress({ serializedTransaction: raw as TransactionSerialized })).toLowerCase();
    const nonce = tx.nonce ?? 0;
    const price = tx.gasPrice ?? 0n;
    if (nonce < (this.#nonces.get(from) ?? 0)) throw new Error('nonce too low');
    const { functionName: fn, args } = decodeFunctionData({ abi: deskAbi, data: tx.data! });
    const same = this.#pool.find((t) => t.from === from && t.nonce === nonce);
    if (same && price * 10n < same.price * 11n) throw new Error('replacement transaction underpriced');
    this.#pool = this.#pool.filter((t) => t !== same);
    this.#pool.push({ hash, from, nonce, price, call: { fn, args } as unknown as Call });
    if (this.network !== 'hold') this.mine();
    if (this.network === 'lose-reply') throw new Error('connection reset');
  }
  /** Mines what is waiting and pays enough. */
  mine(): void {
    this.block++;
    for (const t of this.#pool.sort((a, b) => a.nonce - b.nonce).splice(0)) {
      const next = this.#nonces.get(t.from) ?? 0;
      if (t.nonce > next || (t.nonce === next && t.price < this.minPrice)) this.#pool.push(t);
      if (t.nonce !== next || t.price < this.minPrice) continue;
      this.#nonces.set(t.from, t.nonce + 1);
      this.#usedAt.set(t.from, [...(this.#usedAt.get(t.from) ?? []), this.block]);
      const ok = this.#check(t.from as Address, t.call) === null;
      this.#receipts.set(t.hash, { ok, block: this.block });
      const id = t.call.args[0];
      this.mined.push({ fn: t.call.fn, orderId: id, ok, ...(t.call.fn === 'settle' && { nullifier: t.call.args[1] }) });
      if (ok) this.#execute(t.call);
    }
  }
  #execute(call: Call): void {
    const id = call.args[0];
    if (call.fn === 'reserve') {
      const [, recipient, checker, expiry, drip, quoteHash, handle] = call.args;
      const want = this.#values.get(handle) ?? 0n;
      const got = want <= this.free ? want : 0n;
      this.free -= got;
      this.change(id, { status: 'Reserved', recipient, checker, expiry, drip, quoteHash, locked: this.#handle(got), paid: ZERO_HANDLE });
    } else if (call.fn === 'settle') {
      this.#used.set(call.args[1], this.block);
      const hour = Math.floor(this.time / 3600);
      this.#hours.set(hour, (this.#hours.get(hour) ?? 0) + 1);
      const locked = this.#values.get(this.#now(id)!.locked)!;
      this.change(id, { status: 'Settled', paid: this.#handle(this.tokenShort ? 0n : locked) });
    } else {
      this.free += this.#values.get(this.#now(id)!.locked)!;
      this.change(id, { status: 'Expired' });
    }
  }
  async receipt(hash: Hex): Promise<Receipt | null> {
    this.block++; // time passes whenever somebody waits
    const r = this.#receipts.get(hash);
    return r ? { ok: r.ok, block: r.block, gasUsed: 100_000n, dripFailed: r.ok && this.dripFails, final: r.block + this.finality <= this.block } : null;
  }
  async encrypt(value: bigint): Promise<Encrypted> {
    return { handle: this.#handle(value), proof: '0x' };
  }
  async decrypt(handle: Hex): Promise<bigint> {
    const v = this.#values.get(handle);
    if (v === undefined || !this.decryptable) throw new Error('decryption not available');
    return v;
  }
  close(): void {}
  settles = (id?: Hex) => this.mined.filter((t) => t.fn === 'settle' && t.ok && (!id || t.orderId === id));
}

export const txid = (n: number): string => n.toString(16).padStart(64, '0');
export interface NoteSpec {
  memo?: string | null;
  zat?: bigint | number;
  pool?: string;
  index?: number;
  scope?: string;
}

/** A Zcash chain with one watch wallet and one server looking at it. Both can be made to disagree. */
export class FakeZcash implements WatchWallet, ZcashServer {
  info: WalletInfo = { address: 'utest1fakedesk', birthday: 1, has_spend_key: false };
  tip = 1000;
  complete = true;
  up = true;
  readonly txs = new Map<string, WalletTx>();
  readonly #fork = new Map<number, string>();
  /** Overrides of what the server says about a transaction. */
  readonly serverHeight = new Map<string, number | null>();
  serverLag = 0;
  #n = 0;

  get scan(): Scan {
    return { height: this.tip, complete: this.complete };
  }
  async list(): Promise<WalletTx[]> {
    return [...this.txs.values()].map((t) => structuredClone(t));
  }
  hashAt(h: number): string {
    return this.#fork.get(h) ?? `${h}`.padStart(64, '0');
  }
  setBlock(h: number, hash: string): void {
    this.#fork.set(h, hash);
  }
  /** Replaces the blocks from `h` on. */
  fork(h: number): void {
    for (let i = h; i <= this.tip + 50; i++) this.#fork.set(i, `f${i}`.padStart(64, '0'));
  }
  /** Adds a transaction: mined at `height`, or in the mempool when `height` is null. */
  add(notes: NoteSpec[], height: number | null, id = txid(++this.#n)): WalletTx {
    const received: ReceivedNote[] = notes.map((n, i) => ({
      pool: n.pool ?? 'ironwood', index: n.index ?? i, zat: Number(n.zat ?? 20000), memo: n.memo ?? null, spend: 'unspent', scope: n.scope ?? 'external',
    }));
    const t: WalletTx = { txid: id, status: 'mempool', height: this.tip + 1, block_hash: null, kind: 'received', fee: null, received };
    this.txs.set(id, t);
    if (height !== null) this.set(id, 'confirmed', height);
    return this.txs.get(id)!;
  }
  set(id: string, status: TxStatus, height = this.tip + 1): WalletTx {
    const t = { ...this.txs.get(id)!, status, height, block_hash: status === 'confirmed' ? this.hashAt(height) : null };
    this.txs.set(id, t);
    if (status === 'confirmed' && height > this.tip) this.tip = height;
    return t;
  }
  #ask(): void {
    if (!this.up) throw new Error('server unavailable');
  }
  async latest(): Promise<{ height: number; hash: string }> {
    this.#ask();
    return { height: this.tip - this.serverLag, hash: this.hashAt(this.tip - this.serverLag) };
  }
  async txHeight(id: string): Promise<number | null> {
    this.#ask();
    if (this.serverHeight.has(id)) return this.serverHeight.get(id)!;
    const t = this.txs.get(id);
    return t?.status === 'confirmed' ? t.height : null;
  }
  async blockHash(h: number): Promise<string> {
    this.#ask();
    return this.hashAt(h);
  }
}
