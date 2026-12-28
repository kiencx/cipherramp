// /balance: the encrypted dollars of an address whose key is in the visitor's own wallet, read and sent on. docs/DESIGN-G2.md 4.3.
// Three rules lead here. What belongs to one account or network is gone the moment the wallet has another (`#life`), and an
// answer that comes later is dropped. A transaction that succeeded says nothing about the amount: the token moves an
// encrypted zero when the balance is too small, so the amount is said only after it was read. Once the wallet has been
// handed a transfer, this page offers no second one until it knows what became of the first, or the visitor has looked.
import { type Address, getAddress, type Hex, isAddress, isAddressEqual, zeroAddress } from 'viem';
import { ZERO_HANDLE } from '@cipherramp/protocol/constants';
import type { DeskReader, HolderChain } from './chain';
import { DESK, TOKEN } from './config';
import { type AskWallet, type Holder, isRefusal, type OpenHolder, priceFor, transferCall } from './fhe';
import { bnb, errorText, usd } from './format';
import { accountOf, addChain, ask, CHAIN, chainOf, type FoundWallet, isBeforeSending, isBusy, isDeclined, isUnknownChain, type Provider, sendTransfer, switchChain } from './wallet';

export interface HoldingDeps {
  chain: Pick<DeskReader, 'receipt'>;
  holder: HolderChain;
  open: OpenHolder;
  /** One mark, without address or amount: "this tab handed a transfer to a wallet". It has to outlive a reload, not the tab. */
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null;
  storageKey: string;
  /** Divides every wait. 1 except against the mock and in tests. */
  speed?: number;
}
export type Read =
  | { state: 'no' }
  | { state: 'busy'; step: 'chain' | 'sign' | 'decrypt' }
  /** A handle of zero: the token has no entry for this address. */
  | { state: 'never'; wei: bigint }
  | { state: 'ok'; value: bigint; handle: Hex; wei: bigint; at: number }
  /** Not known. Never shown as 0. */
  | { state: 'failed'; why: 'declined' | 'wallet' | 'chain' | 'zama' | 'refused'; text?: string };
interface Transfer { to: Address; amount: bigint }
export type Send =
  | { state: 'no' }
  | (Transfer & { state: 'busy'; step: 'check' | 'encrypt' | 'cost' | 'wallet' })
  /** Nothing was sent. */
  | { state: 'stopped'; why: 'declined' | 'less' | 'gas' | 'token' | 'chain' | 'zama' | 'encrypt' | 'pending' | 'wallet' | 'note' | 'lapsed'; text?: string }
  /** The wallet had the transfer and gave no transaction. `text`: what it said; null when this page itself lost track. */
  | { state: 'unknown'; text: string | null }
  | (Transfer & { state: 'mining'; tx: Hex; slow: boolean })
  /** `sign`: the wallet is asked for a new right to read, after a click. */
  | (Transfer & { state: 'reading'; tx: Hex; sign?: true })
  /** Final, and it failed: nothing moved. */
  | { state: 'reverted'; tx: Hex }
  /** Final, and the amounts cannot be read (yet). */
  | (Transfer & { state: 'unread'; tx: Hex })
  /** Final and read. `moved`: what the token moved, whatever was asked for. `also`: something else changed the balance too. */
  | (Transfer & { state: 'read'; tx: Hex; moved: bigint; left: bigint; cost: bigint; also: boolean });
export interface Holding {
  stage: 'idle' | 'connecting' | 'connected';
  wallet: string | null;
  account: Address | null;
  chainId: number | null;
  switching: boolean;
  /** This tab has the right to read, so that no signature is asked for next. */
  mayRead: boolean;
  read: Read;
  send: Send;
  /** A transfer this tab handed to a wallet and has not settled. `open`: the wallet has not answered. While there is one, no other is offered. */
  handed: { tx: Hex | null; open: boolean } | null;
  /** What the last click or the wallet's last change came to, when it is none of the above. */
  note: Note | null;
}
export type Note = 'connect-declined' | 'connect-pending' | 'connect-failed' | 'no-account' | 'switch-declined' | 'switch-pending' | 'switch-failed' | 'changed' | 'changed-stopped' | 'gone' | 'gone-stopped';
export const NOTHING: Holding = { stage: 'idle', wallet: null, account: null, chainId: null, switching: false, mayRead: false, read: { state: 'no' }, send: { state: 'no' }, handed: null, note: null };

/** Why this tab must not send there. Null: it may. */
export function payeeError(text: string, me: Address): string | null {
  const a = text.trim();
  if (!a) return 'Enter an address.';
  if (!/^0x[0-9a-fA-F]{40}$/.test(a)) return 'A BNB Chain address is 0x and 40 characters from 0 to 9 and a to f.';
  if (!isAddress(a)) return 'The capital letters of this address do not match its checksum. Copy it again.';
  const is = (b: Address) => isAddressEqual(getAddress(a), b);
  if (is(zeroAddress)) return 'Nobody has the zero address. The dollars would be lost.';
  if (is(TOKEN)) return 'This is the token’s own contract. The dollars would be lost there.';
  if (is(DESK)) return 'This is the desk’s contract. It would not count the dollars as yours.';
  return is(me) ? 'This is the address you send from.' : null;
}
/** "0.05" in millionths, or null when it is not a plain decimal number with at most 6 decimals. */
export function parseUsd(text: string): bigint | null {
  const m = /^(\d{1,13})(?:\.(\d{1,6}))?$/.exec(text.trim());
  return m ? BigInt(m[1]!) * 1_000_000n + BigInt((m[2] ?? '').padEnd(6, '0')) : null;
}
export function usdError(text: string, has: bigint): string | null {
  const t = text.trim();
  if (!t) return 'Enter an amount.';
  if (/^\d+\.\d{7,}$/.test(t)) return 'This token has 6 decimals, not more.';
  const n = parseUsd(t);
  if (n === null) return 'Write the amount as a number with a point, like 0.05.';
  if (n === 0n) return 'The amount must be more than 0.';
  return n > has ? `That is more than the balance of ${usd(has)}.` : null;
}

/** Long enough for a slow phone to load the 5 MB the first encryption needs. */
const ENCRYPT_MS = 120_000;
const DECRYPT_MS = 60_000;
const MINE_MS = 180_000;
const READ_MS = 90_000;
/** The wallet has another account or network now, or is gone. */
const STALE = new Error('the wallet has changed');
/** Zama wants a new signature (the day is over, or its keys have changed) at a moment when the visitor has not clicked for one. */
const LAPSED = new Error('the right to read has ended');

async function within<T>(ms: number, work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, no) => (timer = setTimeout(() => no(new Error('no answer in time')), ms)))]);
  } finally {
    clearTimeout(timer);
  }
}

export class HoldingSession {
  #d: HoldingDeps;
  #s: Holding;
  #listeners = new Set<() => void>();
  #wallet: FoundWallet | null = null;
  #unhear = () => {};
  /** One number for one account on one network. Whatever began under another one is dropped. */
  #life = 0;
  /** The one thing under way. Set before anything is awaited, so that a second click finds it. */
  #job: symbol | null = null;
  /** Reads and encrypts for the account of this life, never for a former one. */
  #holder: Holder | null = null;
  /** Shows that the wallet is asked to sign, and that it has signed. It throws once the click that says so is over; without one no signature is asked for. */
  #signing: ((asks: boolean) => void) | null = null;
  #misses = 0;
  /** The transfer that is followed. `before`: the balance it was sent from. */
  #sent: (Transfer & { tx: Hex; from: Address; before: { handle: Hex; value: bigint } }) | null = null;

  constructor(deps: HoldingDeps) {
    this.#d = deps;
    this.#s = this.#marked() ? { ...NOTHING, handed: { tx: null, open: false } } : NOTHING;
  }
  subscribe = (f: () => void): (() => void) => {
    this.#listeners.add(f);
    return () => this.#listeners.delete(f);
  };
  snapshot = (): Holding => this.#s;
  #set(p: Partial<Holding>): void {
    this.#s = { ...this.#s, ...p };
    for (const f of this.#listeners) f();
  }
  get #speed(): number {
    return this.#d.speed ?? 1;
  }
  #wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms / this.#speed));

  // ---- the mark that outlives a reload
  #marked(): boolean {
    try {
      return this.#d.storage?.getItem(this.#d.storageKey) === '1';
    } catch {
      return false;
    }
  }
  #mark(on: boolean): boolean {
    try {
      if (on) this.#d.storage?.setItem(this.#d.storageKey, '1');
      else this.#d.storage?.removeItem(this.#d.storageKey);
    } catch {
      // read back below
    }
    return this.#marked() === on;
  }

  // ---- the wallet: connecting, and what it says about itself
  /** Only after a click: this is what makes the wallet ask the visitor. */
  connect = async (wallet: FoundWallet): Promise<void> => {
    if (this.#s.stage !== 'idle') return;
    const life = ++this.#life;
    this.#set({ stage: 'connecting', wallet: wallet.name, note: null });
    const p = wallet.provider;
    const fail = (note: Note) => {
      if (life !== this.#life) return;
      this.#unhear();
      this.#wallet = null;
      this.#set({ stage: 'idle', wallet: null, note });
    };
    try {
      await ask(p, 'eth_requestAccounts');
      if (life !== this.#life) return;
      this.#wallet = wallet;
      let moved = this.#hear(p);
      // Asked again now that this page listens, so that no change falls between the two. A wallet that never rests is given up.
      for (let i = 0; i < 5; i++) {
        const [accounts, chain] = await Promise.all([ask(p, 'eth_accounts'), ask(p, 'eth_chainId')]);
        if (life !== this.#life) return;
        if (moved()) continue;
        const account = accountOf(accounts);
        if (!account) return fail('no-account');
        return this.#set({ stage: 'connected', account, chainId: chainOf(chain) });
      }
      fail('connect-failed');
    } catch (e) {
      fail(isDeclined(e) ? 'connect-declined' : isBusy(e) ? 'connect-pending' : 'connect-failed');
    }
  };
  /** Listens to the wallet. Gives back: did it say anything since this was asked last? */
  #hear(p: Provider): () => boolean {
    let said = false;
    const accounts = (v: unknown) => ((said = true), this.#sawAccounts(v));
    const chain = (v: unknown) => ((said = true), this.#sawChain(v));
    const gone = () => ((said = true), this.#gone());
    p.on?.('accountsChanged', accounts);
    p.on?.('chainChanged', chain);
    p.on?.('disconnect', gone);
    this.#unhear = () => {
      this.#unhear = () => {};
      p.removeListener?.('accountsChanged', accounts);
      p.removeListener?.('chainChanged', chain);
      p.removeListener?.('disconnect', gone);
    };
    return () => {
      const was = said;
      said = false;
      return was;
    };
  }
  #sawAccounts(v: unknown): void {
    if (this.#s.stage !== 'connected') return;
    const account = accountOf(v);
    if (!account) this.#gone();
    else if (account !== this.#s.account) this.#change({ account });
  }
  #sawChain(v: unknown): void {
    if (this.#s.stage === 'connected' && chainOf(v) !== this.#s.chainId) this.#change({ chainId: chainOf(v) });
  }
  /** Another account or another network: nothing of the former one stays, not even for a moment. */
  #change(p: Partial<Holding>): void {
    const { read, send } = this.#s;
    const stopped = send.state === 'busy' && send.step !== 'wallet';
    this.#life++;
    this.#job = null;
    this.#holder = null;
    this.#signing = null;
    this.#misses = 0;
    this.#sent = null;
    this.#set({ mayRead: false, read: { state: 'no' }, send: { state: 'no' }, switching: false, note: stopped ? 'changed-stopped' : read.state === 'no' && send.state === 'no' ? null : 'changed', ...p });
  }
  #gone(): void {
    if (this.#s.stage === 'idle') return;
    this.#unhear();
    this.#wallet = null;
    this.#change({ stage: 'idle', wallet: null, account: null, chainId: null });
    this.#set({ note: this.#s.note === 'changed-stopped' ? 'gone-stopped' : 'gone' });
  }
  /** The visitor's own "disconnect". The wallet keeps its list of sites; this page only forgets. */
  forget = (): void => {
    this.#gone();
    if (this.#s.note === 'gone') this.#set({ note: null });
  };
  /** The page is left. */
  close = (): void => {
    this.#unhear();
    this.#life++;
    this.#job = null;
  };

  switch = async (): Promise<void> => {
    const p = this.#wallet?.provider;
    if (!p || this.#s.stage !== 'connected' || this.#s.switching || this.#s.chainId === CHAIN) return;
    const life = this.#life;
    this.#set({ switching: true, note: null });
    let note: Note | null = null;
    try {
      await switchChain(p).catch((e: unknown) => {
        if (!isUnknownChain(e)) throw e;
        return addChain(p); // the wallet shows the network and asks; most then ask to switch as well
      });
    } catch (e) {
      note = isDeclined(e) ? 'switch-declined' : isBusy(e) ? 'switch-pending' : 'switch-failed';
    }
    // Not what the wallet answered counts, but where it is.
    const chain = await ask(p, 'eth_chainId').catch(() => null);
    if (life !== this.#life) return;
    this.#set({ switching: false, note: chainOf(chain) === CHAIN ? null : (note ?? 'switch-failed') });
    if (chain !== null) this.#sawChain(chain);
  };

  /** Is the wallet still on this account and on chain 97? Asked right before each signature and each transaction. */
  async #same(life: number): Promise<void> {
    if (life !== this.#life || !this.#wallet) throw STALE;
    const p = this.#wallet.provider;
    const [chain, accounts] = await Promise.all([ask(p, 'eth_chainId'), ask(p, 'eth_accounts')]);
    if (life !== this.#life) throw STALE;
    this.#sawAccounts(accounts);
    this.#sawChain(chain);
    if (life !== this.#life || this.#s.chainId !== CHAIN) throw STALE;
  }

  // ---- reading
  read = async (): Promise<void> => {
    if (this.#s.send.state === 'unread') return this.look();
    const { account, chainId, send } = this.#s;
    if (this.#job || !account || chainId !== CHAIN || send.state === 'mining') return;
    const job = (this.#job = Symbol('read'));
    const life = this.#life;
    const set = (read: Read) => life === this.#life && this.#set({ read });
    this.#set({ read: { state: 'busy', step: 'chain' }, note: null, ...(send.state === 'unknown' ? {} : { send: { state: 'no' } }) });
    /** The wallet has the question and has not given the signature. */
    let asked = false;
    const tell = (asks: boolean) => {
      asked = asks;
      set({ state: 'busy', step: asks ? 'sign' : 'decrypt' });
    };
    try {
      const now = await this.#d.holder.holding(account).catch(() => null);
      if (life !== this.#life) return;
      if (!now) return void set({ state: 'failed', why: 'chain' });
      if (now.handle === ZERO_HANDLE) return void set({ state: 'never', wei: now.wei });
      // Kept only when the account is still the same: the code can take long to load.
      const holder = this.#holder ?? (await within(ENCRYPT_MS / this.#speed, this.#d.open(account, this.#signer(account, life))));
      if (life !== this.#life) return;
      this.#holder = holder;
      await this.#asking(() => holder.permit(), tell);
      if (life !== this.#life) return;
      this.#set({ mayRead: true, read: { state: 'busy', step: 'decrypt' } });
      const [value] = await this.#asking(() => holder.decrypt([now.handle]), tell);
      if (life !== this.#life) return;
      this.#misses = 0;
      set({ state: 'ok', value: value!, handle: now.handle, wei: now.wei, at: Date.now() });
    } catch (e) {
      if (life !== this.#life) return; // a former account's failure is not the present one's
      if (asked) this.#set({ mayRead: false }); // the next try asks again
      set(isDeclined(e) ? { state: 'failed', why: 'declined' } : asked ? { state: 'failed', why: 'wallet', text: errorText(root(e)) } : isRefusal(e) ? { state: 'failed', why: 'refused' } : this.#missed());
    } finally {
      this.#over(job);
    }
  };
  /** What Zama's SDK gets for a wallet: it can ask for the one signature, during a click for it, while the account and the network are the same. */
  #signer = (account: Address, life: number): AskWallet => async ({ method, params }) => {
    if (method !== 'eth_signTypedData_v4') throw new Error('this page asks a wallet only to sign here');
    if (life !== this.#life) throw STALE;
    const signing = this.#signing;
    if (!signing) throw LAPSED;
    signing(true);
    await this.#same(life);
    const signature = await ask(this.#wallet!.provider, method, params as unknown[], account);
    if (life === this.#life) signing(false);
    return signature;
  };
  /** Work of Zama's SDK during a click that says that the wallet may be asked to sign. It has a limit, which rests while the wallet asks: the
   *  visitor may take their time. `tell(true)`: the wallet is asked now; `tell(false)`: it has signed. */
  async #asking<T>(work: () => Promise<T>, tell: (asks: boolean) => void): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let over = false;
    let late!: () => void;
    const limit = new Promise<never>((_, no) => (late = () => no(new Error('no answer in time'))));
    const start = () => (timer = setTimeout(late, DECRYPT_MS / this.#speed));
    this.#signing = (asks) => {
      if (over && asks) throw LAPSED; // too late for this click
      clearTimeout(timer);
      if (!asks && !over) start();
      tell(asks);
    };
    start();
    try {
      return await Promise.race([work(), limit]);
    } finally {
      over = true;
      clearTimeout(timer);
    }
  }
  #over(job: symbol): void {
    if (this.#job === job) this.#job = null;
  }
  /** Without a click for it, so that no signature is asked for. */
  async #value(handle: Hex): Promise<bigint> {
    const life = this.#life;
    const holder = this.#holder;
    if (!holder) throw STALE;
    const [value] = await within(DECRYPT_MS / this.#speed, holder.decrypt([handle]));
    if (life !== this.#life) throw STALE;
    this.#misses = 0;
    return value!;
  }
  /** After the second silence in a row the next try begins anew, with a server that answers then. That costs the visitor a new signature. */
  #missed(): Read {
    if (++this.#misses >= 2) {
      this.#holder = null;
      this.#set({ mayRead: false });
    }
    return { state: 'failed', why: 'zama' };
  }

  // ---- sending
  send = async (to: Address, amount: bigint): Promise<void> => {
    const { account, chainId, handed, read } = this.#s;
    const holder = this.#holder;
    const p = this.#wallet?.provider;
    // The form says why; this is what counts.
    if (this.#job || handed || !p || !account || !holder || chainId !== CHAIN || read.state !== 'ok') return;
    if (payeeError(to, account) !== null || amount <= 0n || amount > read.value) return;
    const job = (this.#job = Symbol('send'));
    const life = this.#life;
    const same = () => {
      if (life !== this.#life) throw STALE;
    };
    const step = (s: Extract<Send, { state: 'busy' }>['step']) => this.#set({ send: { state: 'busy', step: s, to, amount } });
    const stop = (why: Extract<Send, { state: 'stopped' }>['why'], text?: string) => void this.#set({ send: { state: 'stopped', why, ...(text ? { text } : {}) } });
    try {
      this.#set({ note: null });
      step('check');
      let before = { handle: read.handle, value: read.value };
      const now = await this.#d.holder.holding(account).catch(() => null);
      same();
      if (!now || now.handle === ZERO_HANDLE) return stop('chain');
      if (now.handle !== read.handle) {
        // The balance has changed since it was read.
        const value = await this.#value(now.handle).catch((e: unknown) => (isLapsed(e) ? 'lapsed' : 'zama'));
        same();
        if (value === 'lapsed') this.#set({ mayRead: false, read: { state: 'no' } });
        if (typeof value === 'string') return stop(value);
        before = { handle: now.handle, value };
        this.#set({ read: { state: 'ok', ...before, wei: now.wei, at: Date.now() } });
        if (amount > value) return stop('less');
      }
      step('encrypt');
      const data = await within(ENCRYPT_MS / this.#speed, transferCall(holder.encrypt, account, to, amount)).catch(() => null);
      same();
      if (!data) return stop('encrypt');
      step('cost');
      const cost = await this.#d.holder.cost(account, data).catch(() => null);
      same();
      if (!cost) return stop('chain');
      if (cost === 'refused') return stop('token');
      const gas = (cost.gas * 13n) / 10n;
      let price: bigint;
      try {
        price = priceFor(gas, cost.price, cost.wei);
      } catch {
        this.#set({ read: { state: 'ok', ...before, wei: cost.wei, at: Date.now() } });
        return stop('gas', `It may need up to ${bnb(gas * cost.price)} tBNB, and this address has ${bnb(cost.wei)}`);
      }
      try {
        await this.#same(life);
      } catch (e) {
        if (e === STALE || life !== this.#life) throw STALE;
        return stop('wallet', errorText(e));
      }
      if (!this.#mark(true)) return stop('note');
      // From here on the wallet has it. Only an answer that says so means that nothing was sent.
      this.#set({ handed: { tx: null, open: true } });
      step('wallet');
      let tx: unknown;
      try {
        tx = await sendTransfer(p, account, data, gas, price);
      } catch (e) {
        const nothing = isDeclined(e) || isBeforeSending(e);
        if (nothing) this.#settled();
        else this.#set({ handed: { tx: null, open: false } });
        if (life !== this.#life) return;
        if (!nothing) return void this.#set({ send: { state: 'unknown', text: errorText(e) } });
        return isDeclined(e) ? stop('declined') : isBusy(e) ? stop('pending') : stop('wallet', errorText(e));
      }
      const named = typeof tx === 'string' && /^0x[0-9a-f]{64}$/i.test(tx) ? (tx.toLowerCase() as Hex) : null;
      this.#set({ handed: { tx: named, open: false } });
      if (life !== this.#life) return; // the transfer of an account that is no longer here: the link, and no amounts
      if (!named) return void this.#set({ send: { state: 'unknown', text: 'the wallet named no transaction' } });
      this.#sent = { to, amount, tx: named, from: account, before };
      this.#set({ read: { state: 'no' } }); // the number from before
      await this.#follow();
    } catch (e) {
      if (e === STALE || life !== this.#life) return;
      // Once the wallet has it, no mistake of this page may end in "nothing was sent".
      if (this.#s.handed) this.#set({ send: { state: 'unknown', text: null } });
      else stop('wallet', errorText(e));
    } finally {
      this.#over(job);
    }
  };
  #settled(): void {
    this.#mark(false);
    this.#set({ handed: null });
  }
  /** Looks again for a transfer that was not final, or whose amounts could not be read. Sends nothing. */
  look = async (): Promise<void> => {
    if (this.#job || !this.#sent) return;
    const job = (this.#job = Symbol('look'));
    try {
      await this.#follow(true);
    } finally {
      this.#over(job);
    }
  };
  /** The visitor has looked into the wallet. The balance is read again before anything can be sent. */
  looked = (): void => {
    if (!this.#s.handed || this.#s.handed.open || this.#job) return;
    this.#sent = null;
    this.#settled();
    this.#set({ read: { state: 'no' }, send: { state: 'no' }, note: null });
  };

  /** From the transaction to what it moved. `clicked`: the visitor asked for it, so the wallet may be asked for a new right to read. */
  async #follow(clicked = false): Promise<void> {
    const sent = this.#sent!;
    const { to, amount, tx, from, before } = sent;
    const life = this.#life;
    const about = { to, amount, tx };
    const mine = () => life === this.#life && this.#sent === sent;
    this.#set({ send: { state: 'mining', slow: false, ...about } });
    let until = Date.now() + MINE_MS / this.#speed;
    const later = async (): Promise<boolean> => {
      if (Date.now() > until) return false;
      await this.#wait(3_000);
      return true;
    };
    let r: Awaited<ReturnType<DeskReader['receipt']>>;
    for (;;) {
      r = await this.#d.chain.receipt(tx).catch(() => null);
      if (!mine()) return;
      if (r?.final) break;
      const again = await later();
      if (!mine()) return;
      if (!again) return this.#set({ send: { state: 'mining', slow: true, ...about } });
    }
    if (!r.ok) {
      this.#sent = null;
      this.#settled();
      return this.#set({ send: { state: 'reverted', tx } });
    }
    // Final, and no word yet about the amount.
    this.#set({ send: { state: 'reading', ...about } });
    until = Date.now() + READ_MS / this.#speed;
    if (clicked && this.#holder) {
      // Whatever comes of it shows below.
      const holder = this.#holder;
      await this.#asking(() => holder.permit(), (asks) => this.#set({ send: { state: 'reading', ...about, ...(asks ? { sign: true } : {}) } })).catch(() => {});
      if (!mine()) return;
      this.#set({ send: { state: 'reading', ...about } });
      until = Date.now() + READ_MS / this.#speed;
    }
    for (;;) {
      try {
        const [event, ...more] = r.transfers.filter((t) => isAddressEqual(t.from, from) && isAddressEqual(t.to, to));
        if (!event || more.length || !this.#holder) break;
        const now = await this.#d.holder.holding(from, r.block);
        if (!mine()) return;
        if (now.handle === before.handle || now.handle === ZERO_HANDLE) throw new Error('the balance has not changed there');
        const [left, moved] = await within(DECRYPT_MS / this.#speed, this.#holder.decrypt([now.handle, event.amount]));
        if (!mine()) return;
        this.#sent = null;
        this.#settled();
        return this.#set({
          read: { state: 'ok', value: left!, handle: now.handle, wei: now.wei, at: Date.now() },
          send: { state: 'read', ...about, moved: moved!, left: left!, cost: r.cost, also: before.value - moved! !== left },
        });
      } catch (e) {
        if (!mine()) return;
        if (isRefusal(e) || isLapsed(e)) break;
        const again = await later();
        if (!mine()) return;
        if (!again) break;
      }
    }
    this.#set({ send: { state: 'unread', ...about } });
  }
}
function isLapsed(e: unknown): boolean {
  return root(e) === LAPSED;
}
/** The error at the bottom: what the wallet itself said. */
function root(e: unknown): unknown {
  let x = e;
  while ((x as { cause?: unknown } | null)?.cause) x = (x as { cause: unknown }).cause;
  return x;
}
