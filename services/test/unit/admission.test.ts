// H7, the arithmetic: DESIGN-G2 section 7.2.
import { describe, expect, it } from 'vitest';
import { type Bucket, inWindow, type Level, levelAt, planFor, putBack, readyAt, startEstimate, take, UNPAID_MIN, visitorNetwork, WINDOW_MIN } from '../../src/api/admission.ts';

const MIN = 60_000;
describe('the plan follows the limit of the contract', () => {
  it.each([[20, 7, 14, 4, 30], [12, 6, 20, 1, 60]])('S = %i as the design says', (s, cd, td, co, to) => {
    expect(planFor(s)).toEqual({ demo: { capacity: cd, everyMs: td * MIN }, own: { capacity: co, everyMs: to * MIN } });
  });
  it('never admits more than S orders in any 80 minutes, for every S, however the starts fall', () => {
    for (let s = 0; s <= 200; s++) {
      const p = planFor(s);
      expect(inWindow(p.demo) + inWindow(p.own)).toBeLessThanOrEqual(s);
      expect(p.demo.capacity).toBeGreaterThanOrEqual(s > 0 ? 1 : 0);
      const greedy = (b: Bucket) => {
        // Full at first, and somebody who takes every token in the minute it comes, or saves them up and takes all.
        const at: number[] = [];
        let l: Level = levelAt(b, null, 0);
        for (let m = 0; m <= 400; m++) {
          l = levelAt(b, l, m * MIN);
          if (m % 170 < 5 || m > 200) for (let next = take(l); next; next = take(l)) (at.push(m), (l = next));
        }
        return Math.max(0, ...at.map((from) => at.filter((x) => x >= from && x <= from + WINDOW_MIN).length));
      };
      if (s % 7 === 5 || s < 25) expect(greedy(p.demo) + greedy(p.own)).toBeLessThanOrEqual(s);
    }
  });
  it('holds that limit also when unpaid orders give their tokens back, at the worst moments', () => {
    for (let s = 5; s <= 60; s++) {
      const p = planFor(s);
      const most = (b: Bucket, unpaid: number) => {
        // Visitors who never pay take all there is at minute 0; the tokens come back after `unpaid`. Buyers take everything from `from` on.
        let worst = 0;
        for (let from = 0; from <= UNPAID_MIN + 5; from++) {
          let l: Level = levelAt(b, null, 0);
          let away = 0;
          const paid: number[] = [];
          for (let m = 0; m <= 200; m++) {
            l = levelAt(b, l, m * MIN);
            if (m === unpaid) while (away > 0) (away--, (l = putBack(b, l, away)));
            for (let next = take(l); next && (m === 0 || m >= from); next = take(l)) (l = next, m === 0 && from > 0 ? away++ : paid.push(m));
          }
          worst = Math.max(worst, ...paid.map((a) => paid.filter((x) => x >= a && x <= a + WINDOW_MIN).length));
        }
        return worst;
      };
      for (const unpaid of [1, 15, UNPAID_MIN]) expect(most(p.own, unpaid) + inWindow(p.demo)).toBeLessThanOrEqual(s);
    }
  });
  it('holds it when the places are never empty: each unpaid order is followed by another, for hours, and then come buyers', () => {
    for (let s = 5; s <= 40; s++) {
      const p = planFor(s);
      let worst = 0;
      for (const unpaid of [5, 11, 16, UNPAID_MIN]) for (const step of [1, 3, 4, 7]) for (let turn = 20; turn < 220; turn += 7) {
        let l: Level = levelAt(p.own, null, 0);
        const out: number[] = []; // when they give their tokens back
        const paid: number[] = [];
        for (let m = 0; m < turn + 110; m++) {
          l = levelAt(p.own, l, m * MIN);
          while (out[0] !== undefined && out[0] <= m) (out.shift(), (l = putBack(p.own, l, out.length)));
          // Lookers come one by one and hold four places at most; from `turn` on buyers take everything.
          const next = m >= turn || (m % step === 0 && out.length < 4) ? take(l) : null;
          if (m < turn && next) (l = next, out.push(m + unpaid));
          if (m >= turn) for (let n = next; n; n = take(l)) (l = n, paid.push(m));
        }
        worst = Math.max(worst, ...paid.map((a) => paid.filter((x) => x >= a && x <= a + WINDOW_MIN).length));
      }
      expect(worst + inWindow(p.demo)).toBeLessThanOrEqual(s);
    }
  });
  it('a token that comes back never fills the bucket beyond its brim, less the tokens that are out', () => {
    const b: Bucket = { capacity: 4, everyMs: 30 * MIN };
    expect(putBack(b, { tokens: 1.5, at: 7 }, 0)).toEqual({ tokens: 2.5, at: 7 });
    expect(putBack(b, { tokens: 3.4, at: 7 }, 0).tokens).toBe(4);
    expect([putBack(b, { tokens: 1.9, at: 7 }, 2).tokens, putBack(b, { tokens: 0.2, at: 7 }, 5).tokens]).toEqual([2, 0]);
  });
  it('odd limits', () => {
    expect(planFor(0)).toMatchObject({ demo: { capacity: 0 }, own: { capacity: 0 } });
    expect(planFor(1)).toMatchObject({ demo: { capacity: 1, everyMs: 81 * MIN }, own: { capacity: 0 } });
    expect(planFor(-3).demo.capacity).toBe(0);
  });
});

describe('the bucket', () => {
  const b: Bucket = { capacity: 3, everyMs: 10 * MIN };
  it('is full at first, empties, and gets one token after the other', () => {
    let l = levelAt(b, null, 0);
    for (let i = 0; i < 3; i++) l = take(l)!;
    expect(take(l)).toBeNull();
    expect([readyAt(b, l), readyAt(b, l, 2)]).toEqual([10 * MIN, 20 * MIN]);
    expect(take(levelAt(b, l, 10 * MIN - 1))).toBeNull();
    expect(take(levelAt(b, l, 10 * MIN))).not.toBeNull();
    expect(levelAt(b, l, 1000 * MIN).tokens).toBe(3);
  });
  it('gives a token exactly when it was announced, also after many looks in between', () => {
    let l = take(take(take(levelAt(b, null, 0))!)!)!;
    for (let t = 0; t < 10 * MIN; t += 7) l = levelAt(b, l, t);
    expect(take(levelAt(b, l, 10 * MIN))).not.toBeNull();
  });
  it('a clock that goes back gives nothing away, and a lower limit counts at once', () => {
    const empty = { tokens: 0, at: 100 * MIN };
    expect(levelAt(b, empty, 10 * MIN)).toEqual(empty);
    expect(levelAt(b, levelAt(b, empty, 10 * MIN), 100 * MIN).tokens).toBe(0);
    expect(levelAt({ ...b, capacity: 1 }, { tokens: 3, at: 0 }, 0).tokens).toBe(1);
    expect(readyAt({ capacity: 0, everyMs: 1 }, empty)).toBeNull();
  });
});

describe('the estimate for a waiting visitor: the later of token and place, in half minutes', () => {
  const b: Bucket = { capacity: 10, everyMs: 12 * MIN };
  const full = { tokens: 10, at: 0 };
  it.each([
    ['a place and a token', full, [], 1, 0], ['three run, the first began 100 s ago', full, [-100_000, -10_000, 0], 1, 60_000], ['second in line', full, [-100_000, -10_000, 0], 2, 150_000],
    ['no token', { tokens: 0, at: 0 }, [], 1, 12 * MIN], ['no token, third in line', { tokens: 0.5, at: 0 }, [], 3, 30 * MIN], ['a run that takes longer than expected', full, [-900_000, 0, 0], 1, 0],
  ] as const)('%s', (_, level, running, position, wait) => {
    expect(startEstimate(b, level, running, 3, position, 0)).toBe(wait);
  });
});

it('what one visitor is', () => {
  expect(['1.2.3.4', '::ffff:1.2.3.4', '2001:db8:1:2:3:4:5:6', '2001:db8:1:2::9', '2001:0DB8:0001:0002::', '2001:db8:1:3::1', '::1', '', 'x', '1.2.3.400', "1.2.3.4', '"].map(visitorNetwork)).toEqual([
    '1.2.3.4', '1.2.3.4', '2001:db8:1:2::/64', '2001:db8:1:2::/64', '2001:db8:1:2::/64', '2001:db8:1:3::/64', '0:0:0:0::/64', 'unknown', 'unknown', 'unknown', 'unknown',
  ]);
});
