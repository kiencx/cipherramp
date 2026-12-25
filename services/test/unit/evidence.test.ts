import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { renderEvidence } from '../../src/core/evidence.ts';
import { listExceptions } from '../../src/desk/exceptions.ts';
import { bench } from '../support/bench.ts';
import { DESK } from '../support/fakes.ts';

const key = randomBytes(32);
const hex = key.toString('hex');
const good = () => ({
  schema: 'cipherramp/evidence/1', case: 'e1', simulated: true, simulatedParts: [{ part: 'BNB Chain' }], chainId: 97, desk: DESK,
  reserve: { tx: `0x${'ab'.repeat(32)}`, block: 5n, gasUsed: '700000' }, lock: { handle: `0x${'cd'.repeat(32)}`, value: 124_200n },
  timings: [{ step: 'quote signed', ms: 12 }], assertions: [{ id: 'a', ok: true, detail: 'fine' }],
});

describe('T-W22 evidence', () => {
  it('writes the named fields, amounts as text', () => {
    expect(JSON.parse(renderEvidence(good(), [key]))).toEqual({
      ...good(), reserve: { ...good().reserve, block: '5' }, lock: { ...good().lock, value: '124200' },
    });
  });

  it('drops every field it does not know, at any depth', () => {
    const planted = {
      ...good(), deskKey: `0x${hex}`, seed: 'abandon '.repeat(24), env: { KEY: hex }, reserve: { ...good().reserve, privateKey: `0x${hex}` },
      timings: [{ step: 'quote signed', ms: 12, raw: hex }], lock: { ...good().lock, payKey: `0x${hex}` }, __proto__x: hex,
    };
    const text = renderEvidence(planted, []);
    expect(JSON.parse(text)).toEqual(JSON.parse(renderEvidence(good(), [])));
    expect(text).not.toContain(hex);
    expect(text).not.toContain('abandon');
  });

  it('refuses a known field with another shape, without repeating the value', () => {
    for (const bad of [{ desk: `0x${hex}` }, { case: `uview1${hex}\n` }, { chainId: hex }, { timings: hex }, { lock: { value: hex } }, { reserve: { tx: hex } }]) {
      let message = '';
      try {
        renderEvidence({ ...good(), ...bad }, []);
      } catch (e) {
        message = (e as Error).message;
      }
      expect(message).toMatch(/expected form|not a list/);
      expect(message).not.toContain(hex);
    }
    expect(() => renderEvidence({ ...good(), case: `key ${hex}` }, [])).toThrow('expected form');
  });

  it('refuses a secret of this run even where a hash is expected', () => {
    for (const secret of [key, hex, `0x${hex.toUpperCase()}`]) {
      expect(() => renderEvidence({ ...good(), quoteDigest: `0x${hex}` }, [secret])).toThrow('a secret of this run');
    }
    expect(() => renderEvidence({ ...good(), case: 'uviewtest1abc' }, [])).toThrow('viewing or spending key');
    expect(() => renderEvidence(good(), ['0x12'])).toThrow('too short');
  });
});

describe('exceptions command', () => {
  it('lists what a person must look at and nothing else', async () => {
    const b = await bench();
    const paid = await b.reserved();
    const short = await b.reserved();
    const early = await b.quoted();
    b.zcash.add([{ memo: paid.memo }], b.zcash.tip + 1);
    b.zcash.add([{ memo: paid.memo }], b.zcash.tip);
    b.zcash.add([{ memo: short.memo, zat: 5 }], b.zcash.tip);
    b.zcash.add([{ memo: early.memo }], b.zcash.tip);
    b.zcash.add([{ memo: null }], b.zcash.tip);
    await b.blocks(4);
    await b.ticks();
    expect(listExceptions(b.db).map((r) => r.class).sort()).toEqual(['BEFORE_RESERVE', 'DUPLICATE', 'SHORT', 'UNMATCHED']);
  });
});
