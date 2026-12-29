// A private receipt: one link that lets whoever has it read what one order paid. docs/DESIGN-G2.md 4.4.
// The contract lets an order's checker key decrypt that order's two amounts and nothing else, and every order has a key of
// its own. So the link needs no server, wallet, signature of the payer or gas: it carries that key behind the "#", which
// a browser does not send to a server.
import type { Address, Hex } from 'viem';
import { isAddressEqual } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { ZERO_HANDLE } from '@cipherramp/protocol/constants';
import type { DeskReader } from './chain';
import { DESK } from './config';
import { isRefusal, type OpenReader } from './fhe';
import { errorText } from './format';
import { inTime } from './recorded';

export interface Shared {
  orderId: Hex;
  settleTx: Hex;
  /** The checker key of this one order. */
  key: Hex;
}
const FORM = /^#1\.([0-9a-f]{64})\.([0-9a-f]{64})\.([0-9a-f]{64})$/i;
/** Hex and full stops only: chat programs cut other characters off the end of a link, or take them for italics. */
export const receiptHash = (s: Shared): string => `#1.${[s.orderId, s.settleTx, s.key].map((x) => x.slice(2).toLowerCase()).join('.')}`;
export const receiptLink = (origin: string, s: Shared): string => `${origin}/receipt${receiptHash(s)}`;
/** `none`: this is no receipt link, as with "#main". `broken`: it was one, and a part is missing or changed. */
export function fromHash(hash: string): Shared | 'none' | 'broken' {
  if (!/^#\d+\./.test(hash)) return 'none';
  const m = FORM.exec(hash);
  if (!m) return 'broken';
  const [orderId, settleTx, key] = m.slice(1).map((x) => `0x${x.toLowerCase()}` as Hex) as [Hex, Hex, Hex];
  return { orderId, settleTx, key };
}

/** What everybody can read of the order, link or not. */
export interface PublicSide {
  to: Address;
  checker: Address;
  /** The amount as the chain has it: a ciphertext. */
  handle: Hex;
  /** Null when no public server shows the transaction now. The order itself does not depend on it. */
  release: { block: bigint; at: number | null; gas: bigint } | null;
}
export type Reading =
  | { state: 'chain'; seen: null }
  | { state: 'zama'; seen: PublicSide }
  | { state: 'ok'; seen: PublicSide; amount: bigint }
  /** `wrong`: the link is not what it looks like. `unavailable`: nobody answered, or not yet. */
  | { state: 'wrong' | 'unavailable'; seen: PublicSide | null; why: string };
export interface ShareDeps {
  chain: Pick<DeskReader, 'order' | 'receipt' | 'minedAt'>;
  open: OpenReader;
}
class Wrong extends Error {}

/** Reads the order from the chain and its amount through Zama, and believes nothing of the link but the key. */
export async function readShared(s: Shared, d: ShareDeps, say: (r: Reading) => void): Promise<void> {
  let seen: PublicSide | null = null;
  let over = false;
  const tell = (r: Reading) => void (over || say(r));
  const work = async (): Promise<bigint> => {
    let checker: Address;
    try {
      checker = privateKeyToAccount(s.key).address;
    } catch {
      throw new Wrong('the key in it is not a key');
    }
    const [o, r] = await Promise.all([d.chain.order(s.orderId, true), d.chain.receipt(s.settleTx).catch(() => null)]);
    if (r && !(r.ok && r.settled?.orderId.toLowerCase() === s.orderId)) throw new Wrong('the transaction in it did not release this order');
    // Another server than the one with the receipt may answer, and be behind it.
    if (r && o.asOf !== undefined && o.asOf < r.block) throw new Error('a public server of BNB Chain is behind');
    if (o.status === 'None') throw new Wrong('the desk’s contract has no such order');
    if (!isAddressEqual(o.checker, checker)) throw new Wrong('the key in it belongs to another order');
    if (o.status === 'Expired') throw new Wrong('this order ended without a release, so nobody received anything for it');
    if (o.status !== 'Settled' || o.paid === ZERO_HANDLE) throw new Error('the order is not released yet');
    const at = r && (await d.chain.minedAt(r.block).catch(() => null));
    seen = { to: o.recipient, checker, handle: o.paid, release: r && { block: r.block, at, gas: r.dripFailed ? 0n : o.drip } };
    tell({ state: 'zama', seen });
    try {
      return await (await d.open(s.key)).decrypt(o.paid, DESK);
    } catch (e) {
      if (isRefusal(e)) throw new Wrong('the key in it may not read this amount');
      throw e;
    }
  };
  tell({ state: 'chain', seen });
  try {
    const amount = await inTime(work());
    tell({ state: 'ok', seen: seen!, amount });
  } catch (e) {
    tell({ state: e instanceof Wrong ? 'wrong' : 'unavailable', seen, why: errorText(e) });
  }
  over = true;
}
