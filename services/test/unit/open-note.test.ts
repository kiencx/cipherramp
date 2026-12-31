// openNote.ts against the official test vectors of Zcash, and against the one live payment whose viewing key we publish.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { chacha20poly1305 } from '@noble/ciphers/chacha';
import { describe, expect, it } from 'vitest';
import { type Action, openAction, outgoingKey, readTransaction, receiverOf } from '../../src/zcash/openNote.ts';

const fixture = (name: string) => JSON.parse(readFileSync(join(import.meta.dirname, '../fixtures', name), 'utf8'));
const hex = (s: string) => Uint8Array.from(Buffer.from(s, 'hex'));
const toHex = (b: Uint8Array) => Buffer.from(b).toString('hex');
const { vectors } = fixture('orchard-notes.json') as { vectors: Record<string, string>[] };
const actionOf = (v: Record<string, string>): Action => ({
  cv: hex(v.cv!), nullifier: hex(v.nullifier!), rk: new Uint8Array(32), cmx: hex(v.cmx!), epk: hex(v.epk!), enc: hex(v.enc!), out: hex(v.out!),
});

describe('the official test vectors', () => {
  it.each(vectors.map((v, i) => [i, v] as const))('%i: amount and receiver, and the commitment is the one of the vector', (_, v) => {
    const o = openAction(actionOf(v), hex(v.ovk!), 2)!;
    expect(String(o.zat)).toBe(v.zat);
    expect(toHex(o.receiver)).toBe(v.receiver);
    expect(o.memo).toBeNull(); // random bytes, the first of them 0xFF
  });
  it('another key opens nothing', () => expect(openAction(actionOf(vectors[0]!), hex(vectors[1]!.ovk!), 2)).toBeNull());
  it('a note of the other pool is refused', () => expect(() => openAction(actionOf(vectors[0]!), hex(vectors[0]!.ovk!), 3)).toThrow('another kind'));

  /** What a payer could do who wants to be believed: encrypt something else than what the transaction is committed to. */
  const rewritten = (change: (note: Uint8Array) => void) => {
    const v = vectors[0]!;
    const box = () => chacha20poly1305(hex(v.kEnc!), new Uint8Array(12));
    const note = box().decrypt(hex(v.enc!));
    change(note);
    return () => openAction({ ...actionOf(v), enc: box().encrypt(note) }, hex(v.ovk!), 2);
  };
  it('the same note, encrypted again, opens', () => expect(String(rewritten(() => {})()!.zat)).toBe(vectors[0]!.zat));
  it('another amount than the committed one is found out', () => expect(rewritten((n) => (n[12]! ^= 1))).toThrow('committed to another amount'));
  it('another address or another seed is found out', () => {
    expect(rewritten((n) => (n[1]! ^= 1))).toThrow('does not follow from the note');
    expect(rewritten((n) => (n[20]! ^= 1))).toThrow('does not follow from the note');
  });
  it('the memo is not committed to by the note; the transaction id is what holds it', () => expect(rewritten((n) => n.set([65, 0], 52))()!.zat).toBeTypeOf('bigint'));
});

describe('the live payment', () => {
  const { receipt, answers } = fixture('verify-open.json') as { receipt: Record<string, any>; answers: Record<string, string> }; // eslint-disable-line -- test data
  const raw = hex(Object.entries(answers).find(([k]) => k.startsWith('["rawTx"'))![1]);
  const { zcashViewingKey } = receipt.publicOnPurpose as { zcashViewingKey: string };

  it('the id is computed from the bytes, and every byte of the payment is in it', () => {
    const { txid, actions } = readTransaction(raw);
    expect(txid).toBe(receipt.payment.txid);
    const at = Buffer.from(raw).indexOf(actions[receipt.payment.index]!.enc);
    for (const i of [at, at + 60, at + 579, at + 580, at - 1, at - 33]) {
      const other = raw.slice();
      other[i]! ^= 1;
      expect(readTransaction(other).txid).not.toBe(txid);
    }
  });
  it('opens with the published key, and only the payment does', () => {
    const { actions } = readTransaction(raw);
    const opened = actions.map((a) => openAction(a, outgoingKey(zcashViewingKey)));
    expect(opened.map((o) => o !== null)).toEqual(actions.map((_, i) => i === receipt.payment.index));
    expect(opened[receipt.payment.index]).toEqual({ zat: BigInt(receipt.quote.zatoshi), memo: receipt.quote.memo, receiver: receiverOf(receipt.quote.payTo) });
  });
  it('bytes that are no such transaction are refused', () => {
    expect(() => readTransaction(raw.slice(0, -1))).toThrow('end too early');
    expect(() => readTransaction(Uint8Array.from([...raw, 0]))).toThrow('after the end');
    expect(() => readTransaction(new Uint8Array(40))).toThrow('version 6');
    const other = raw.slice();
    other[20] = 1;
    expect(() => readTransaction(other)).toThrow('only in the Ironwood pool');
  });
  it('a damaged address or key is refused, and so is one of another kind', () => {
    const { payTo } = receipt.quote as { payTo: string };
    expect(receiverOf(payTo)).toHaveLength(43);
    const damaged = `${payTo.slice(0, 20)}${payTo[20] === 'q' ? 'p' : 'q'}${payTo.slice(21)}`;
    expect(() => receiverOf(damaged)).toThrow();
    expect(() => receiverOf(zcashViewingKey)).toThrow('not a unified address');
    expect(() => outgoingKey(payTo)).toThrow('not a unified viewing key');
  });
});
