import { describe, expect, it } from 'vitest';
import { renderEvidence } from '../../src/core/evidence.ts';
import { CASES, STEP_OF_EVENT, type Step, Timings } from '../../src/core/timings.ts';
import { bench } from '../support/bench.ts';

/** What scripts/g1.ts marks itself. */
const BY_SCRIPT: Step[] = ['quote signed', 'lock decrypted by the taker', 'payment broadcast', 'payment first seen by the desk', 'minConf reached', 'receipt decrypted by the desk', 'balance decrypted by the recipient'];

describe('step times of a run (DESIGN section 12, item 5)', () => {
  it('the events of the desk give every step the script does not mark itself, in order', async () => {
    const b = await bench();
    const q = await b.reserved();
    b.zcash.add([{ memo: q.memo }], b.zcash.tip + 1);
    await b.blocks(3);
    await b.ticks();
    const t = new Timings(0);
    b.events.filter((e) => e.orderId === q.orderId).forEach((e, i) => t.markEvent(e.event, i + 1));
    expect(t.list().map((x) => x.step)).toEqual(Object.values(STEP_OF_EVENT));
    expect(t.missing('e4')).toEqual(BY_SCRIPT);
    for (const s of BY_SCRIPT) t.mark(s, 1);
    expect(t.missing('e4')).toEqual([]);
    expect(t.missing('e1')).toEqual(['recipient spent from its own balance']);
    expect(t.missing('e5')).toEqual(['short payment broadcast']);
  });

  it('misses every step of every case that was not marked', () => {
    for (const name of CASES) {
      const all = new Timings().missing(name);
      expect(all).toEqual(expect.arrayContaining(['quote signed', 'payout encrypted', 'reservation mined', 'lock decrypted by the taker']));
      for (const left of all) {
        const t = new Timings();
        for (const s of all) if (s !== left) t.mark(s);
        expect(t.missing(name)).toEqual([left]);
      }
    }
  });

  it('keeps the first time of a step, and the file takes the list', () => {
    const t = new Timings(100);
    t.mark('reservation mined', 150);
    t.mark('quote signed', 90);
    t.mark('reservation mined', 400);
    t.markEvent('payment', 1);
    expect(t.list()).toEqual([{ step: 'quote signed', ms: 0 }, { step: 'reservation mined', ms: 50 }]);
    const every = new Timings();
    for (const name of CASES) for (const s of every.missing(name)) every.mark(s);
    expect(JSON.parse(renderEvidence({ timings: every.list() }, [])).timings).toHaveLength(every.list().length);
  });
});
