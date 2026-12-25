import { defineConfig } from '@playwright/test';

// The website and the back end joined, as `pnpm local --chain sim` starts them: real cr-watcher, cr-payer and cr-api,
// a production build, TLS and marks between them. BNB Chain is a local fork, Zcash and Zama's relayer are stand-ins.
const URL = 'http://127.0.0.1:3213';
const name = (process.env.CR_JOINED_NAME ??= `e2e-${Date.now()}`); // the workers get it too
export default defineConfig({
  testDir: 'e2e',
  testMatch: 'joined.check.ts',
  timeout: 300_000,
  expect: { timeout: 60_000 },
  workers: 1,
  reporter: [['list']],
  use: { browserName: 'chromium', baseURL: URL, viewport: { width: 1280, height: 800 } },
  webServer: {
    // 20 releases an hour, as after setLimits, so that two orders of /pay fit into one hour.
    command: `node --no-warnings ../scripts/local.ts --chain sim --port 3213 --name ${name} --settles 20 --block-seconds 5`,
    url: `${URL}/api/status`, timeout: 300_000, gracefulShutdown: { signal: 'SIGINT', timeout: 90_000 }, stdout: 'pipe',
  },
});
