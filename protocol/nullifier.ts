// Payment commitment: docs/DESIGN.md section 7.
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { type Address, concat, concatBytes, encodeAbiParameters, type Hex, hexToBytes, keccak256, numberToHex, toBytes, toHex } from 'viem';
import { CHAIN_ID } from './constants.ts';

export const POOLS = { sapling: 1, orchard: 2, ironwood: 3 } as const;
export type Pool = keyof typeof POOLS;
export const isShieldedPool = (p: string): p is Pool => Object.hasOwn(POOLS, p);

/** One received note. `txid` is 64 hex characters in the order explorers print, without 0x. */
export interface NoteId {
  txid: string;
  pool: Pool;
  index: number;
}
/** What the taker is given after settlement; it reveals this one payment only. */
export interface Opening extends NoteId {
  payKey: Hex;
}

const TAG = keccak256(toBytes('cipherramp/nullifier/v1'));

export function paymentId(n: NoteId): Hex {
  if (!/^[0-9a-f]{64}$/.test(n.txid)) throw new Error('txid must be 64 lowercase hex characters');
  return concat([`0x${n.txid}`, numberToHex(POOLS[n.pool], { size: 1 }), numberToHex(n.index, { size: 4 })]);
}

export function paymentKey(deskKey: Uint8Array, n: NoteId): Hex {
  if (deskKey.length !== 32) throw new Error('the desk key must be 32 bytes');
  return toHex(hmac(sha256, deskKey, concatBytes([toBytes('cipherramp/pay/v1'), hexToBytes(paymentId(n))])));
}

export const nullifierOf = (desk: Address, o: Opening): Hex =>
  keccak256(
    encodeAbiParameters(
      [
        { type: 'bytes32' },
        { type: 'uint256' },
        { type: 'address' },
        { type: 'bytes32' },
        { type: 'uint8' },
        { type: 'uint32' },
        { type: 'bytes32' },
      ],
      [TAG, BigInt(CHAIN_ID), desk, `0x${o.txid}`, POOLS[o.pool], o.index, o.payKey],
    ),
  );

/** Ties between notes go to the smallest (txid, pool, index) in byte order (section 9.3). */
export const compareNotes = (a: NoteId, b: NoteId): number => {
  const [x, y] = [paymentId(a), paymentId(b)]; // lower case hex of one length sorts like the bytes
  return x < y ? -1 : x > y ? 1 : 0;
};
