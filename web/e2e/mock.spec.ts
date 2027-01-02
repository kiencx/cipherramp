// The live page against the mock API: the main path and the states of docs/DESIGN-G2.md sections 2 and 8.
import { expect, type Page, test } from '@playwright/test';
import { COOKIE, type Scenario } from '../mock/scenarios';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { noSidewaysScroll, picture, RECORDED_LABEL, tapTargets, watch } from './support';
import { putWallet, type StandInWallet, walletCalls, walletDoes } from './wallet';

const RUN = 'Run a real testnet payment';
async function open(page: Page, scenario: Scenario, path = '/', speed = 20) {
  await page.context().addCookies([{ name: COOKIE, value: encodeURIComponent(`${scenario}|${speed}`), url: 'http://127.0.0.1:3210' }]);
  await page.goto(path);
  await expect(page.getByText('MOCK API: every live run here is invented')).toBeVisible();
}
const block = (page: Page, title: string) => page.locator(`[data-block="${title}"]`);
const shot = (page: Page, name: string) => picture(page, name, test.info().project.name);

test('the main path, from one click to the receipt', async ({ page }) => {
  const errors = watch(page);
  await open(page, 'happy');
  await expect(page).toHaveTitle(/^\[MOCK\]/);
  const button = page.getByRole('button', { name: RUN });
  await expect(button).toBeEnabled();
  const box = (await button.boundingBox())!;
  expect(box.height).toBeGreaterThanOrEqual(56);
  expect(box.y + box.height).toBeLessThanOrEqual(page.viewportSize()!.height);
  await button.click();

  await expect(page.locator('.slip')).toContainText('MOCK · invented data');
  await expect(block(page, 'Quote')).toContainText('Signed by the desk.');
  await expect(page.locator('[data-stamp="LOCKED"]')).toHaveAttribute('href', /^https:\/\/testnet\.bscscan\.com\/tx\/0xdeadbeef[0-9a-f]{56}$/);
  await expect(block(page, 'Lock')).toContainText('Your browser asked Zama’s network to decrypt the lock');
  await expect(page.locator('[data-stamp="PAID"]')).toHaveAttribute('href', /^https:\/\/testnet\.zecblock\.com\/tx\/deadbeef[0-9a-f]{56}$/);
  await expect(block(page, 'Three confirmations').locator('.tape')).toContainText('your payment is in this block');
  await noSidewaysScroll(page);
  await expect(page.locator('[data-stamp="RELEASED"]')).toHaveAttribute('href', /bscscan/);
  await expect(block(page, 'Arrival').locator('mark')).toHaveText(/^0\.\d{1,6}$/);
  await expect(block(page, 'What Zcash shows the world')).toContainText('Your browser found this transaction in block');
  await expect(block(page, 'Release')).toContainText('The release names exactly the Zcash payment above');
  await expect(page.locator('[data-stamp]')).toHaveCount(4);
  await expect(page.locator('[data-said]')).toHaveCount(0);
  await expect(page.locator('#trust li')).toHaveCount(11);
  for (const l of await page.locator('#trust li').all()) await expect(l).toBeVisible(); // the visitor has bought now
  await expect(block(page, 'Receipt')).toContainText('Verify without us: pnpm verify receipt.json');
  await expect(page.locator('.block h3')).toHaveText([
    'Address', 'Quote', 'Lock', 'Payment', 'Three confirmations', 'What Zcash shows the world', 'What BNB Chain shows the world', 'What you are trusting right now', 'Release',
    'Arrival', 'Pay with it', 'Receipt',
  ]);
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download receipt (JSON)' }).click();
  expect((await download).suggestedFilename()).toBe('MOCK-receipt.json');
  await noSidewaysScroll(page);
  await tapTargets(page);
  await shot(page, 'main-path');
  expect(errors).toEqual([]);
});

test('"View as" moves the bars, by keyboard too', async ({ page }) => {
  await open(page, 'happy');
  await page.getByRole('button', { name: RUN }).click();
  const amount = (await block(page, 'Arrival').locator('mark').textContent())!;
  const you = page.getByRole('radio', { name: 'You' });
  await expect(you).toBeChecked();
  await you.focus();
  await page.keyboard.press('ArrowLeft');
  await expect(page.getByRole('radio', { name: 'The desk' })).toBeChecked();
  await expect(block(page, 'Quote')).toContainText(amount);
  await expect(block(page, 'Arrival')).not.toContainText(amount);
  await page.keyboard.press('ArrowLeft');
  await expect(page.getByRole('radio', { name: 'Public' })).toBeChecked();
  await expect(page.locator('.slip')).not.toContainText(amount);
  await expect(block(page, 'Payment')).not.toContainText('CR1:');
  await expect(block(page, 'Address')).toContainText('0x');
  await shot(page, 'view-public');
});

test('a stranger is refused', async ({ page }) => {
  await open(page, 'slow-blocks');
  await page.getByRole('button', { name: RUN }).click();
  await page.getByRole('button', { name: 'Try to read it as a stranger' }).click();
  await expect(block(page, 'Lock')).toContainText(/Refused after \d+\.\d s/);
});

test('a reload goes on with the run; the link shows others no amount', async ({ page, browser }) => {
  await open(page, 'happy', '/', 10);
  await page.getByRole('button', { name: RUN }).click();
  await expect(page.locator('[data-stamp="PAID"]')).toBeVisible();
  const address = await block(page, 'Address').locator('button').getAttribute('title');
  await page.reload();
  await expect(block(page, 'Address').locator('button')).toHaveAttribute('title', address!);
  const amount = (await block(page, 'Arrival').locator('mark').textContent())!;
  const href = (await page.getByRole('link', { name: 'public view' }).getAttribute('href'))!;
  const other = await (await browser.newContext({ baseURL: 'http://127.0.0.1:3210', viewport: page.viewportSize() })).newPage();
  await open(other, 'happy', href);
  await expect(other.locator('.slip')).toContainText('You see the public view of this run');
  await expect(other.locator('[data-stamp="RELEASED"]')).toBeVisible();
  await expect(other.locator('.slip')).not.toContainText(amount);
  await expect(other.getByRole('radio')).toHaveCount(0);
  await noSidewaysScroll(other);
  await shot(other, 'public-link');
  await other.context().close();
});

test('a silent Zcash server: not checked, until a second try finds it', async ({ page }) => {
  await open(page, 'zcash-silent', '/', 10);
  await page.getByRole('button', { name: RUN }).click();
  const notice = page.locator('.notice');
  await expect(notice).toContainText('Not checked: the public Zcash server is not answering.');
  await expect(block(page, 'What Zcash shows the world')).toContainText('So says the desk.');
  await expect(page.locator('[data-stamp="PAID"]')).toContainText('the desk says');
  await expect(page.locator('[data-stamp="RELEASED"]')).not.toContainText('the desk says');
  await noSidewaysScroll(page);
  await tapTargets(page);
  await shot(page, 'not-checked');
  await expect(async () => {
    // The notice is away while the browser asks, and comes back if the server is still silent.
    const again = notice.getByRole('button', { name: 'Try again' });
    if (await again.isVisible()) await again.click();
    await expect(page.locator('[data-said]')).toHaveCount(0, { timeout: 4_000 });
  }).toPass();
  await expect(notice).toHaveCount(0);
});

const FAILURES: [Scenario, RegExp | string, string?][] = [
  ['slow-blocks', /Still waiting for block 4,772,313\. Slow blocks are normal on this testnet\. Your dollars stay locked for you until \d\d:\d\d UTC and the desk will release after that time too\./],
  ['false-block', /Your browser does not confirm what the desk says about this run: Zcash has another block 4,772,311 than the desk names\./, 'Try again'],
  ['other-payment', 'Your browser does not confirm what the desk says about this run: the release on BNB Chain names another Zcash payment.', 'Try again'],
  ['underpaid', 'The release went through, but it moved less than the quoted amount. This run failed.', 'Start again'],
  ['reorg', 'That block was replaced. Counting again from the new one'],
  ['zero-lock', 'The desk cannot fill this order right now. Your browser saw a lock of 0 and did not pay.'],
  ['reserve-hangs', 'The reservation did not complete. Nothing was paid.', 'Start again'],
  ['reserve-failed', 'The reservation did not complete. Nothing was paid.', 'Start again'],
  ['relayer-down-lock', 'Your browser could not decrypt the lock (Zama’s testnet relayer is not answering). Nothing was paid.', 'Try again'],
  ['relayer-down-balance', 'Released on BNB Chain. The decryption service is not answering, so your browser cannot show the number yet.', 'Try again'],
  ['not-paid', 'This run was not paid: the payment could not be sent in time. Nothing was lost.', 'Start again'],
  ['zcash-down', 'Your payment is sent. We cannot see new Zcash blocks right now. The desk releases as soon as it can; your dollars stay locked for you.'],
  ['rate-limited', /It is a safety limit against a stolen key\. Release at \d\d:00 UTC, in \d\d:\d\d\./],
  ['settler-no-gas', 'Paid and confirmed. The release is delayed by a problem on our side. Your dollars stay locked for you.'],
  ['drip-failed', 'Your dollars arrived. The desk had no gas left to add, so this address cannot send yet.'],
  ['blocked', 'The token’s administrator has blocked this address; the release cannot go through.'],
  ['queue', 'Your place in the queue: 1.', 'Leave the queue'],
  ['lie-payTo', 'Your browser refused this quote: the quote asks to pay another Zcash address than the desk’s. Nothing was paid.', 'Start again'],
  ['lie-payout', 'Your browser refused this quote: the payout is not the one of the published rate. Nothing was paid.', 'Start again'],
];
for (const [scenario, text, action] of FAILURES) {
  test(`state: ${scenario}`, async ({ page }) => {
    const errors = watch(page);
    // The mock's clock runs 20 times faster; a state that passes quickly is watched at 10.
    await open(page, scenario, '/', ['queue', 'zcash-down', 'settler-no-gas'].includes(scenario) ? 10 : 20);
    await page.getByRole('button', { name: RUN }).click();
    await expect(page.locator('.slip')).toContainText(text, { timeout: 40_000 });
    if (action) await expect(page.locator('.slip').getByRole('button', { name: action })).toBeVisible();
    await noSidewaysScroll(page);
    await shot(page, scenario);
    expect(errors).toEqual([]);
  });
}

const RECORDED: [Scenario, RegExp | string][] = [
  ['full', /Live runs are full right now\. Next free slot in about \d\d:\d\d\. Below is a recorded real run that you can verify yourself\./],
  ['full-queue', /Live runs are full right now/],
  ['paused', 'Live runs are paused: the public Zcash testnet server is not answering. Below is a recorded real run that you can verify yourself.'],
  ['payer-empty', 'Live runs are paused: our test wallet is out of test ZEC.'],
  ['starting', 'The live desk is not answering. Below is a recorded real run that you can verify yourself.'],
  ['unreachable', 'The live desk is not answering. Below is a recorded real run that you can verify yourself.'],
];
for (const [scenario, text] of RECORDED) {
  test(`recorded mode: ${scenario}`, async ({ page }) => {
    await open(page, scenario);
    await expect(page.locator('.reason')).toContainText(text);
    await expect(page.locator('.recorded-bar')).toHaveText(RECORDED_LABEL);
    await expect(page.getByRole('button', { name: 'Replay the recorded run' })).toBeVisible();
    await expect(page.getByRole('button', { name: RUN })).toHaveCount(0);
    await expect(page.locator('.slip-mock')).toHaveCount(0);
    await noSidewaysScroll(page);
    await shot(page, scenario);
    if (scenario === 'full-queue') {
      await page.getByRole('button', { name: 'Hold my place' }).click();
      await expect(page.locator('.slip')).toContainText('Your place in the queue: 1.');
    }
  });
}
test('recorded mode: the visitor’s own limit', async ({ page }) => {
  await open(page, 'visitor-limit');
  await page.getByRole('button', { name: RUN }).click();
  await expect(page.locator('.reason')).toHaveText('You have used today’s 3 live runs from this network. Below is a recorded real run.');
  await shot(page, 'visitor-limit');
});

test('recorded mode: a run of this visitor is still open', async ({ page }) => {
  await open(page, 'visitor-open');
  await page.getByRole('button', { name: RUN }).click();
  await expect(page.locator('.reason')).toContainText('This network has a live run that is not over. The next one can start when it is.');
});

const ADDRESS = '0x1111111111111111111111111111111111111111';
const phone = () => test.info().project.name.endsWith('360');
async function order(page: Page, scenario: Scenario, speed = 20) {
  await open(page, scenario, '/pay', speed);
  await page.getByLabel('BNB Chain address').fill(ADDRESS);
  await page.getByRole('button', { name: 'Lock the dollars' }).click();
}

test('a private receipt: made on the slip, opened in another browser, and what a damaged link does', async ({ page, browser }) => {
  const errors = watch(page);
  await order(page, 'happy');
  const slip = block(page, 'Receipt');
  await slip.getByRole('button', { name: 'Make a private receipt link' }).click();
  const field = slip.getByRole('textbox', { name: 'Private receipt link' });
  await expect(field).toBeFocused();
  const link = await field.inputValue();
  expect(link).toMatch(/^http:\/\/127\.0\.0\.1:3210\/receipt#1(\.[0-9a-f]{64}){3}$/);
  const amount = (await block(page, 'Arrival').locator('mark').textContent())!;
  await noSidewaysScroll(page);
  await tapTargets(page);
  await shot(page, 'receipt-link');

  const context = await browser.newContext({ viewport: page.viewportSize() }); // no storage of the browser that paid
  const other = await context.newPage();
  const seen = watch(other);
  const asked: string[] = [];
  other.on('request', (r) => asked.push(`${r.url()} ${r.postData() ?? ''} ${r.headers().referer ?? ''}`));
  await open(other, 'happy', new URL(link).pathname + new URL(link).hash);
  const receipt = other.locator('[data-receipt]');
  await expect(receipt).toHaveAttribute('data-receipt', 'ok');
  await expect(receipt.locator('.arrived')).toHaveText(`${amount} cUSDCMock`);
  await expect(receipt.getByRole('button', { name: `Copy address ${ADDRESS}` })).toBeVisible();
  await expect(receipt.locator('.stop')).toHaveCount(0); // no example
  await receipt.getByRole('button', { name: 'Try to read the amount without this link' }).click();
  await expect(receipt.locator('.stranger')).toContainText('Refused');
  const key = link.slice(-64);
  expect(asked.filter((a) => a.includes(key))).toEqual([]);
  expect(asked.filter((a) => /\/api\/(?!mock\/)/.test(a))).toEqual([]); // nothing of the desk
  await noSidewaysScroll(other);
  await tapTargets(other);
  await shot(other, 'receipt-open');
  // "Skip to content" changes the part behind the "#" as well.
  await other.evaluate(() => { location.hash = '#main'; });
  await expect(other).toHaveURL(link);
  await expect(receipt).toHaveAttribute('data-receipt', 'ok');
  // Another key in the same link, and a link that lost its end.
  await other.evaluate((h) => { location.hash = h; }, new URL(link).hash.slice(0, -64) + 'ab'.repeat(32));
  await expect(receipt).toContainText('This link does not work: the key in it belongs to another order.');
  await expect(receipt.locator('.arrived')).toHaveCount(0);
  await other.evaluate((h) => { location.hash = h; }, new URL(link).hash.slice(0, -5));
  await expect(other.locator('main')).toContainText('This link is not complete.');
  await expect(other.getByRole('link', { name: 'Open an example' })).toBeVisible();
  await noSidewaysScroll(other);
  await tapTargets(other);
  await shot(other, 'receipt-broken');
  await context.close();
  expect([...errors, ...seen]).toEqual([]);
});

test('/pay: the form explains what is wrong', async ({ page }) => {
  await open(page, 'happy', '/pay');
  const address = page.getByLabel('BNB Chain address');
  const button = page.getByRole('button', { name: 'Lock the dollars' });
  await button.click();
  await expect(address).toBeFocused();
  await expect(page.locator('form [role="alert"]')).toHaveText('Enter an address.');
  await address.fill('utest1ma7xnnd0');
  await expect(page.locator('form [role="alert"]')).toContainText('That looks like a Zcash address.');
  await address.fill(ADDRESS);
  await page.getByLabel('Amount in test ZEC').fill('0.5');
  await expect(page.locator('form [role="alert"]')).toHaveText('The largest amount is 0.003 test ZEC.');
  await page.getByLabel('Amount in test ZEC').fill('0.003');
  await expect(page.locator('.deal')).toContainText('1.863 cUSDCMock');
  // The field comes filled in: what is typed after a click, or after Tab, takes the place of that number.
  await page.reload();
  const amount = page.getByLabel('Amount in test ZEC');
  await expect(amount).toHaveValue('0.0005');
  const allSelected = () => expect.poll(() => amount.evaluate((el: HTMLInputElement) => el.value.slice(el.selectionStart ?? 0, el.selectionEnd ?? 0) === el.value)).toBe(true);
  await amount.click({ delay: 80 });
  await allSelected();
  await page.keyboard.type('0.0003');
  await expect(amount).toHaveValue('0.0003');
  await address.focus();
  await page.keyboard.press('Tab');
  await allSelected();
  await page.keyboard.type('0.003');
  await expect(amount).toHaveValue('0.003');
  // A second click puts the cursor there, to correct a digit.
  await amount.click();
  await page.keyboard.press('End');
  await page.keyboard.press('Backspace');
  await page.keyboard.type('2');
  await expect(amount).toHaveValue('0.002');
  await address.fill(ADDRESS);
  await tapTargets(page);
  await noSidewaysScroll(page);
  await shot(page, 'pay-form');
});

test('/pay: request, reload, payment, receipt', async ({ page }) => {
  const errors = watch(page);
  await order(page, 'happy', 10);
  const pay = block(page, 'Your payment');
  await expect(pay).toContainText(/Pay before Zcash block 4,772,346 \(3\d blocks left, about 1\d minutes\)/);
  await expect(block(page, 'Lock').locator('mark')).toHaveText('0.3105'); // read by the browser before the request is shown
  const uri = (await pay.getByRole('link', { name: 'Open in a Zcash wallet' }).getAttribute('href'))!;
  expect(uri).toMatch(/^zcash:utest1[0-9a-z]+\?amount=0\.0005&memo=[\w-]+$/);
  await expect(pay.getByRole('img', { name: 'QR code' })).toBeVisible();
  await expect(pay.getByRole('button', { name: 'Pay with Noir Wallet' })).toHaveCount(0); // no such wallet in this browser
  await expect(pay.locator('[data-field="Memo"] code')).toHaveText(/^CR1:[0-9a-f]{64}$/);
  await noSidewaysScroll(page);
  await tapTargets(page);
  await shot(page, 'pay-request');
  await page.reload();
  await expect(pay.getByRole('link', { name: 'Open in a Zcash wallet' })).toHaveAttribute('href', uri);
  await expect(block(page, 'Arrival').locator('mark')).toHaveText('0.3105', { timeout: 60_000 });
  await expect(pay).toHaveCount(0);
  await expect(block(page, 'Pay with it')).toHaveCount(0);
  await expect(block(page, 'Using this balance')).toContainText('This page has no key for that address, so it cannot show or move them.');
  await tapTargets(page);
  // The way to /balance, with nothing about the order in the address.
  await expect(block(page, 'Using this balance').getByRole('link', { name: 'See and use this balance with your wallet' })).toHaveAttribute('href', '/balance');
  await noSidewaysScroll(page);
  await shot(page, 'pay-done');
  await page.getByRole('button', { name: 'Remove this order and start another' }).click();
  await expect(page.getByLabel('BNB Chain address')).toBeVisible();
  expect(errors).toEqual([]);
});

/** A Noir Wallet as the page sees one. What it answers is decided in the test; its calls are kept in the page. */
interface Fake { connect?: 'mainnet' | 'slow' | 'held'; send: 'sends' | 'declines' | 'breaks' | 'waits' }
async function noirWallet(page: Page, how: Fake) {
  await page.addInitScript((how) => {
    const calls: unknown[] = [];
    const request = async (a: { method: string; params?: unknown[] }) => {
      calls.push(a);
      if (a.method === 'zcash_requestAccounts') {
        if (how.connect === 'slow') await new Promise((r) => setTimeout(r, 800));
        if (how.connect === 'held') await new Promise((r) => Object.assign(window, { connectNow: r }));
        return { transparent: 'tmTest', shielded: how.connect === 'mainnet' ? 'u1visitor' : 'utest1visitor' };
      }
      if (how.send === 'waits') return new Promise(() => {});
      if (how.send === 'sends') return '19'.repeat(32);
      throw Object.assign(new Error(how.send === 'declines' ? 'User rejected the transaction' : 'broadcast failed'), { code: how.send === 'declines' ? 4001 : -32000 });
    };
    Object.assign(window, { noirCalls: calls, noirwallet: { isNoirWallet: true, version: '2.3.0', zcash: { request, on: () => {} } } });
  }, how);
}
const calls = (page: Page, method: string) => page.evaluate((m) => (window as unknown as { noirCalls: { method: string; params?: unknown[] }[] }).noirCalls.filter((c) => c.method === m).map((c) => c.params), method);
const sends = (page: Page) => calls(page, 'zcash_sendTransaction');
const NOIR = 'Pay with Noir Wallet';

test('/pay: until the first Zcash height arrives nothing says not to pay, also not to a screen reader', async ({ page }) => {
  await page.addInitScript(() => {
    const seen: string[] = [];
    Object.assign(window, { seen });
    new MutationObserver(() => {
      const t = document.body?.textContent ?? '';
      for (const w of ['Do not pay now', 'Looking up how much time is left to pay…', 'Looking up how much time is left to pay.']) if (t.includes(w) && !seen.includes(w)) seen.push(w);
    }).observe(document, { childList: true, subtree: true, characterData: true });
  });
  await page.route('**/api/zcash/tip', async (route) => {
    await new Promise((r) => setTimeout(r, 700));
    await route.continue();
  });
  await order(page, 'own-unpaid', 10);
  await expect(block(page, 'Your payment').getByRole('link', { name: 'Open in a Zcash wallet' })).toBeVisible();
  const seen = await page.evaluate(() => (window as unknown as { seen: string[] }).seen);
  expect(seen).toContain('Looking up how much time is left to pay…');
  expect(seen).toContain('Looking up how much time is left to pay.');
  expect(seen).not.toContain('Do not pay now');
});

test('/pay with Noir Wallet: sent once, and not asked for again after a reload or in another tab', async ({ page, context }) => {
  const errors = watch(page);
  await noirWallet(page, { connect: 'slow', send: 'sends' });
  await order(page, 'own-unpaid', 10);
  const pay = block(page, 'Your payment');
  const button = pay.getByRole('button', { name: NOIR });
  await expect(button).toBeVisible();
  await tapTargets(page);
  await shot(page, 'pay-noir');
  const other = await context.newPage();
  await noirWallet(other, { send: 'sends' });
  await other.goto('/pay');
  await expect(other.getByRole('button', { name: NOIR })).toBeVisible();
  const memo = await pay.locator('[data-field="Memo"] code').textContent();
  const to = await pay.locator('[data-field="Address"] code').textContent();
  await button.dblclick();
  await expect(pay).toContainText('Noir Wallet says it sent your payment. Do not pay again.');
  await expect(pay).toContainText('19'.repeat(32));
  expect(await sends(page)).toEqual([[{ to, amount: '0.0005', memo, fundingSource: 'shielded' }]]);
  expect((await calls(page, 'zcash_requestAccounts')).length).toBe(1);
  await expect(pay.getByRole('link', { name: 'Open in a Zcash wallet' })).toBeHidden();
  await tapTargets(page);
  await noSidewaysScroll(page);
  await shot(page, 'pay-noir-sent');
  await expect(block(other, 'Your payment')).toContainText('Do not pay again.');
  await expect(other.getByRole('button', { name: NOIR })).toHaveCount(0);
  await other.close();
  await page.reload();
  await expect(pay).toContainText('Do not pay again.');
  await expect(page.getByRole('button', { name: NOIR })).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('/pay with Noir Wallet: declined, the button is there again; on mainnet nothing is sent', async ({ page, context }) => {
  await noirWallet(page, { send: 'declines' });
  await order(page, 'own-unpaid', 10);
  await page.getByRole('button', { name: NOIR }).click();
  await expect(block(page, 'Your payment')).toContainText('You declined in Noir Wallet. Nothing was sent.');
  await expect(page.getByRole('button', { name: NOIR })).toBeEnabled();
  const other = await context.newPage();
  await noirWallet(other, { connect: 'mainnet', send: 'sends' });
  await other.goto('/pay');
  await other.getByRole('button', { name: NOIR }).click();
  await expect(block(other, 'Your payment')).toContainText('Noir Wallet is not on Zcash testnet.');
  expect(await sends(other)).toEqual([]);
});

test('/pay with Noir Wallet: declined here, handed over in another tab: no "Nothing was sent" under that payment', async ({ page, context }) => {
  await noirWallet(page, { send: 'declines' });
  await order(page, 'own-unpaid', 10);
  const pay = block(page, 'Your payment');
  await page.getByRole('button', { name: NOIR }).click();
  await expect(pay).toContainText('You declined in Noir Wallet. Nothing was sent.');
  const other = await context.newPage();
  await noirWallet(other, { send: 'waits' });
  await other.goto('/pay');
  await other.getByRole('button', { name: NOIR }).click();
  await expect(pay).toContainText('Your payment was handed to Noir Wallet. This page does not know what became of it.');
  await expect(pay).not.toContainText('Nothing was sent.');
});

test('/pay with Noir Wallet: no clear answer, so the wallet is to be looked at first', async ({ page }) => {
  await noirWallet(page, { send: 'breaks' });
  await order(page, 'own-unpaid', 10);
  const pay = block(page, 'Your payment');
  await page.getByRole('button', { name: NOIR }).click();
  await expect(pay).toContainText('Its answer: broadcast failed.');
  await expect(pay).toContainText('the payment may have been sent');
  await expect(page.getByRole('button', { name: NOIR })).toHaveCount(0);
  await tapTargets(page);
  await noSidewaysScroll(page);
  await shot(page, 'pay-noir-unknown');
});

test('/pay with Noir Wallet: a reload while the wallet is asking, then once more', async ({ page }) => {
  await noirWallet(page, { send: 'waits' });
  await order(page, 'own-unpaid', 10);
  const pay = block(page, 'Your payment');
  await page.getByRole('button', { name: NOIR }).click();
  await expect(pay).toContainText(/Your payment was handed to Noir Wallet\. Approve it there before Zcash block 4,772,346: \d+ blocks left/);
  await page.reload();
  await expect(pay).toContainText('This page does not know what became of it.');
  await expect(page.getByRole('button', { name: NOIR })).toHaveCount(0);
  await page.getByRole('button', { name: 'The wallet sent nothing' }).click();
  await expect(pay).toContainText('If the wallet still shows that request, decline it. Approve only one');
  await tapTargets(page);
  await noSidewaysScroll(page);
  await shot(page, 'pay-noir-back');
  await page.getByRole('button', { name: NOIR }).click();
  await expect(pay).toContainText('Your payment was handed to Noir Wallet.');
  expect((await sends(page)).length).toBe(1);
});

test('/pay with Noir Wallet: the time runs out while the wallet is asking', async ({ page }) => {
  await noirWallet(page, { send: 'waits' });
  await order(page, 'own-unpaid', 60);
  await page.getByRole('button', { name: NOIR }).click();
  const pay = block(page, 'Your payment');
  await expect(pay).toContainText('Your payment was handed to Noir Wallet.');
  await expect(pay).toContainText('Do not pay now.');
  await expect(pay).toContainText('If the wallet still shows the request, decline it.');
});

test('/pay with Noir Wallet: too few blocks are left once the wallet is connected', async ({ page }) => {
  await noirWallet(page, { connect: 'held', send: 'sends' });
  await order(page, 'own-unpaid', 40);
  await page.getByRole('button', { name: NOIR }).click();
  const pay = block(page, 'Your payment');
  await expect(pay).toContainText(/\([5-9] blocks left/, { timeout: 40_000 });
  await page.evaluate(() => (window as unknown as { connectNow: () => void }).connectNow());
  await expect(pay).toContainText('too few blocks were left');
  await expect(page.getByRole('button', { name: NOIR })).toHaveCount(0);
  expect(await sends(page)).toEqual([]);
});

test('/pay: an open order is removed only after a second question', async ({ page }) => {
  await order(page, 'own-unpaid', 10);
  await expect(block(page, 'Your payment')).toBeVisible();
  await page.getByRole('button', { name: 'Remove this order from this browser' }).click();
  await expect(page.getByRole('button', { name: 'Keep it' })).toBeFocused();
  await page.getByRole('button', { name: 'Keep it' }).click();
  await expect(block(page, 'Your payment')).toBeVisible();
  await page.getByRole('button', { name: 'Remove this order from this browser' }).click();
  await page.getByRole('button', { name: 'Remove it' }).click();
  await expect(page.getByLabel('BNB Chain address')).toBeVisible();
  await page.reload();
  await expect(page.getByLabel('BNB Chain address')).toBeVisible();
});

for (const [scenario, text] of [
  ['own-unpaid', 'Do not pay now. Too little time is left'], ['own-late', 'Your payment was mined after the last allowed block.'],
  ['lie-payTo', 'Your browser refused this quote'], ['own-relayer-down', 'Released on BNB Chain. Your browser cannot read the receipt yet'],
] as const) {
  test(`/pay state: ${scenario}`, async ({ page }) => {
    await order(page, scenario, scenario === 'own-unpaid' ? 60 : 20);
    await expect(page.locator('.slip')).toContainText(text, { timeout: 60_000 });
    await expect(page.getByRole('link', { name: 'Open in a Zcash wallet' })).toHaveCount(0);
    // Released, so the dollars are there even when the receipt cannot be read; in the other states nothing was released.
    const link = page.getByRole('link', { name: 'See and use this balance with your wallet' });
    await expect(link).toHaveCount(scenario === 'own-relayer-down' ? 1 : 0);
    if (scenario === 'own-relayer-down') expect((await link.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await noSidewaysScroll(page);
    await shot(page, `pay-${scenario}`);
  });
}

test('/pay: too little arrived', async ({ page }) => {
  await order(page, 'own-short');
  await expect(page.locator('.notice')).toContainText('A payment of 0.00049 test ZEC arrived; the quote asks for 0.0005. It cannot release this order, and it is not refunded automatically.');
  await expect(page.locator('.notice')).toContainText('would still release it. You do not have to pay again.');
  await expect(block(page, 'What the desk received')).toContainText('0.00049');
  // Not offered: the request is there for who opens it.
  await expect(page.getByRole('link', { name: 'Open in a Zcash wallet' })).toBeHidden();
  await tapTargets(page);
  await noSidewaysScroll(page);
  await shot(page, 'pay-own-short');
  await page.getByText('The payment request again, if you choose to pay the full amount').click();
  await expect(page.getByRole('link', { name: 'Open in a Zcash wallet' })).toBeVisible();
});

test('/pay: a payment is seen that may be somebody else’s', async ({ page }) => {
  await noirWallet(page, { send: 'sends' });
  await order(page, 'own-stranger', 10);
  const pay = block(page, 'Your payment');
  await expect(pay).toContainText('A payment for this order was seen on Zcash. It is in no block yet.');
  await expect(pay).toContainText('do not pay again');
  await expect(pay.getByRole('link', { name: 'Open in a Zcash wallet' })).toBeHidden();
  await expect(page.getByRole('button', { name: NOIR })).toHaveCount(0);
  await noSidewaysScroll(page);
  await shot(page, 'pay-own-stranger');
  await pay.getByText('The payment request again, only if you have not paid').click();
  await expect(pay.getByRole('link', { name: 'Open in a Zcash wallet' })).toBeVisible();
  await expect(page.getByRole('button', { name: NOIR })).toHaveCount(0);
  await tapTargets(page);
});

test('/pay: a full desk says when, and does not queue', async ({ page }) => {
  await open(page, 'full-queue', '/pay');
  await expect(page.locator('form .status')).toContainText(/The desk is full right now\. Next free slot in about \d\d:\d\d\./);
  await expect(page.getByRole('button', { name: 'Lock the dollars' })).toBeDisabled();
});

const PAY = 'Pay 0.05, encrypted';
/** A finished one-button run with its last block. */
async function toPay(page: Page, scenario: Scenario) {
  await open(page, scenario);
  await page.getByRole('button', { name: RUN }).click();
  const pay = block(page, 'Pay with it');
  await expect(pay.getByRole('button', { name: PAY })).toBeVisible({ timeout: 60_000 });
  return pay;
}
test('"Pay with it" pays once, shows who sees what, and a stranger is refused', async ({ page }) => {
  const errors = watch(page);
  const pay = await toPay(page, 'happy');
  const had = Number(await block(page, 'Arrival').locator('mark').textContent());
  await pay.getByRole('button', { name: PAY }).click();
  await expect(pay).toContainText('Paid. This address never held BNB before this run, and it paid its own gas.');
  const rows = pay.locator('.rows > div');
  await expect(rows.locator('dt')).toHaveText(['You, the payer', 'The payee', 'The desk', 'Anyone']);
  expect(Number((await rows.nth(0).locator('b.num').allTextContents())[1])).toBeCloseTo(had - 0.05, 6);
  await expect(rows.nth(1)).toContainText('0.05 received. Decrypted here, by its key.');
  await expect(pay.getByRole('button', { name: PAY })).toHaveCount(0);
  await expect(pay.locator('.fine').last()).toContainText('is a second address made in this tab. Stipend,');
  await pay.getByRole('button', { name: 'Try to read the amount as a stranger' }).click();
  await expect(pay).toContainText(/Refused after \d+\.\d s/);
  await tapTargets(page);
  await noSidewaysScroll(page);
  await shot(page, 'pay-with-it');
  for (const who of ['Public', 'The desk']) {
    await page.getByRole('radio', { name: who }).check({ force: true });
    await expect(rows.locator('b.num')).toHaveCount(0);
    await expect(pay).not.toContainText('Decrypted here');
  }
  expect(errors).toEqual([]);
});
test('"Pay with it": a reload while it is under way goes on with the same transaction', async ({ page }) => {
  const pay = await toPay(page, 'happy');
  await pay.getByRole('button', { name: PAY }).click();
  await expect(pay).toContainText('Signed and sent.');
  await expect(pay.locator('a.tx')).toBeVisible();
  const tx = await pay.locator('a.tx').getAttribute('href');
  await page.reload();
  await expect(pay).toContainText('Paid. This address never held BNB', { timeout: 30_000 });
  await expect(pay.locator('a.tx')).toHaveAttribute('href', tx!);
});
for (const [scenario, text, button] of [
  ['onward-fails', 'Not paid: the gas that arrived does not cover this payment at the current gas price. Nothing was sent, and your balance is there.', 'Try again'],
  ['onward-stuck', 'Signed and sent, not confirmed yet. This page sends the same transaction again, never a second one.', 'Look again'],
  ['onward-unread', 'Mined and final on BNB Chain. Your browser cannot show the numbers yet', 'Read again'],
  ['onward-elsewhere', 'This address has already sent its one payment, from another tab or window.', null],
  ['onward-reverts', 'The token refused this payment. Nothing moved; a little gas was used.', null],
  ['onward-zero', 'Mined, but the token moved an encrypted zero.', null],
] as [Scenario, string, string | null][]) {
  test(`"Pay with it": ${scenario}`, async ({ page }) => {
    const pay = await toPay(page, scenario);
    await pay.getByRole('button', { name: PAY }).click();
    await expect(pay).toContainText(text, { timeout: 30_000 });
    await expect(pay.getByRole('button')).toHaveText(button ? [button] : []);
    await noSidewaysScroll(page);
    await shot(page, scenario);
  });
}

test('on a phone the step line follows the run, below the mock label, and leads to result and limits', async ({ page }) => {
  await open(page, 'happy');
  await page.getByRole('button', { name: RUN }).click();
  const line = page.locator('.step-line');
  if (!phone()) return expect(line).toBeHidden();
  await expect(block(page, 'Arrival').locator('mark')).toBeVisible();
  await expect(line).toContainText(/Done in \d+ s/);
  const ribbon = page.locator('.mock-ribbon');
  const slip = (await page.locator('.slip').boundingBox())!;
  const top = slip.y + (await page.evaluate(() => scrollY));
  for (let y = top + 200; y < top + slip.height - 200; y += 400) {
    await page.evaluate((to) => window.scrollTo({ top: to, behavior: 'instant' }), y);
    const [r, l] = [(await ribbon.boundingBox())!, (await line.boundingBox())!];
    expect(r.y).toBe(0);
    expect(l.y).toBeGreaterThanOrEqual(r.y + r.height - 1);
    expect(l.y).toBeLessThanOrEqual(r.y + r.height + 1);
  }
  await line.getByRole('link', { name: 'Result' }).click();
  await expect(block(page, 'Arrival').locator('h3')).toBeInViewport({ ratio: 1 });
  await line.getByRole('link', { name: 'Limits' }).click();
  await expect(page.getByRole('heading', { name: 'What you still have to trust' })).toBeInViewport({ ratio: 1 });
  await expect(ribbon).toBeInViewport({ ratio: 1 });
});

test('"Who can see what": rows open on a phone, all open on a wide screen', async ({ page }) => {
  await open(page, 'happy');
  await expect(page.locator('.sight').first().locator('tbody tr')).toHaveCount(5); // open from the start, on a phone too
  for (const c of await page.locator('.sight').first().locator('tbody td:not(.na)').all()) await expect(c).toBeVisible();
  const table = page.locator('.sight').last();
  await expect(table).toBeHidden();
  await page.getByText('Eight more facts, and who sees your IP address').click();
  await expect(table.locator('tbody tr')).toHaveCount(8);
  const cells = table.locator('tbody td:not(.na)');
  if (!phone()) {
    await expect(page.getByRole('button', { name: 'Open all rows' })).toBeHidden();
    for (const b of await table.locator('tbody button').all()) await expect(b).toBeHidden(); // each fact is named once
    for (const c of await cells.all()) await expect(c).toBeVisible();
    return;
  }
  await expect(cells.first()).toBeHidden();
  const first = table.locator('tbody button').first();
  await expect(first).toHaveAttribute('aria-expanded', 'false');
  await first.focus();
  await page.keyboard.press('Enter');
  await expect(first).toHaveAttribute('aria-expanded', 'true');
  await expect(cells.first()).toBeVisible();
  await page.getByRole('button', { name: 'Open all rows' }).click();
  for (const c of await cells.all()) await expect(c).toBeVisible();
  await tapTargets(page);
  await noSidewaysScroll(page);
});

test('the first screen: Noir Wallet, testnet, the button and the check without scrolling, and all eleven limits', async ({ page }) => {
  await page.setViewportSize(phone() ? { width: 390, height: 844 } : { width: 1280, height: 800 });
  await open(page, 'happy');
  for (const seen of [
    page.getByText('testnet · test ZEC, test dollars'), page.getByText('Pay from Noir Wallet, or let our test wallet show you.'), page.getByRole('button', { name: RUN }),
    page.getByRole('link', { name: 'Pay with Noir Wallet' }), page.getByRole('link', { name: 'Check a real payment yourself' }),
  ]) await expect(seen).toBeInViewport({ ratio: 1 });
  // For whoever does not have three minutes.
  await expect(page.getByRole('link', { name: 'Watch the video (2:46)' })).toHaveAttribute('href', 'https://youtu.be/93hmcXhT-Vk');
  await expect(page.getByRole('link', { name: 'See a recorded run' })).toHaveAttribute('href', '/recorded');
  const limits = page.locator('#trust li');
  await expect(limits).toHaveCount(11);
  await expect(limits.nth(3)).toBeVisible();
  await expect(limits.nth(4)).toBeHidden();
  await page.getByText('Seven more limits').click();
  await expect(limits.nth(10)).toBeVisible();
  await tapTargets(page);
  await noSidewaysScroll(page);
  await shot(page, 'front');
  await page.getByRole('link', { name: 'Check a real payment yourself' }).click();
  await expect(page.getByRole('heading', { name: 'Verify it yourself' })).toBeInViewport({ ratio: 1 });
  await expect(page.getByRole('button', { name: 'Check it now' })).toBeInViewport({ ratio: 1 });
});

test('no limit is folded where somebody pays; no word of paying now when no run can start', async ({ page }) => {
  await open(page, 'paused');
  await expect(page.getByText('Neither blockchain shows the amount.')).toBeVisible();
  await expect(page.getByText('let our test wallet show you')).toHaveCount(0);
  for (const path of ['/pay', '/recorded']) {
    await page.goto(path);
    await expect(page.locator('#trust li')).toHaveCount(11);
    for (const l of await page.locator('#trust li').all()) await expect(l).toBeVisible();
  }
});

test('/status: up, down and the desk’s report', async ({ page }) => {
  await open(page, 'paused', '/status');
  await expect(page.locator('.probes li[data-state="down"]')).toHaveCount(1);
  await expect(page.locator('.probes li[data-state="ok"]')).toHaveCount(3);
  await expect(page.getByText('paused: the public Zcash testnet server is not answering')).toHaveCount(2);
  await expect(page.locator('.runs li')).toHaveCount(3);
  await tapTargets(page);
  await noSidewaysScroll(page);
  await shot(page, 'status');
});

// ---- /balance. The wallet is a stand-in (e2e/wallet.ts), chain 97 and Zama are the mock's ledger. No real wallet was used.
const SHOW = 'Show my balance';
const SEND = 'Encrypt and send';
const fresh = () => privateKeyToAccount(generatePrivateKey()).address;
const balance = (page: Page) => page.locator('[data-balance]');
const outcome = (page: Page) => page.locator('[data-send]');
async function connected(page: Page, scenario: Scenario = 'happy', how: Partial<StandInWallet> = {}, speed = 20): Promise<string> {
  const account = how.account ?? fresh();
  await putWallet(page, { account, ...how });
  await open(page, scenario, '/balance', speed);
  await page.getByRole('button', { name: `Connect ${how.name ?? 'Stand-in'}` }).click();
  await expect(page.getByRole('button', { name: `Copy address ${account}` })).toBeVisible();
  return account;
}
async function shown(page: Page, scenario: Scenario = 'happy', how: Partial<StandInWallet> = {}, speed = 20): Promise<string> {
  const account = await connected(page, scenario, how, speed);
  await page.getByRole('button', { name: SHOW }).click();
  await expect(balance(page).locator('mark')).toHaveText('0.3105');
  return account;
}
async function fill(page: Page, to = fresh(), amount = '0.05'): Promise<string> {
  await page.getByLabel('BNB Chain address that receives it').fill(to);
  await page.getByLabel('Amount in cUSDCMock').fill(amount);
  return to;
}
async function looksRight(page: Page, name: string) {
  await tapTargets(page);
  await noSidewaysScroll(page);
  await shot(page, `balance-${name}`);
}

test('/balance: from the wallet to a transfer whose amount was read, and nothing else is asked of the wallet', async ({ page }) => {
  const errors = watch(page);
  const account = fresh();
  await putWallet(page, { account });
  await open(page, 'happy', '/balance');
  const connect = page.getByRole('button', { name: 'Connect Stand-in' });
  await expect(connect).toBeVisible();
  expect(await walletCalls(page)).toEqual([]); // nothing by itself
  await expect(page.getByText('This is a testnet. Anyone can make these test dollars')).toBeVisible();
  await looksRight(page, 'start');
  await connect.click();
  await expect(page.getByText('sign a message')).toBeVisible();
  expect(await walletCalls(page, 'eth_signTypedData_v4')).toEqual([]);
  await looksRight(page, 'connected');
  await page.getByRole('button', { name: SHOW }).click();
  await expect(balance(page).locator('mark')).toHaveText('0.3105');
  await expect(balance(page)).toContainText('0.0002 tBNB for gas');
  const to = await fill(page);
  await looksRight(page, 'read');
  await page.getByRole('button', { name: SEND }).dblclick();
  await expect(outcome(page)).toContainText('Sent 0.05 cUSDCMock', { timeout: 30_000 });
  await expect(outcome(page)).toContainText('Gas: 0.0000581914 tBNB');
  await expect(outcome(page).getByRole('button', { name: `Copy address ${to}` })).toBeVisible();
  await expect(balance(page).locator('mark')).toHaveText('0.2605');
  await expect(page.getByLabel('Amount in cUSDCMock')).toHaveValue('');
  await looksRight(page, 'sent');
  const sent = await walletCalls(page, 'eth_sendTransaction');
  expect(sent).toHaveLength(1);
  expect(sent[0]!.params).toEqual([{ from: account, to: '0xbD875FBC6048461f703691793049Da082CeF9e78', data: expect.stringMatching(/^0x[0-9a-f]+$/), value: '0x0', chainId: '0x61', gas: '0xb8b78', gasPrice: '0x7270e00' }]);
  expect([...new Set((await walletCalls(page)).map((c) => c.method))].sort()).toEqual(['eth_accounts', 'eth_chainId', 'eth_requestAccounts', 'eth_sendTransaction', 'eth_signTypedData_v4']);
  expect(await walletCalls(page, 'eth_signTypedData_v4')).toHaveLength(1);
  expect(page.url()).toBe('http://127.0.0.1:3210/balance');
  expect(await page.evaluate(() => [localStorage.length, sessionStorage.length])).toEqual([0, 0]);
  expect(errors).toEqual([]);
});

test('/balance: no wallet, a wallet of the old kind, and two wallets', async ({ page, context }) => {
  await open(page, 'happy', '/balance');
  await expect(page.locator('[data-no-wallet]')).toContainText('No wallet was found in this browser.');
  await expect(page.locator('main button')).toHaveCount(0); // no dead button
  await expect(page.locator('[data-example]')).toContainText('Example, not your balance');
  await looksRight(page, 'no-wallet');
  const old = await context.newPage();
  await connected(old, 'happy', { announces: false, name: 'Browser wallet' });
  await old.close();
  const two = await context.newPage();
  const [a, b] = [fresh(), fresh()];
  await putWallet(two, { name: 'Wallet A', account: a });
  await putWallet(two, { name: 'Wallet B', account: b });
  await two.goto('/balance');
  await expect(two.getByRole('button', { name: /^Connect / })).toHaveText(['Connect Wallet A', 'Connect Wallet B']);
  await looksRight(two, 'two-wallets');
  await two.getByRole('button', { name: 'Connect Wallet B' }).click();
  await expect(two.getByRole('button', { name: `Copy address ${b}` })).toBeVisible();
  expect((await walletCalls(two)).filter((c) => c.wallet === 'Wallet A')).toEqual([]);
});

test('/balance: a no at each question, and the way back', async ({ page, context }) => {
  await putWallet(page, { account: fresh(), connect: 'declines' });
  await open(page, 'happy', '/balance');
  await page.getByRole('button', { name: 'Connect Stand-in' }).click();
  await expect(page.locator('.order [role="alert"]')).toHaveText('You declined in your wallet. This page knows none of your addresses.');
  await expect(page.getByRole('button', { name: 'Connect Stand-in' })).toBeEnabled();
  const sign = await context.newPage();
  await connected(sign, 'happy', { sign: 'declines' });
  await sign.getByRole('button', { name: SHOW }).click();
  await expect(sign.locator('.status')).toHaveText('You declined the signature, so nothing was decrypted. The balance is not known. That does not mean it is 0.');
  await expect(balance(sign)).toHaveCount(0);
  await expect(sign.getByRole('button', { name: 'Try again' })).toBeEnabled();
  await expect(sign.getByText('Your wallet will ask you to sign a message.')).toBeVisible(); // said again before the next question
  await looksRight(sign, 'sign-declined');
  await sign.close();
  const send = await context.newPage();
  await shown(send, 'happy', { send: 'declines' });
  await fill(send);
  await send.getByRole('button', { name: SEND }).click();
  await expect(outcome(send)).toHaveText('You declined in your wallet. Nothing was sent.');
  await expect(send.getByLabel('Amount in cUSDCMock')).toHaveValue('0.05'); // what was typed is still there
  await expect(send.getByRole('button', { name: SEND })).toBeEnabled();
});

test('/balance: another network, one button, also when the wallet does not know chain 97', async ({ page }) => {
  await connected(page, 'happy', { chain: '0x1', knows: ['0x1'] });
  await expect(page.getByText('another one, chain 1')).toBeVisible();
  await expect(page.getByRole('button', { name: SHOW })).toHaveCount(0);
  await looksRight(page, 'wrong-network');
  await page.getByRole('button', { name: 'Switch to BNB Smart Chain testnet' }).click();
  await expect(page.getByRole('button', { name: SHOW })).toBeVisible();
  expect((await walletCalls(page)).map((c) => c.method)).toEqual(expect.arrayContaining(['wallet_switchEthereumChain', 'wallet_addEthereumChain']));
  await page.getByRole('button', { name: SHOW }).click();
  await expect(balance(page).locator('mark')).toHaveText('0.3105');
  await walletDoes(page, 'move', '0x1');
  await expect(balance(page)).toHaveCount(0);
  await expect(page.locator('.order [role="alert"]')).toContainText('The account or the network of your wallet changed');
});

test('/balance: another account: the number is gone in the same moment, and a transfer under way is stopped', async ({ page }) => {
  await shown(page);
  await fill(page);
  await page.getByRole('button', { name: SEND }).click();
  await expect(outcome(page)).toContainText(/encrypts the amount|Looking whether/);
  const other = fresh();
  await walletDoes(page, 'select', other);
  await expect(page.getByRole('button', { name: `Copy address ${other}` })).toBeVisible();
  await expect(page.getByText('0.3105')).toHaveCount(0);
  await expect(page.locator('.order [role="alert"]')).toContainText('nothing was sent');
  await looksRight(page, 'account-changed');
  await page.waitForTimeout(1_500); // longer than the encryption of the mock
  expect(await walletCalls(page, 'eth_sendTransaction')).toEqual([]);
  await walletDoes(page, 'select', '');
  await expect(page.getByRole('button', { name: 'Connect Stand-in' })).toBeVisible();
});

for (const [scenario, text] of [
  ['hold-zama-down', 'Zama’s network or a public server did not answer. The balance is not known. That does not mean it is 0.'],
  ['hold-no-right', 'On BNB Chain this address is not on the access list of its balance value, so it was not decrypted. The balance is not known. That does not mean it is 0.'],
] as [Scenario, string][]) {
  test(`/balance: ${scenario}`, async ({ page }) => {
    await connected(page, scenario);
    await page.getByRole('button', { name: SHOW }).click();
    await expect(page.locator('.status')).toHaveText(text);
    await expect(balance(page)).toHaveCount(0);
    await expect(page.getByRole('button', { name: SEND })).toHaveCount(0);
    await looksRight(page, scenario);
  });
}

test('/balance: an address that never held the token is told so, without a signature', async ({ page }) => {
  await connected(page, 'hold-never');
  await page.getByRole('button', { name: SHOW }).click();
  await expect(balance(page)).toContainText('This address has never held this token.');
  await expect(balance(page).locator('mark')).toHaveCount(0);
  expect(await walletCalls(page, 'eth_signTypedData_v4')).toEqual([]);
  await looksRight(page, 'never');
});

test('/balance: the form refuses what cannot be sent, by keyboard', async ({ page }) => {
  const me = await shown(page);
  const [to, amount] = [page.getByLabel('BNB Chain address that receives it'), page.getByLabel('Amount in cUSDCMock')];
  await amount.focus();
  await page.keyboard.press('Enter');
  await expect(to).toBeFocused();
  await expect(page.locator('form [role="alert"]')).toHaveText(['Enter an address.', 'Enter an amount.']);
  for (const [a, why] of [[me, 'This is the address you send from.'], [`0x${'0'.repeat(40)}`, 'Nobody has the zero address.'], ['0xbD875FBC6048461f703691793049Da082CeF9e78', 'the token’s own contract'], ['0x12', 'A BNB Chain address is 0x and 40 characters']] as const) {
    await to.fill(a);
    await expect(page.locator('form [role="alert"]').first()).toContainText(why);
  }
  await to.fill(fresh());
  for (const [n, why] of [['0', 'more than 0'], ['-1', 'as a number with a point'], ['1e3', 'as a number with a point'], ['0,05', 'as a number with a point'], ['0.0000001', '6 decimals'], ['0.310501', 'more than the balance of 0.3105']] as const) {
    await amount.fill(n);
    await page.keyboard.press('Enter');
    await expect(page.locator('form [role="alert"]')).toContainText(why);
    await expect(amount).toBeFocused();
  }
  await looksRight(page, 'form-errors');
  expect(await walletCalls(page, 'eth_sendTransaction')).toEqual([]);
});

for (const [scenario, text, name] of [
  ['hold-no-gas', 'There is too little tBNB for the gas. It may need up to 0.00007566 tBNB, and this address has 0.00001. Nothing was sent.', null],
  ['hold-refused', 'The token would refuse this transfer. Nothing was sent.', null],
  ['hold-reverts', 'The transaction failed on BNB Chain. No dollars moved; the gas was used.', null],
  ['hold-zero', 'No dollars were sent. The transaction went through, but the token moved an encrypted 0 instead of 0.05.', null],
  ['hold-unread', 'The transaction is final, but how much it moved is not confirmed.', 'Read it again'],
  ['hold-lost', 'Not final after three minutes.', 'Look for it again'],
] as [Scenario, string, string | null][]) {
  test(`/balance: ${scenario}`, async ({ page }) => {
    await shown(page, scenario, {}, 40);
    await fill(page);
    await page.getByRole('button', { name: SEND }).click();
    await expect(outcome(page)).toContainText(text, { timeout: 30_000 });
    await expect(outcome(page)).not.toContainText('Sent 0.05');
    if (name) {
      await expect(page.getByRole('button', { name })).toBeVisible();
      await expect(page.getByRole('button', { name: SEND })).toHaveCount(0); // no second transfer is offered
    }
    expect((await walletCalls(page, 'eth_sendTransaction')).length).toBe(['hold-no-gas', 'hold-refused'].includes(scenario) ? 0 : 1);
    await looksRight(page, scenario);
  });
}

test('/balance: the wallet does not answer, then a reload: nothing is sent by itself, and the visitor looks first', async ({ page }) => {
  await shown(page, 'happy', { send: 'waits' });
  await fill(page);
  await page.getByRole('button', { name: SEND }).click();
  await expect(page.getByText('The transfer is in your wallet.')).toBeVisible();
  await expect(page.getByRole('button', { name: SEND })).toHaveCount(0);
  await looksRight(page, 'wallet-asks');
  await page.reload();
  await expect(page.getByText('This tab has handed a transfer to your wallet before.')).toBeVisible();
  await page.getByRole('button', { name: 'Connect Stand-in' }).click();
  await page.getByRole('button', { name: SHOW }).click();
  await expect(balance(page).locator('mark')).toHaveText('0.3105');
  await expect(page.getByRole('button', { name: SEND })).toHaveCount(0);
  await looksRight(page, 'after-reload');
  await page.getByRole('button', { name: 'I have looked in my wallet' }).click();
  await page.getByRole('button', { name: SHOW }).click(); // the balance is read again before anything can be sent
  await expect(page.getByRole('button', { name: SEND })).toBeVisible();
  expect(await walletCalls(page, 'eth_sendTransaction')).toEqual([]);
});

test('/balance: an answer that does not say what became of it', async ({ page }) => {
  await shown(page, 'happy', { send: 'breaks' });
  await fill(page);
  await page.getByRole('button', { name: SEND }).click();
  await expect(outcome(page)).toContainText('Your wallet gave no clear answer. It said: Internal error. The transfer may have been sent.');
  await expect(page.getByRole('button', { name: SEND })).toHaveCount(0);
  await looksRight(page, 'unknown');
});
