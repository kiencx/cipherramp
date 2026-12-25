import { defineConfig } from '@playwright/test';

// Two servers: the development server with the mock API, and the production build without a back end (which is what a
// visitor meets when the desk's machine is down). Nothing here sends a transaction; e2e/built.spec.ts reads chain 97.
const MOCK = 'http://127.0.0.1:3210';
const BUILT = 'http://127.0.0.1:3211';
const phone = { viewport: { width: 360, height: 740 }, hasTouch: true };
const desktop = { viewport: { width: 1280, height: 800 } };
const next = 'node node_modules/next/dist/bin/next';

export default defineConfig({
  testDir: 'e2e',
  timeout: 90_000,
  expect: { timeout: 20_000 },
  workers: 2,
  reporter: [['list']],
  use: { browserName: 'chromium' },
  projects: [
    { name: 'mock-360', testMatch: 'mock.spec.ts', use: { ...phone, baseURL: MOCK } },
    { name: 'mock-1280', testMatch: 'mock.spec.ts', use: { ...desktop, baseURL: MOCK } },
    { name: 'built-360', testMatch: 'built.spec.ts', use: { ...phone, baseURL: BUILT } },
    { name: 'built-1280', testMatch: 'built.spec.ts', use: { ...desktop, baseURL: BUILT } },
  ],
  webServer: [
    { command: `${next} dev --hostname 127.0.0.1 --port 3210`, env: { CIPHERRAMP_MOCK: '1' }, url: MOCK, timeout: 60_000 },
    { command: `${next} build && node scripts/check-build.mjs && ${next} start --hostname 127.0.0.1 --port 3211`, url: BUILT, timeout: 240_000 },
  ],
});
