import { expect, test } from '@playwright/test';
import { recorded, watch } from './support';

test('a transfer encrypted in the browser is accepted by the token on chain 97, from its owner only', async ({ page }) => {
  const errors = watch(page);
  await page.goto('/fhe-check');
  await page.getByRole('button', { name: 'Encrypt and estimate' }).click();
  const out = page.locator('[data-out]');
  await expect(out).not.toBeEmpty({ timeout: 200_000 });
  const text = (await out.textContent())!;
  console.log(text);
  const r = JSON.parse(text) as { fromHolder: string; fromSomeoneElse: string };
  expect(Number(r.fromHolder)).toBeGreaterThan(100_000);
  expect(r.fromSomeoneElse).toMatch(/^refused/);
  expect(errors).toEqual([]);
});

test('the way of /balance: one signature gives the right to read the token for a day, a real value is read, a transfer is encrypted', async ({ page }) => {
  const errors = watch(page);
  await page.goto('/fhe-check');
  await page.getByRole('button', { name: 'Read and encrypt like /balance' }).click();
  const out = page.locator('[data-out]');
  await expect(out).not.toBeEmpty({ timeout: 200_000 });
  const text = (await out.textContent())!;
  console.log(text);
  const r = JSON.parse(text) as Record<string, unknown>;
  expect(r).toMatchObject({
    paid: recorded.paid.value, other: 'refused', signatures: 1, others: ['eth_accounts', 'eth_chainId', 'eth_requestAccounts'], sameError: true,
    permit: { type: 'UserDecryptRequestVerification', contracts: ['0xbD875FBC6048461f703691793049Da082CeF9e78'], days: '1' },
  });
  expect(Number(r.gas)).toBeGreaterThan(100_000);
  expect(errors).toEqual([]);
});
