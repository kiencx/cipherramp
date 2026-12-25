// Zama's testnet as cr-api sees it. When an encryption fails no reservation can be made, and when a new lock cannot be
// decrypted no reservation can be completed, so new runs wait until that works again. Trying costs nothing on chain.
import type { Address, Hex } from 'viem';
import type { Fhe } from '../bsc/fhe.ts';

const RETRY_MS = 30_000;
/** Right after a transaction the network may not have a value yet; decryptions that fail for this long are an outage. */
const UNREADABLE_MS = 45_000;
/** The lock of an order is over by then; its value may never be read, and the desk must not stay closed for that. */
const GIVE_UP_MS = 30 * 60_000;
/** How many values are remembered. */
const KEEP = 500;

export class WatchedFhe implements Fhe {
  readonly #fhe: Fhe;
  readonly #desk: Address;
  /** Null: no encryption was made yet. */
  #works: boolean | null = null;
  #triedAt = 0;
  #trying = false;
  /** When each value was first asked for. An older one that is read says nothing about new ones: on 24 December 2026
   *  Zama's testnet read old values at once, and new ones not at all or after 12 minutes. */
  readonly #seen = new Map<Hex, number>();
  /** The value first asked for last, the only one whose fate counts. */
  #newest: { handle: Hex; contract: Address; first: number; triedAt: number } | null = null;
  /** Since when the newest value waits. Null: it was read. */
  #since: number | null = null;
  /** The newest value was read later than a run can wait, or was given up. */
  #late = false;
  #reading = false;
  constructor(fhe: Fhe, desk: Address) {
    this.#fhe = fhe;
    this.#desk = desk;
  }
  get works(): boolean {
    return this.#works === true;
  }
  get reads(): boolean {
    return this.#since === null || Date.now() - this.#since < UNREADABLE_MS;
  }
  /** Nobody knows whether new values are read in time; only a new lock shows it, so one run at a time may try. */
  get trial(): boolean {
    return this.#late;
  }
  async encrypt(value: bigint, contract: Address) {
    this.#triedAt = Date.now();
    try {
      const r = await this.#fhe.encrypt(value, contract);
      this.#works = true;
      return r;
    } catch (e) {
      this.#works = false;
      throw e;
    }
  }
  async decrypt(handle: Hex, contract: Address) {
    const began = Date.now();
    const first = this.#seen.get(handle) ?? began;
    if (!this.#seen.has(handle)) {
      if (this.#seen.size >= KEEP) this.#seen.delete(this.#seen.keys().next().value!);
      this.#seen.set(handle, first);
      if (!this.#newest || first >= this.#newest.first) this.#newest = { handle, contract, first, triedAt: began };
    }
    const newest = () => (this.#newest?.handle === handle ? this.#newest : null);
    try {
      const v = await this.#fhe.decrypt(handle, contract);
      if (newest()) {
        this.#late = Date.now() - first >= UNREADABLE_MS;
        this.#since = null;
      }
      return v;
    } catch (e) {
      const n = newest();
      if (n) {
        n.triedAt = Date.now();
        if (n.triedAt - first < GIVE_UP_MS) this.#since ??= first;
        else [this.#since, this.#late] = [null, true];
      }
      throw e;
    }
  }
  close = () => this.#fhe.close();
  /** Tries now and then while it does not work. The first try also loads Zama's key, which takes the longest. */
  async probe(): Promise<void> {
    await Promise.all([this.#probeWrite(), this.#probeRead()]);
  }
  async #probeRead(): Promise<void> {
    const n = this.#newest;
    if (!n || this.reads || this.#reading || Date.now() - n.triedAt < RETRY_MS) return;
    this.#reading = true;
    await this.decrypt(n.handle, n.contract).catch(() => {});
    this.#reading = false;
  }
  async #probeWrite(): Promise<void> {
    if (this.works || this.#trying || (this.#works === false && Date.now() - this.#triedAt < RETRY_MS)) return;
    this.#trying = true;
    await this.encrypt(1n, this.#desk).catch(() => {});
    this.#trying = false;
  }
}
