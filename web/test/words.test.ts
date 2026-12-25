// The words of docs/DESIGN-G2.md section 3 are on the site as written there, and the numbers follow the chain.
import { existsSync, readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { FrontMatter } from '../components/sections';
import { DESK, LIMITS, PAY_TO, RATE, TOKEN } from '../lib/config';
import { trustLines } from '../lib/limits';
import { ROWS } from '../lib/visibility';

const doc = readFileSync(new URL('../../docs/DESIGN-G2.md', import.meta.url), 'utf8');
const part = (from: string, to: string) => doc.slice(doc.indexOf(from), doc.indexOf(to));
const plain = (s: string) => s.replace(/\*\*|`/g, '').replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/\s+/g, ' ').trim();
const page = plain(
  renderToStaticMarkup(createElement(FrontMatter, {})).replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/ ([.,])/g, '$1'),
);

describe('exact words', () => {
  const after = { maxOrder: 2_000_000n, maxSettlesPerHour: 20 };
  it('3.3: eleven limits, word for word, with the limits of D5', () => {
    const items = part('### 3.3', 'Line 9 uses the limits').split(/\n(?=\d+\. )/).slice(1).map((l) => plain(l.replace(/^\d+\. /, '')));
    expect(items.length).toBe(11);
    expect(trustLines(after).map((l) => plain(l.join(' ')))).toEqual(items);
  });
  it('3.3: the variant for the limits the desk has now', () => {
    const now = trustLines({ maxOrder: 10_000_000n, maxSettlesPerHour: 12 }).map((l) => l[1]);
    expect(now[0]).toContain('at most 10 test dollars');
    expect(now[8]).toContain('120 test dollars per clock hour, 240 in any 60 minutes');
  });
  it('3.4: every row and cell of the table', () => {
    const rows = part('### 3.4', 'Under the table').split('\n').filter((l) => l.startsWith('| ')).slice(1).map((l) => l.slice(2, -2).split(' | ').map(plain));
    const number = (s: string) => s.replace(/0\.0002 tBNB|0\.0005 tBNB/, 'GAS').replace(/\((2|10) cUSDCMock\)/, 'CAP');
    // The design shortens a repeated cell to "same".
    const ours = ROWS.map((r) => [r.what, ...r.cells].map((c) => number(plain(c))));
    const theirs = rows.map((r) => r.map((c, i) => number(c === 'same' ? r[i - 1]! : c)));
    expect(ours).toEqual(theirs);
  });
  it('3.2 and 3.4: the texts below the fold', () => {
    const quoted = part('**Three things this run shows**', '### 3.3').match(/"[^"]*(?:\[[^\]]*\][^"]*)*"/g)!.map((q) => plain(q.slice(1, -1)));
    expect(quoted.length).toBe(5);
    for (const q of quoted) expect(page).toContain(q);
    for (const q of part('Under the table, on the page', '### 3.5').match(/"[^"]+"/g)!) expect(page).toContain(plain(q.slice(1, -1)));
  });
  it('3.4: the "View as" control follows the table', () => {
    for (const r of ROWS) {
      expect(r.sees.desk, r.fact).toBe(/^(yes|no for your own wallet; yes)/.test(r.cells[2]));
      expect(r.sees.you, r.fact).toBe(/^yes/.test(r.cells[3]));
      expect(r.sees.public, r.fact).toBe(/^yes/.test(r.cells[0]) || /^yes/.test(r.cells[1]));
    }
  });
});

describe('pinned values', () => {
  it('equal the deployment record, so that the words follow setLimits', () => {
    const path = new URL('../../contracts/deployments/97.json', import.meta.url);
    expect(existsSync(path)).toBe(true);
    const d = JSON.parse(readFileSync(path, 'utf8'));
    expect({ desk: DESK, token: TOKEN }).toEqual({ desk: d.desk, token: d.token });
    expect([LIMITS.maxOrder, LIMITS.gasDrip].map(String)).toEqual([String(d.limits.maxOrder), String(d.limits.gasDrip)]);
    expect(LIMITS.maxSettlesPerHour).toBe(d.limits.maxSettlesPerHour);
  });
  it('the Zcash address and rate are those of the recorded live quote', () => {
    const e1 = JSON.parse(readFileSync(new URL('../../evidence/g1-2026-12-22T07-50-50-871Z-e1.json', import.meta.url), 'utf8'));
    expect(PAY_TO).toBe(e1.quote.payTo);
    expect(String((BigInt(e1.quote.zatoshi) * RATE) / 100_000_000n)).toBe(e1.quote.payout);
  });
});
