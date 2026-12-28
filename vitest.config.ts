import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    projects: [
      { test: { name: 'unit', include: ['services/test/unit/**/*.test.ts', 'scripts/test/**/*.test.ts'], testTimeout: 60_000 } },
      // Talks to the Zcash testnet server. Reads only.
      { test: { name: 'network', include: ['services/test/network/**/*.test.ts'], testTimeout: 120_000, retry: 0 } },
      // Starts a local Anvil fork of chain 97. Sends nothing to a public network.
      { test: { name: 'sim', include: ['services/test/sim/**/*.test.ts'], testTimeout: 300_000, hookTimeout: 300_000 } },
    ],
  },
});
