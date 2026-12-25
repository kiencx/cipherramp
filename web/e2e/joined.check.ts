// The website against the real back end on a local fork: playwright.joined.config.ts says what is a stand-in.
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import { watch } from './support';

const RUN = 'Run a real testnet payment';
const ADDRESS = '0x1111111111111111111111111111111111111111';
const folder = join(process.env.CIPHERRAMP_LOCAL ?? resolve(import.meta.dirname, '../../../cipherramp-local'), 'g2', process.env.CR_JOINED_NAME!);
let zcash = '';
test.describe.configure({ mode: 'serial' });
test.beforeAll(async () => {
  const file = join(folder, 'ready.json');
  await expect.poll(() => existsSync(file), { timeout: 120_000 }).toBe(true);
  zcash = (JSON.parse(readFileSync(file, 'utf8')) as { zcash: string }).zcash;
});
const block = (page: Page, title: string) => page.locator(`[data-block="${title}"]`);
const shot = (page: Page, name: string) => page.screenshot({ path: `test-results/shots/joined-${name}.png`, fullPage: true });
/** The visitor's own Zcash wallet. */
const pay = async (zat: number, memo: string) => {
  const r = await fetch(`${zcash}/pay`, { method: 'POST', body: JSON.stringify({ zat, memo }) });
  expect(r.status).toBe(200);
  return ((await r.json()) as { txid: string }).txid;
};
/** The process that serves cr-api now: the launcher starts it again when it ends. */
const apiPid = async () => {
  const { execFileSync } = await import('node:child_process');
  const pids = execFileSync('pgrep', ['-f', `cli/api.ts --config ${join(folder, 'api.json')}`], { encoding: 'utf8' }).trim().split('\n');
  expect(pids).toHaveLength(1);
  return Number(pids[0]);
};
async function run(page: Page) {
  await page.goto('/');
  const button = page.getByRole('button', { name: RUN });
  await expect(button).toBeEnabled();
  await button.click();
  await expect(block(page, 'Quote')).toContainText('Signed by the desk.');
  await expect(page.locator('.recorded-bar')).toHaveCount(0); // the recorded slip has the same words
}
async function order(page: Page) {
  await page.goto('/pay');
  await page.getByLabel('BNB Chain address').fill(ADDRESS);
  await page.getByRole('button', { name: 'Lock the dollars' }).click();
  const request = block(page, 'Your payment');
  await expect(request.getByRole('link', { name: 'Open in a Zcash wallet' })).toBeVisible({ timeout: 120_000 });
  return { request, memo: (await request.locator('[data-field="Memo"] code').textContent())! };
}
const stranger = async (page: Page) => {
  const href = (await page.getByRole('link', { name: 'public view' }).getAttribute('href'))!;
  return ((await (await fetch(new URL(`/api${href.replace('/run/', '/runs/')}`, page.url()))).json()) as { view: Record<string, unknown> }).view;
};

/** The page shows the arrival a moment before the desk closes the run, and until then the desk takes no other from this visitor. */
const closed = (page: Page) => expect.poll(async () => (await stranger(page)).state).toBe('SETTLED');

test('one button, to the end, and a payment from the new address', async ({ page }) => {
  const errors = watch(page);
  await run(page);
  await expect(page.locator('.mock-ribbon')).toContainText('LOCAL SIMULATION');
  await expect(page.locator('[data-stamp="LOCKED"]')).toBeVisible();
  await page.getByRole('button', { name: 'Try to read it as a stranger' }).click();
  await expect(block(page, 'Lock')).toContainText(/Refused after \d+\.\d s/);
  await expect(page.locator('[data-stamp="PAID"]')).toBeVisible();
  await expect(page.locator('[data-stamp="RELEASED"]')).toBeVisible({ timeout: 120_000 });
  const got = block(page, 'Arrival').locator('mark');
  await expect(got).toHaveText(/^0\.\d{1,6}$/);
  const amount = (await got.textContent())!;
  await expect(block(page, 'Quote')).toContainText(amount);
  await expect(block(page, 'Arrival')).toContainText('0.0005 tBNB for gas');
  const pay = block(page, 'Pay with it');
  await pay.getByRole('button', { name: 'Pay 0.05, encrypted' }).click();
  await expect(pay).toContainText('Paid. This address never held BNB before this run, and it paid its own gas.', { timeout: 120_000 });
  expect(Number((await pay.locator('.rows > div').first().locator('b.num').allTextContents())[1])).toBeCloseTo(Number(amount) - 0.05, 6);
  await pay.getByRole('button', { name: 'Try to read the amount as a stranger' }).click();
  await expect(pay).toContainText(/Refused after \d+\.\d s/);
  const sent = await pay.locator('a.tx').getAttribute('href');
  await page.reload();
  await expect(pay).toContainText('Paid. This address never held BNB', { timeout: 120_000 });
  await expect(pay.locator('a.tx')).toHaveAttribute('href', sent!);
  await expect(block(page, 'What Zcash shows the world')).toContainText('Your browser found this transaction in block');
  await expect(block(page, 'Release')).toContainText('The release names exactly the Zcash payment above');
  await expect(page.locator('[data-said]')).toHaveCount(0);
  await closed(page);
  const seen = await stranger(page);
  expect(seen).toMatchObject({ state: 'SETTLED', payment: { confirmations: 3 } });
  expect(JSON.stringify(seen)).not.toContain('signedQuote');
  await shot(page, 'one-button');
  expect(errors).toEqual([]);
});

test('/pay: request, reload, payment, reload, release', async ({ page }) => {
  const errors = watch(page);
  const { request, memo } = await order(page);
  await page.reload();
  await expect(request.locator('[data-field="Memo"] code')).toHaveText(memo);
  await expect(request.getByRole('link', { name: 'Open in a Zcash wallet' })).toBeVisible();
  const txid = await pay(50_000, memo);
  await expect(block(page, 'Payment')).toBeVisible();
  await expect(request).toHaveCount(0);
  await page.reload();
  const seen = await stranger(page);
  expect(JSON.stringify(seen)).not.toContain(txid);
  expect(JSON.stringify(seen)).not.toMatch(/mined|seen_mempool|confirmation/);
  await expect(block(page, 'Arrival').locator('mark')).toHaveText('0.3105', { timeout: 150_000 });
  await expect(page.locator('[data-stamp="RELEASED"]')).toBeVisible();
  await expect(block(page, 'Release')).toContainText('The release names exactly the Zcash payment above');
  await expect(page.locator('[data-said]')).toHaveCount(0);
  await expect(page.locator('.notice')).toHaveCount(0);
  await shot(page, 'pay');
  await closed(page);
  expect(errors).toEqual([]);
});

test('/pay: too little, then the full amount', async ({ page }) => {
  const { memo } = await order(page);
  const short = await pay(49_000, memo);
  const notice = page.locator('.notice');
  await expect(notice).toContainText('A payment of 0.00049 test ZEC arrived; the quote asks for 0.0005. It cannot release this order, and it is not refunded automatically.');
  await expect(notice).toContainText('would still release it. You do not have to pay again.');
  await expect(block(page, 'What the desk received')).toContainText('0.00049');
  await expect(page.getByRole('link', { name: 'Open in a Zcash wallet' })).toBeHidden();
  const seen = await stranger(page);
  expect(seen).toMatchObject({ state: 'RESERVED' });
  expect([seen.received, seen.problem, JSON.stringify(seen).includes(short)]).toEqual([undefined, undefined, false]);
  await shot(page, 'pay-short');
  await pay(50_000, memo);
  await expect(block(page, 'Arrival').locator('mark')).toHaveText('0.3105', { timeout: 150_000 });
  await expect(notice).toHaveCount(0);
  await expect(block(page, 'What the desk received')).toContainText('0.00049');
  await shot(page, 'pay-short-then-exact');
  await closed(page);
});

test('cr-api is killed in the middle of a run, and the page is loaded again', async ({ page }) => {
  await run(page);
  await expect(block(page, 'Payment')).toBeVisible({ timeout: 120_000 });
  const address = await block(page, 'Address').locator('button').getAttribute('title');
  const before = await apiPid();
  // Killed alone it is back in about 3 s, before the page speaks of it. So it is silent first, and then it is killed.
  process.kill(before, 'SIGSTOP');
  try {
    await expect(page.locator('.notice')).toContainText('The live desk is not answering. This page keeps asking.');
  } finally {
    process.kill(before, 'SIGKILL');
  }
  await page.reload();
  await expect(block(page, 'Arrival').locator('mark')).toHaveText(/^0\.\d{1,6}$/, { timeout: 200_000 });
  await expect(block(page, 'Address').locator('button')).toHaveAttribute('title', address!);
  expect(await apiPid()).not.toBe(before);
  await closed(page);
  const seen = (await stranger(page)) as { events: { code: string }[] };
  for (const code of ['pay_accepted', 'pay_broadcast', 'settle_final']) expect(seen.events.filter((e) => e.code === code)).toHaveLength(1);
  await shot(page, 'api-killed');
});

test('cr-api is down: the recorded run is offered, and the button comes back with it', async ({ page }) => {
  const pid = await apiPid();
  process.kill(pid, 'SIGSTOP');
  try {
    await page.goto('/');
    await expect(page.locator('.reason')).toContainText('The live desk is not answering. Below is a recorded real run that you can verify yourself.');
    await expect(page.getByRole('button', { name: 'Replay the recorded run' })).toBeVisible();
    await expect(page.locator('.recorded-bar')).toContainText('RECORDED');
    await expect(page.getByRole('button', { name: RUN })).toHaveCount(0);
    await shot(page, 'api-down');
  } finally {
    process.kill(pid, 'SIGCONT');
  }
  await expect(page.getByRole('button', { name: RUN })).toBeEnabled();
});
