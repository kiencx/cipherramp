import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { REPO } from '../../services/src/core/config.ts';
import { STEPS } from '../spend/apps.ts';
import { capFor, closer, GIFT, KEEP, limitFor, makePlan, shortOf } from '../spend/plan.ts';
import { restOf } from '../spend/once.ts';

const GWEI = 1_000_000_000n;
const at = (tenths: bigint) => (GWEI * tenths) / 100n; // 10n is 0.1 gwei

describe('the gas of a run', () => {
  it('reckons with the gas that the desk really gives', () => {
    const d = JSON.parse(readFileSync(join(REPO, 'contracts/deployments/97.json'), 'utf8')) as { limits?: { gasDrip: string } };
    expect(d.limits?.gasDrip).toBe(String(GIFT));
  });
  it('adds up what each side pays, at the price of today', () => {
    const p = makePlan('conclave', at(10n));
    const mine = STEPS.conclave.filter((s) => s.by === 'new').reduce((n, s) => n + s.gas, 0n);
    expect(p.new).toEqual({ gas: mine, cost: mine * at(10n), left: GIFT - mine * at(10n) });
    expect(p.new.left >= KEEP).toBe(true);
    expect(p.lines.find((l) => l.id === 'close')!.by).toBe('new');
    expect(p.helper.needs > p.helper.cost).toBe(true);
    expect([p.refused, p.moved]).toEqual([null, null]);
  });
  it('gives closing the vote to the helper, and says so, when less than 5% would be left', () => {
    const p = makePlan('conclave', at(12n));
    expect(p.lines.filter((l) => l.by === 'new').map((l) => l.id)).toEqual(['fund', 'propose', 'vote']);
    expect(p.moved).toMatch(/so the helper closes it/);
    expect(p.refused).toBeNull();
    expect(p.new.left >= KEEP).toBe(true);
  });
  it('refuses when even that is not enough; no gas is added', () => {
    expect(makePlan('conclave', at(13n)).refused).toMatch(/no gas is added/);
    expect(makePlan('veilline', at(10n)).refused).toBeNull();
    expect(makePlan('veilline', at(16n)).refused).toMatch(/no gas is added/);
  });
  it('never plans to leave less than 5% without refusing, at any price', () => {
    for (const app of ['conclave', 'veilline'] as const) for (let t = 10n; t < 120n; t++) {
      const p = makePlan(app, at(t));
      expect(p.new.left >= KEEP || p.refused !== null).toBe(true);
    }
  });
  it('decides who closes with what is really left', () => {
    const close = 167_633n;
    const price = at(10n);
    expect(closer(KEEP + close * price, close, price).by).toBe('new');
    expect(closer(KEEP + close * price - 1n, close, price).by).toBe('helper');
  });
  it('keeps the later steps of the new address in mind before each of them', () => {
    const price = at(10n);
    const rest = restOf('conclave', 'fund');
    expect(rest).toBe(514_145n + 446_491n); // closing is not counted: the helper can do that
    expect(shortOf(KEEP + (581_914n + rest) * price, 581_914n, rest, price)).toBeNull();
    expect(shortOf(KEEP + (581_914n + rest) * price - 1n, 581_914n, rest, price)).toMatch(/less than 5%/);
  });
  it('sets a limit above the estimate and a cap above which nothing is signed', () => {
    expect(limitFor(100_000n)).toBe(110_000n);
    expect(capFor('veilline', 'operator')).toBe((51_210n * 3n) / 2n);
  });
});
