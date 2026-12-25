import { defineConfig } from 'vitest/config';

// The shared package is TypeScript, so vitest must compile it although it lies in node_modules.
export default defineConfig({ test: { include: ['test/**/*.test.ts'], testTimeout: 30_000, server: { deps: { inline: ['@cipherramp/protocol'] } } } });
