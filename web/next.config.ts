import { readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { NextConfig } from 'next';
import { PHASE_DEVELOPMENT_SERVER } from 'next/constants.js';
import { SECURITY_HEADERS } from './lib/csp';

const root = dirname(fileURLToPath(import.meta.url));

export default function config(phase: string): NextConfig {
  // The mock API only ever runs under `next dev`. A build or a production server with the flag set does not start.
  if (process.env.CIPHERRAMP_MOCK && phase !== PHASE_DEVELOPMENT_SERVER) {
    throw new Error('CIPHERRAMP_MOCK is set: the mock API is for `next dev` only and is refused in a production build.');
  }
  // e2e/fhe.check.ts: one page more, in a build of its own that is never the site's (.next-check).
  const check = Boolean(process.env.CIPHERRAMP_FHE_CHECK);
  // `pnpm local --chain sim`: the file names a local fork. A build of its own too (.next-sim); check-build.mjs refuses it.
  const sim = process.env.CIPHERRAMP_SIM ? JSON.stringify(JSON.parse(readFileSync(process.env.CIPHERRAMP_SIM, 'utf8'))) : '';
  return {
    env: { CR_SIM: sim },
    ...(sim ? { distDir: '.next-sim' } : {}),
    ...(check ? { distDir: '.next-check', pageExtensions: ['check.tsx', 'tsx', 'ts'] } : {}),
    poweredByHeader: false,
    reactStrictMode: true,
    devIndicators: false,
    // Otherwise `next dev` writes an AGENTS.md of its own into this folder.
    agentRules: false,
    experimental: { agentUpgrade: false },
    // Shared with the services and installed from ../protocol as TypeScript.
    transpilePackages: ['@cipherramp/protocol'],
    turbopack: { root },
    allowedDevOrigins: ['127.0.0.1'],
    headers: async () => [{ source: '/(.*)', headers: Object.entries(SECURITY_HEADERS).map(([key, value]) => ({ key, value })) }],
  };
}
