import { readFileSync } from 'node:fs';
import { expect, type Page } from '@playwright/test';
import { clock, date } from '../lib/format';
import type { Recorded } from '../lib/recorded';

export const recorded = JSON.parse(readFileSync(new URL('../public/recorded/run.json', import.meta.url), 'utf8')) as Recorded;
const began = recorded.events[0]!.at;
export const RECORDED_LABEL = `RECORDED · ${date(began)} ${clock(began)} UTC · not happening now`;

/** Page errors, console errors and CSP violations, from now on. */
export function watch(page: Page): string[] {
  const seen: string[] = [];
  page.on('pageerror', (e) => seen.push(e.message));
  page.on('console', (m) => {
    // The browser logs every answer of 4xx and 5xx; those are part of what is tested.
    if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) seen.push(m.text());
  });
  return seen;
}
export async function noSidewaysScroll(page: Page): Promise<void> {
  const over = await page.evaluate(() => {
    const width = () => document.documentElement.scrollWidth - document.documentElement.clientWidth;
    const plain = width();
    // The text spacing of WCAG 1.4.12: also stands for the wider system fonts of other machines, whatever this one has.
    const spaced = new CSSStyleSheet();
    spaced.replaceSync('* { letter-spacing: 0.12em !important; word-spacing: 0.16em !important }');
    document.adoptedStyleSheets.push(spaced);
    const wide = width();
    document.adoptedStyleSheets = document.adoptedStyleSheets.filter((x) => x !== spaced);
    return { plain, wide };
  });
  expect(over).toEqual({ plain: 0, wide: 0 });
}
/** Every link, button and choice is at least 44 px high, except links inside a sentence. A label above a field is no target: the field is. */
export async function tapTargets(page: Page): Promise<void> {
  const small = await page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>('main a, main button, main summary, main label:not([for]), header a, footer a')]
      .filter((e) => e.offsetParent !== null && !e.matches('.skip') && !(e.matches('a:not([class])') && e.parentElement?.matches('p, li') && e.parentElement.textContent !== e.textContent))
      .map((e) => ({ text: (e.textContent ?? '').slice(0, 40), h: Math.round(e.getBoundingClientRect().height) }))
      .filter((x) => x.h < 44),
  );
  expect(small).toEqual([]);
}
/** A picture of the whole page once nothing is still being printed or stamped. */
export async function picture(page: Page, name: string, project: string): Promise<void> {
  await page.evaluate(() => {
    window.scrollTo(0, 0);
    const finite = document.getAnimations().filter((a) => a.effect?.getComputedTiming().iterations !== Infinity);
    return Promise.race([Promise.allSettled(finite.map((a) => a.finished)), new Promise((r) => setTimeout(r, 5000))]).then(() => undefined);
  });
  await page.screenshot({ path: `test-results/shots/${project}-${name}.png`, fullPage: true });
}
