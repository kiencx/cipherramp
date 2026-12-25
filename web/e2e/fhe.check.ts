import { expect, test } from '@playwright/test';
import { watch } from './support';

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
