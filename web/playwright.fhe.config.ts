import { defineConfig } from '@playwright/test';

// Zama's real SDK and relayer in a real browser, on a build with one page more. Sends no transaction.
const URL = 'http://127.0.0.1:3212';
const next = 'node node_modules/next/dist/bin/next';
export default defineConfig({
  testDir: 'e2e',
  testMatch: 'fhe.check.ts',
  timeout: 240_000,
  reporter: [['list']],
  use: { browserName: 'chromium', baseURL: URL },
  webServer: { command: `${next} build && ${next} start --hostname 127.0.0.1 --port 3212`, env: { CIPHERRAMP_FHE_CHECK: '1' }, url: URL, timeout: 240_000 },
});
