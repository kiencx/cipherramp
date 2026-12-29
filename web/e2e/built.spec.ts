// The production build with no back end: recorded mode, headers, and that the mock is not there.
import { expect, type Page, test } from '@playwright/test';
import { formatUnits } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { RPC_URLS } from '../lib/endpoints';
import { COOKIE } from '../mock/scenarios';
import { putWallet, walletCalls } from './wallet';
import { noSidewaysScroll, picture, RECORDED_LABEL, recorded, tapTargets, watch } from './support';

const usd = formatUnits(BigInt(recorded.quote.payout), 6);

test('without a back end the front page is in recorded mode within 5 s, labelled at every scroll position', async ({ page }) => {
  const errors = watch(page);
  await page.goto('/');
  await expect(page.locator('.reason')).toHaveText(/^The live desk is not answering\. Below is a recorded real run that you can verify yourself\.\s*$/, { timeout: 5_000 });
  await expect(page.getByRole('button', { name: 'Run a real testnet payment' })).toHaveCount(0);
  const slip = page.locator('.slip');
  const { y, height } = (await slip.boundingBox())!;
  for (let at = y; at < y + height - 300; at += 500) {
    await page.evaluate((top) => window.scrollTo(0, top), at);
    await expect(page.locator('.recorded-bar')).toBeInViewport({ ratio: 0.95 });
  }
  await expect(page.locator('.recorded-bar')).toHaveText(RECORDED_LABEL);
  await noSidewaysScroll(page);
  await picture(page, 'home', test.info().project.name);
  expect(errors).toEqual([]);
});

test('the replay prints the slip block by block', async ({ page }) => {
  await page.goto('/recorded');
  await expect(page.locator('.block')).toHaveCount(12); // the whole slip is there before anything is pressed
  await page.getByRole('button', { name: 'Replay the recorded run' }).click();
  await expect(page.locator('.block')).toHaveCount(2);
  await expect(page.locator('[data-stamp="LOCKED"]')).toBeVisible();
  await expect(page.locator('[data-stamp="RELEASED"]')).toHaveCount(0);
  await expect(page.getByText('RECORDED', { exact: true })).toHaveCount(1);
  await page.getByRole('button', { name: 'Show the whole slip' }).click();
  await expect(page.locator('[data-stamp="RELEASED"]')).toHaveAttribute('href', `https://testnet.bscscan.com/tx/${recorded.settle.tx}`);
  await expect(page.locator('[data-stamp="PAID"]')).toHaveAttribute('href', `https://testnet.zecblock.com/tx/${recorded.payment.txid}`);
  await tapTargets(page);
  await noSidewaysScroll(page);
  await picture(page, 'recorded', test.info().project.name);
});

test('the page is readable without scripts and without styles', async ({ browser, baseURL }) => {
  const page = await (await browser.newContext({ baseURL, javaScriptEnabled: false })).newPage();
  await page.goto('/recorded');
  await expect(page.locator('.slip')).toContainText(usd);
  await expect(page.locator('.slip')).toContainText('not happening now');
  await page.context().close();
});

test('headers on every page, no mock, no FHE code at first', async ({ page, request }) => {
  await page.context().addCookies([{ name: COOKIE, value: encodeURIComponent('happy|20'), url: 'http://127.0.0.1:3211' }]);
  const nonces = new Set<string>();
  for (const path of ['/', '/recorded', '/pay', '/balance', '/receipt', '/status', `/run/${'a'.repeat(32)}`, '/nothing-here']) {
    const h = (await request.get(path)).headers();
    const csp = h['content-security-policy']!;
    nonces.add(/'nonce-([^']+)'/.exec(csp)![1]!);
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).not.toContain("'unsafe-eval'");
    expect([h['cross-origin-opener-policy'], h['cross-origin-embedder-policy'], h['x-content-type-options']]).toEqual(['same-origin', 'credentialless', 'nosniff']);
  }
  expect(nonces.size).toBe(8);
  expect((await request.get('/api/status')).status()).toBe(503); // no machine is set
  for (const path of ['/api/mock/info', '/api/runs', '/api/status?x=1', '/fhe-check']) expect((await request.get(path)).status(), path).toBe(404);
  expect((await request.post('/api/runs', { data: '{}', headers: { 'content-type': 'text/plain' } })).status()).toBe(400);
  let bytes = 0;
  const from = new Set<string>();
  page.on('response', async (r) => {
    from.add(new URL(r.url()).origin);
    if (r.url().endsWith('.js')) bytes += (await r.body().catch(() => Buffer.alloc(0))).length;
  });
  await page.goto('/');
  await expect(page.locator('.reason')).toBeVisible();
  await page.waitForLoadState('networkidle');
  await expect(page.getByText(/MOCK API|invented data/)).toHaveCount(0);
  expect([...from]).toEqual(['http://127.0.0.1:3211']); // fonts included: nothing from elsewhere
  expect(bytes).toBeLessThan(900_000); // before compression; Zama's code alone is several megabytes
});

test('keyboard: everything can be reached, focus can be seen; reduced motion stops all movement', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/recorded');
  await page.keyboard.press('Tab');
  await expect(page.getByRole('link', { name: 'Skip to content' })).toBeFocused();
  await expect(page.getByRole('link', { name: 'Skip to content' })).toBeInViewport();
  const seen: string[] = [];
  for (let i = 0; i < 60; i++) {
    await page.keyboard.press('Tab');
    const f = await page.evaluate(() => {
      const e = document.activeElement as HTMLElement | null;
      if (!e || e === document.body) return null;
      const ring = e instanceof HTMLInputElement ? e.nextElementSibling! : e;
      return { name: (e.getAttribute('aria-label') ?? e.textContent ?? (e as HTMLInputElement).value ?? '').trim(), ring: getComputedStyle(ring).outlineWidth, style: getComputedStyle(ring).outlineStyle };
    });
    if (!f) break;
    expect(f, f.name).toMatchObject({ ring: '3px', style: 'solid' });
    seen.push(f.name);
  }
  for (const name of ['Replay the recorded run', 'Try to read it as a stranger', 'Check it now']) expect(seen).toContain(name);
  expect(seen.some((s) => s.startsWith('LOCKED. See the transaction on BscScan'))).toBe(true);
  const moving = await page.evaluate(() => document.getAnimations().length);
  expect(moving).toBe(0);
  expect(await page.locator('.stamp').first().evaluate((e) => getComputedStyle(e).animationName)).toBe('none');
});

// T-B3. Reads the public chain 97 and Zcash and lets Zama's relayer decrypt, with the published key and with one made for the question. Sends no transaction.
test('verify it yourself: every check holds on the real networks, the amounts are decrypted, a stranger is refused @network', async ({ page }) => {
  const errors = watch(page);
  const asked = new Set<string>();
  page.on('request', (r) => asked.add(new URL(r.url()).host));
  const t = Date.now();
  await page.goto('/');
  await expect(page.locator('.recorded-bar')).toHaveText(RECORDED_LABEL, { timeout: 5_000 });
  await expect(page.locator('.reason')).toBeVisible({ timeout: 5_000 });
  console.log(`recorded mode on the front page after ${Date.now() - t} ms`);
  expect([...asked].filter((h) => /zama/.test(h))).toEqual([]); // nothing of Zama's before the click
  await page.getByRole('button', { name: 'Check it now' }).click();
  await expect(page.locator('[data-check]')).toHaveCount(8, { timeout: 80_000 });
  await expect(page.locator('[data-check][data-state="ok"]')).toHaveCount(8);
  await expect(page.locator('[data-check="amounts"]')).toContainText(`${usd} cUSDCMock locked, ${usd} paid`);
  await expect(page.locator('[data-check="stranger"]')).toContainText('not on the access list of the locked amount on BNB Chain');
  expect(asked).toContain('relayer.testnet.zama.org');
  console.log(`all checks after ${Date.now() - t} ms`);
  await page.getByRole('button', { name: 'Try to read it as a stranger' }).click();
  const [lock, payment] = [page.locator('.stranger').first(), page.locator('[data-block="Pay with it"] .stranger')];
  await expect(payment).toBeVisible(); // what the recorded payment has to say about a stranger is there too, and is not the answer below
  await expect(lock).toContainText(/Refused after \d+\.\d s/, { timeout: 60_000 });
  await page.locator('.verify').scrollIntoViewIfNeeded();
  await tapTargets(page);
  await noSidewaysScroll(page);
  await picture(page, 'verified', test.info().project.name);
  expect(errors).toEqual([]);
});

test('the first public server of BNB Chain is down: every check still holds, through the others @network', async ({ page }) => {
  await page.route(`${RPC_URLS[0]}/**`, (r) => r.abort());
  await page.goto('/recorded');
  await page.getByRole('button', { name: 'Check it now' }).click();
  await expect(page.locator('[data-check]')).toHaveCount(8, { timeout: 80_000 });
  await expect(page.locator('[data-check][data-state="ok"]')).toHaveCount(8);
});

test('Zama’s relayer does not answer: the amounts are "Not checked", the rest still holds @network', async ({ page }) => {
  await page.route('https://relayer.testnet.zama.org/**', (r) => r.abort());
  await page.goto('/recorded');
  await page.getByRole('button', { name: 'Check it now' }).click();
  const amounts = page.locator('[data-check="amounts"]');
  await expect(amounts).toHaveAttribute('data-state', 'unavailable', { timeout: 80_000 });
  await expect(amounts).toContainText('Not checked');
  console.log(await amounts.textContent());
  await expect(page.locator('[data-check]')).toHaveCount(8, { timeout: 60_000 });
  await expect(page.locator('[data-check][data-state="failed"]')).toHaveCount(0);
  await expect(page.locator('[data-check][data-state="ok"]')).toHaveCount(7);
});

// Reads the public Zcash server through the site, chain 97 and Zama's relayer. No machine of the desk is involved.
test('the example of a private receipt opens on the real networks, and no request carries its key @network', async ({ page }) => {
  test.setTimeout(150_000);
  const errors = watch(page);
  const asked: string[] = [];
  page.on('request', (r) => asked.push(`${r.url()} ${r.postData() ?? ''}`));
  await page.goto('/receipt');
  await page.getByRole('link', { name: 'Open an example' }).click();
  const receipt = page.locator('[data-receipt]');
  await expect(receipt).toHaveAttribute('data-receipt', 'ok', { timeout: 125_000 });
  await expect(receipt.locator('.arrived')).toHaveText(`${usd} cUSDCMock`);
  await expect(receipt.locator('.stop')).toContainText('We published its key');
  await expect(receipt.locator('table')).toContainText('25 Dec 2026');
  await receipt.getByRole('button', { name: 'Try to read the amount without this link' }).click();
  await expect(receipt.locator('.stranger')).toContainText('Refused', { timeout: 60_000 });
  expect(asked.filter((a) => a.includes(recorded.publicOnPurpose.demoCheckerKey.slice(2)))).toEqual([]);
  expect(asked.filter((a) => a.includes('/api/'))).toEqual([]);
  await noSidewaysScroll(page);
  await tapTargets(page);
  await picture(page, 'receipt-example', test.info().project.name);
  await page.goBack(); // the address has no receipt then, and neither has the page
  await expect(page.getByRole('link', { name: 'Open an example' })).toBeVisible();
  await expect(receipt).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('/api/zcash and /status answer without the desk @network', async ({ page, request }) => {
  const tip = await request.get('/api/zcash/tip');
  expect([tip.status(), tip.headers()['cache-control']]).toEqual([200, 'public, max-age=0, s-maxage=5']);
  expect(((await tip.json()) as { tip: number }).tip).toBeGreaterThan(4_772_083);
  const unknown = await request.get(`/api/zcash/tx/${'0'.repeat(63)}1`);
  expect(await unknown.json()).toMatchObject({ height: null, blockHash: null });
  expect((await request.get('/api/zcash/tx/xyz')).status()).toBe(404);

  const errors = watch(page);
  await page.goto('/status');
  const rows = page.locator('.probes li');
  await expect(rows.first()).toHaveAttribute('data-state', 'down');
  await expect(rows.first()).toContainText('No answer');
  await expect(page.locator('.probes li[data-state="ok"]')).toHaveCount((await rows.count()) - 1);
  await expect(page.getByText('pays for releases')).toContainText(/\d\.\d{4} tBNB/);
  await expect(page.getByText('The desk does not report its finished runs now.')).toBeVisible();
  await noSidewaysScroll(page);
  await picture(page, 'status', test.info().project.name);
  expect(errors).toEqual([]);
});

test('/pay without a desk takes no order and says so', async ({ page }) => {
  await page.goto('/pay');
  await expect(page.locator('.order-form')).toContainText('The live desk is not answering. No order was started.');
  await expect(page.getByRole('button', { name: 'Lock the dollars' })).toBeDisabled();
  await tapTargets(page);
  await noSidewaysScroll(page);
});

/** How much script the page has loaded so far. Zama's code alone is several megabytes. */
const scripts = (page: Page): Promise<number> =>
  page.evaluate(() => (performance.getEntriesByType('resource') as PerformanceResourceTiming[]).filter((r) => r.name.endsWith('.js')).reduce((n, r) => n + r.decodedBodySize, 0));
test('"Check it now" cannot be clicked before the page can act on it', async ({ page, request }) => {
  expect(await (await request.get('/recorded')).text()).toMatch(/<button[^>]*disabled=""[^>]*>Check it now/);
  await page.goto('/recorded#verify');
  await expect(page.getByRole('button', { name: 'Check it now' })).toBeEnabled();
});

test('/balance without a wallet says what is needed, and loads nothing of Zama’s', async ({ page }) => {
  const errors = watch(page);
  const asked = new Set<string>();
  page.on('request', (r) => asked.add(new URL(r.url()).origin));
  await page.goto('/');
  await page.getByRole('link', { name: 'Your balance' }).click(); // in the footer of every page
  await expect(page.locator('[data-no-wallet]')).toContainText('No wallet was found in this browser.');
  await expect(page.locator('main button')).toHaveCount(0);
  await page.waitForLoadState('networkidle');
  expect([...asked]).toEqual(['http://127.0.0.1:3211']);
  expect(await scripts(page)).toBeLessThan(900_000);
  await tapTargets(page);
  await noSidewaysScroll(page);
  expect(errors).toEqual([]);
});

// The real chain 97 and Zama's real code, with a stand-in for the wallet that holds no key. The address is the one the recorded run paid.
test('/balance reads a real balance as a ciphertext and asks for the right to read this token only, for one day @network', async ({ page }) => {
  await putWallet(page, { account: recorded.quote.recipient, sign: 'declines' });
  await page.goto('/balance');
  await page.getByRole('button', { name: 'Connect Stand-in' }).click();
  await expect(page.getByRole('button', { name: 'Show my balance' })).toBeVisible();
  await page.waitForLoadState('networkidle');
  const before = await scripts(page);
  expect(before).toBeLessThan(900_000); // Zama's code comes only with the next click
  await page.getByRole('button', { name: 'Show my balance' }).click();
  await expect(page.locator('.status')).toContainText('You declined the signature, so nothing was decrypted.', { timeout: 80_000 });
  const after = await scripts(page);
  console.log(`/balance: ${before} bytes of script before the click, ${after} after it`);
  expect(after).toBeGreaterThan(before + 500_000); // so that this way of counting sees it
  const calls = await walletCalls(page, 'eth_signTypedData_v4');
  expect(calls).toHaveLength(1);
  const typed = JSON.parse(calls[0]!.params![1]) as { domain: Record<string, unknown>; primaryType: string; message: Record<string, unknown> };
  expect([calls[0]!.params![0], typed.primaryType, Number(typed.domain.chainId), typed.message.contractAddresses, typed.message.durationDays]).toEqual([
    recorded.quote.recipient, 'UserDecryptRequestVerification', 97, ['0xbD875FBC6048461f703691793049Da082CeF9e78'], '1',
  ]);
  expect(await walletCalls(page, 'eth_sendTransaction')).toEqual([]);
});

test('/balance: an address that never held the token, read from the real chain @network', async ({ page }) => {
  await putWallet(page, { account: privateKeyToAccount(generatePrivateKey()).address });
  await page.goto('/balance');
  await page.getByRole('button', { name: 'Connect Stand-in' }).click();
  await page.getByRole('button', { name: 'Show my balance' }).click();
  await expect(page.locator('[data-balance]')).toContainText('This address has never held this token.', { timeout: 60_000 });
  await expect(page.locator('[data-balance]')).toContainText('It has 0 tBNB.');
});
