// "Where the dollars can be spent". The entries here are made up and are nowhere else; the site's own list follows evidence/.
import { existsSync, readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { FrontMatter, SpentElsewhere } from '../components/sections';
import { SPENT, SPENT_APPS, type Spent } from '../lib/spent';
import { STEPS } from '../../scripts/spend/apps';

const TITLE = 'Where the dollars can be spent';
const html = (runs?: readonly Spent[]) => renderToStaticMarkup(createElement(SpentElsewhere, runs ? { runs } : {}));
const words = (s: string) => s.replace(/<[^>]+>/g, '');
const tx = (n: string) => `0x${n.repeat(64)}` as const;
const FAKE: Spent[] = [
  { app: 'conclave', date: '2099-01-02', release: tx('a'), steps: [{ id: 'fund', tx: tx('b') }, { id: 'finalize', tx: tx('c') }], evidence: 'g4-fake-spend-conclave.json' },
  { app: 'veilline', date: '2099-01-03', release: tx('d'), steps: [{ id: 'deposit', tx: tx('e') }], evidence: 'g4-fake-spend-veilline.json' },
];

describe('spent elsewhere', () => {
  it('says nothing at all without a run', () => {
    expect(html([])).toBe('');
    expect(renderToStaticMarkup(createElement(FrontMatter, {})).includes(TITLE)).toBe(SPENT.length > 0);
  });
  it('names the app, whose it is, what the address did, the day and every transaction', () => {
    const page = html(FAKE);
    expect(words(page)).toContain('Conclave, by SannyDermawan. On 2099-01-02 a brand-new address, with only the dollars and gas of one order, paid part of its dollars into the treasury');
    expect(words(page)).toContain('Transactions: paid intreasury paidRecord of the run'); // each a link of its own in a row, high enough for a thumb
    expect(page.match(/class="tall"/g)).toHaveLength(5);
    expect(words(page)).toContain('veilline, by PhiBao. On 2099-01-03');
    for (const n of 'abcde') expect(page).toContain(`href="https://testnet.bscscan.com/tx/${tx(n)}"`);
    expect(page).toContain('/evidence/g4-fake-spend-veilline.json"');
    expect(html(FAKE.slice(1))).not.toContain('Conclave');
  });
  it('says what it does not show, and claims no partner', () => {
    const text = words(html(FAKE));
    expect(text).toMatch(/anyone can make these test dollars/);
    expect(text).toMatch(/those teams do not work with CipherRamp/);
    expect(text).not.toMatch(/\bfirst\b|partner|integrated with|anonymous/i);
  });
  it('has a word for every step the script can make', () => {
    for (const app of ['conclave', 'veilline'] as const) expect(Object.keys(SPENT_APPS[app].words)).toEqual(STEPS[app].map((s) => s.id));
  });
  it('every entry of the site is a run in evidence/, with its transactions and its day', () => {
    for (const r of SPENT) {
      const path = new URL(`../../evidence/${r.evidence}`, import.meta.url);
      expect(existsSync(path), r.evidence).toBe(true);
      const f = JSON.parse(readFileSync(path, 'utf8'));
      expect(f.elsewhere).toMatchObject({ simulated: false, app: { id: r.app, repo: SPENT_APPS[r.app].repo } });
      expect(f.settle.tx).toBe(r.release);
      expect(f.elsewhere.finishedAt.slice(0, 10)).toBe(r.date);
      expect(r.steps.length).toBeGreaterThan(0);
      for (const s of r.steps) expect(f.elsewhere.steps).toContainEqual(expect.objectContaining(s));
    }
  });
});
