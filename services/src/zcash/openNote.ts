// Opens a shielded payment with the viewing key of the wallet that made it: how much it was, for whom, and its memo.
// Written after the Zcash protocol specification (4.7.3, 4.20.3, 5.4.1.9, 5.4.8.4), ZIP 316, and ZIP 2005 for the notes of
// the Ironwood pool; compared with the sources of the crates orchard 0.17.0, sinsemilla 0.2.1 and pasta_curves 0.6.0.
//
// It does not stop at decrypting. The one who pays writes what is encrypted, and could write anything. What the network
// has accepted is the note commitment, so it is computed again from the opened values and must be the one in the transaction.
import { chacha20poly1305 } from '@noble/ciphers/chacha';
import { mapToCurveSimpleSWU } from '@noble/curves/abstract/weierstrass';
import { pallas } from '@noble/curves/misc';
import { blake2b } from '@noble/hashes/blake2.js';
import { bech32m } from '@scure/base';

type Bytes = Uint8Array;
type Point = InstanceType<typeof pallas.ProjectivePoint>;
const { Fp, n: ORDER } = pallas.CURVE;
const P = Fp.ORDER;

const ascii = (s: string): Bytes => new TextEncoder().encode(s);
const join = (...parts: (Bytes | number[])[]): Bytes => Uint8Array.from(parts.flatMap((p) => [...p]));
const equal = (a: Bytes, b: Bytes) => a.length === b.length && a.every((x, i) => x === b[i]);
const fromLE = (b: Bytes): bigint => b.reduceRight((n, x) => (n << 8n) | BigInt(x), 0n);
const toLE = (n: bigint, length = 32): Bytes => Uint8Array.from({ length }, (_, i) => Number((n >> BigInt(8 * i)) & 0xffn));
const hash = (dkLen: number, personalization: Bytes | string, ...parts: (Bytes | number[])[]): Bytes =>
  blake2b(join(...parts), { dkLen, personalization: typeof personalization === 'string' ? ascii(personalization) : personalization });
const expand = (key: Bytes, ...parts: (Bytes | number[])[]): bigint => fromLE(hash(64, 'Zcash_ExpandSeed', key, ...parts));

// --- The curve

const encode = (p: Point): Bytes => {
  const { x, y } = p.toAffine();
  return toLE(x | ((y & 1n) << 255n));
};
function decode(b: Bytes): Point {
  const n = fromLE(b);
  const x = n & ((1n << 255n) - 1n);
  if (x >= P) throw new Error('not a point of the curve');
  const root = Fp.sqrt(Fp.add(Fp.mul(Fp.sqr(x), x), 5n)); // throws when there is none
  return pallas.ProjectivePoint.fromAffine({ x, y: (root & 1n) === n >> 255n ? root : Fp.neg(root) });
}

/** iso-Pallas, onto which a hash is mapped first, and the map from there to Pallas (pasta_curves, src/curves.rs). */
const swu = mapToCurveSimpleSWU(Fp, {
  A: 0x18354a2eb0ea8c9c49be2d7258370742b74134581a27a59f92bb4b0b657a014bn, B: 1265n, Z: Fp.create(-13n),
});
const ISO = [
  0x0e38e38e38e38e38e38e38e38e38e38e4081775473d8375b775f6034aaaaaaabn, 0x3509afd51872d88e267c7ffa51cf412a0f93b82ee4b994958cf863b02814fb76n,
  0x17329b9ec525375398c7d7ac3d98fd13380af066cfeb6d690eb64faef37ea4f7n, 0x1c71c71c71c71c71c71c71c71c71c71c8102eea8e7b06eb6eebec06955555580n,
  0x1d572e7ddc099cff5a607fcce0494a799c434ac1c96b6980c47f2ab668bcd71fn, 0x325669becaecd5d11d13bf2a7f22b105b4abf9fb9a1fc81c2aa3af1eae5b6604n,
  0x1a12f684bda12f684bda12f684bda12f7642b01ad461bad25ad985b5e38e38e4n, 0x1a84d7ea8c396c47133e3ffd28e7a09507c9dc17725cca4ac67c31d8140a7dbbn,
  0x3fb98ff0d2ddcadd303216cce1db9ff11765e924f745937802e2be87d225b234n, 0x025ed097b425ed097b425ed097b425ed0ac03e8e134eb3e493e53ab371c71c4fn,
  0x0c02c5bcca0e6b7f0790bfb3506defb65941a3a4a97aa1b35a28279b1d1b42aen, 0x17033d3c60c68173573b3d7f7d681310d976bbfabbc5661d4d90ab820b12320an,
  0x40000000000000000000000000000000224698fc094cf91b992d30ecfffffde5n,
] as const;
/** The value of a polynomial at x; the coefficient of the highest power comes first. */
const poly = (x: bigint, ...c: bigint[]): bigint => c.reduce((n, k) => Fp.add(Fp.mul(n, x), k), 0n);
function toPallas(u: bigint): Point {
  const { x, y } = swu(u);
  return pallas.ProjectivePoint.fromAffine({
    x: Fp.div(poly(x, ISO[0], ISO[1], ISO[2], ISO[3]), poly(x, 1n, ISO[4], ISO[5])),
    y: Fp.mul(y, Fp.div(poly(x, ISO[6], ISO[7], ISO[8], ISO[9]), poly(x, 1n, ISO[10], ISO[11], ISO[12]))),
  });
}
/** GroupHash^P of the specification (5.4.9.8). */
export function groupHash(domain: string, message: Bytes): Point {
  const dst = ascii(`${domain}-pallas_XMD:BLAKE2b_SSWU_RO_`);
  const end = [...dst, dst.length];
  const none = new Uint8Array(16);
  const b0 = hash(64, none, new Uint8Array(128), message, [0, 128, 0], end);
  const b1 = hash(64, none, b0, [1], end);
  const b2 = hash(64, none, b0.map((x, i) => x ^ b1[i]!), [2], end);
  const [u, v] = [b1, b2].map((b) => toPallas(Fp.create(fromLE(b.toReversed()))));
  return u!.add(v!);
}

const generators = new Map<number, Point>();
function generator(i: number): Point {
  let g = generators.get(i);
  if (!g) generators.set(i, (g = groupHash('z.cash:SinsemillaS', toLE(BigInt(i), 4))));
  return g;
}
/** SinsemillaCommit (5.4.8.4). `bits`: the message as one number, its first bit the lowest. */
export function sinsemillaCommit(domain: string, bits: bigint, length: number, trapdoor: bigint): Point {
  let acc = groupHash('z.cash:SinsemillaQ', ascii(`${domain}-M`));
  for (let i = 0; i < length; i += 10) acc = acc.add(generator(Number((bits >> BigInt(i)) & 1023n))).add(acc);
  return acc.add(groupHash(`${domain}-r`, new Uint8Array()).multiply(trapdoor));
}

// --- Addresses and viewing keys, ZIP 316

const MARK = { H: 'UA_F4Jumble_H', G: 'UA_F4Jumble_G' };
function unjumble(m: Bytes): Bytes {
  if (m.length < 48) throw new Error('too short for a unified address or key');
  const cut = Math.min(64, m.length >> 1);
  let [left, right] = [m.slice(0, cut), m.slice(cut)];
  const h = (i: number) => (left = left.map((x, k) => x ^ hash(left.length, join(ascii(MARK.H), [i, 0, 0]), right)[k]!));
  const g = (i: number) => {
    const mask = join(...Array.from({ length: Math.ceil(right.length / 64) }, (_, j) => hash(64, join(ascii(MARK.G), [i, j & 255, j >> 8]), left)));
    right = right.map((x, k) => x ^ mask[k]!);
  };
  h(1);
  g(1);
  h(0);
  g(0);
  return join(left, right);
}
/** The Orchard part of a unified address (43 bytes) or viewing key (96 bytes) of Zcash's testnet. Ironwood uses the same. */
function orchardPart(text: string, prefix: 'utest' | 'uviewtest', length: number): Bytes {
  const { prefix: found, words } = bech32m.decode(text as `${string}1${string}`, false);
  if (found !== prefix) throw new Error(`not a ${prefix === 'utest' ? 'unified address' : 'unified viewing key'} of Zcash's testnet`);
  const raw = unjumble(bech32m.fromWords(words));
  const end = raw.length - 16;
  if (!equal(raw.subarray(end), join(ascii(prefix), new Array<number>(16 - prefix.length).fill(0)))) throw new Error('the address or key is damaged');
  const r = reader(raw.subarray(0, end));
  let part: Bytes | undefined;
  while (r.left() > 0) {
    const type = r.count();
    const value = r.take(r.count());
    if (type === 3) part = value;
  }
  if (part?.length !== length) throw new Error('the address or key has no Orchard part');
  return part;
}
/** Diversifier (11 bytes) and transmission key (32). */
export const receiverOf = (address: string): Bytes => orchardPart(address, 'utest', 43);
/** The key a wallet locks a copy of each payment with, for itself (4.2.3). */
export function outgoingKey(viewingKey: string): Bytes {
  const k = orchardPart(viewingKey, 'uviewtest', 96);
  return hash(64, 'Zcash_ExpandSeed', k.subarray(64), [0x82], k.subarray(0, 64)).slice(32);
}

// --- The transaction

function reader(b: Bytes) {
  let at = 0;
  const take = (n: number): Bytes => {
    if (at + n > b.length) throw new Error('the bytes end too early');
    return b.slice(at, (at += n));
  };
  const number = (n: number) => Number(fromLE(take(n)));
  const count = (): number => {
    const n = number(1);
    return n < 253 ? n : number(n === 253 ? 2 : n === 254 ? 4 : 8);
  };
  return { take, number, count, left: () => b.length - at };
}
export interface Action {
  cv: Bytes;
  nullifier: Bytes;
  rk: Bytes;
  cmx: Bytes;
  epk: Bytes;
  enc: Bytes;
  out: Bytes;
}
/**
 * A version 6 transaction from Ironwood to Ironwood, and its id, computed from the bytes (ZIP 244, with the names of
 * version 6). So whoever knows the id need not trust the server that the bytes came from.
 */
export function readTransaction(raw: Bytes): { txid: string; actions: Action[] } {
  const r = reader(raw);
  const header = r.take(20); // version and its group, consensus branch, lock time, last height
  if (fromLE(header.subarray(0, 4)) !== 0x8000_0006n) throw new Error('not a version 6 transaction');
  // Inputs and outputs without a shield, spends and outputs of Sapling, actions of Orchard: this reader knows none of them.
  if (r.take(5).some((n) => n !== 0)) throw new Error('it is not only in the Ironwood pool');
  const actions = Array.from({ length: r.count() }, () => {
    const [cv, nullifier, rk, cmx, epk] = [r.take(32), r.take(32), r.take(32), r.take(32), r.take(32)];
    return { cv, nullifier, rk, cmx, epk, enc: r.take(580), out: r.take(80) };
  });
  const flagsAndBalance = r.take(1 + 8);
  r.take(32); // the anchor, the proof and the signatures are not part of the id
  r.take(r.count());
  r.take(64 * actions.length + 64);
  if (r.left() > 0) throw new Error('there is something after the end of the transaction');
  const all = (name: string, part: (a: Action) => Bytes[]) => hash(32, name, ...actions.flatMap(part));
  const ironwood = hash(32, 'ZTxIdIronwd_H_v6',
    all('ZTxIdIrnActCH_v6', (a) => [a.nullifier, a.cmx, a.epk, a.enc.subarray(0, 52)]),
    all('ZTxIdIrnActMH_v6', (a) => [a.enc.subarray(52, 564)]),
    all('ZTxIdIrnActNH_v6', (a) => [a.cv, a.rk, a.enc.subarray(564), a.out]), flagsAndBalance);
  const id = hash(32, join(ascii('ZcashTxHash_'), header.subarray(8, 12)),
    hash(32, 'ZTxIdHeadersHash', header), hash(32, 'ZTxIdTranspaHash'), hash(32, 'ZTxIdSaplingHash'), hash(32, 'ZTxIdOrchardH_v6'), ironwood);
  return { txid: Buffer.from(id.toReversed()).toString('hex'), actions };
}

// --- The payment

export interface Opened {
  zat: bigint;
  /** Without the zeros at its end. Null when it is not text. */
  memo: string | null;
  /** Diversifier and transmission key of the address that was paid. */
  receiver: Bytes;
}
const unlock = (key: Bytes, box: Bytes): Bytes | null => {
  try {
    return chacha20poly1305(key, new Uint8Array(12)).decrypt(box);
  } catch {
    return null;
  }
};
/** ZIP 302: up to 0xF4 the first byte belongs to UTF-8 text. */
function textOf(memo: Bytes): string | null {
  if (memo[0]! > 0xf4) return null;
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(memo).replace(/\0+$/, '');
  } catch {
    return null;
  }
}
/** The commitment of a note as the transaction carries it. Lead byte 2: Orchard. 3: Ironwood, whose trapdoor is bound to every value (ZIP 2005). */
export function commitment(lead: number, receiver: Bytes, zat: bigint, rho: Bytes, seed: Bytes): Bytes {
  const [gd, pkd] = [encode(groupHash('z.cash:Orchard-gd', receiver.subarray(0, 11))), receiver.subarray(11)];
  const psi = toLE(expand(seed, [9], rho) % P);
  const rcm = (lead === 3 ? expand(seed, [0x0b], gd, pkd, toLE(zat, 8), rho, psi) : expand(seed, [5], rho)) % ORDER;
  const bits = fromLE(join(gd, pkd, toLE(zat, 8))) | (fromLE(rho) << 576n) | (fromLE(psi) << 831n);
  return toLE(sinsemillaCommit('z.cash:Orchard-NoteCommit', bits, 1086, rcm).toAffine().x);
}
/**
 * What this action paid, opened with the outgoing key of the wallet that made it. Null: that wallet did not make it, or
 * it is the wallet's own change. Throws when the opened values are not those the transaction is committed to.
 */
export function openAction(a: Action, ovk: Bytes, lead: 2 | 3 = 3): Opened | null {
  const plain = unlock(hash(32, 'Zcash_Orchardock', ovk, a.cv, a.cmx, a.epk), a.out);
  if (!plain) return null;
  const [pkd, esk] = [plain.subarray(0, 32), fromLE(plain.subarray(32))];
  if (esk === 0n || esk >= ORDER) throw new Error('the key of the payment is no number of the curve');
  const note = unlock(hash(32, 'Zcash_OrchardKDF', encode(decode(pkd).multiply(esk)), a.epk), a.enc);
  if (!note) throw new Error('the payment cannot be decrypted with its own key');
  if (note[0] !== lead) throw new Error('the payment is a note of another kind');
  const [d, zat, seed] = [note.slice(1, 12), fromLE(note.subarray(12, 20)), note.subarray(20, 52)];
  const receiver = join(d, pkd);
  if (expand(seed, [4], a.nullifier) % ORDER !== esk || !equal(encode(groupHash('z.cash:Orchard-gd', d).multiply(esk)), a.epk)) {
    throw new Error('the key of the payment does not follow from the note');
  }
  if (!equal(commitment(lead, receiver, zat, a.nullifier, seed), a.cmx)) throw new Error('the transaction is committed to another amount or receiver');
  return { zat, memo: textOf(note.subarray(52)), receiver };
}
