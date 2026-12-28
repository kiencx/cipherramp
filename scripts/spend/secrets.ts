// Every key of a run is entered here as soon as it exists. Nothing goes to the screen or into a file without being
// searched for all of them.
import type { Hex } from 'viem';

export class Secrets {
  readonly #known = new Set<string>();
  add(...keys: (Hex | string | null | undefined)[]): void {
    for (const k of keys) {
      if (!k) continue;
      const x = k.replace(/^0x/i, '').toLowerCase();
      if (!/^[0-9a-f]{64}$/.test(x)) throw new Error('a secret of an unknown form');
      this.#known.add(x);
    }
  }
  get size(): number {
    return this.#known.size;
  }
  isIn(text: string): boolean {
    const low = text.toLowerCase();
    return [...this.#known].some((k) => low.includes(k) || low.includes(BigInt(`0x${k}`).toString()) || text.includes(Buffer.from(k, 'hex').toString('base64').replace(/=+$/, '')));
  }
  /** The text, or a note in its place. */
  clean(text: string): string {
    return this.isIn(text) ? '(a line that held a key; not shown)' : text;
  }
}
