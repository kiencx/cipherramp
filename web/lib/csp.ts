// Headers of docs/DESIGN-G2.md 6.6. Ported from the owner's Stipend project (MIT, apps/web/lib/csp.ts).
import { KEY_BUCKET_URL, RELAYER_URL, RPC_URLS, SEPOLIA_RPC_URL } from './endpoints';

export function buildCsp(nonce: string, dev = false): string {
  const connect = [...RPC_URLS, RELAYER_URL, KEY_BUCKET_URL, SEPOLIA_RPC_URL].map((u) => new URL(u).origin);
  const directives: [string, string[]][] = [
    ['default-src', ["'self'"]],
    // wasm-unsafe-eval: Zama's WebAssembly. Only the dev server gets unsafe-eval (React's own tooling) and ws: (reload).
    ['script-src', ["'self'", `'nonce-${nonce}'`, "'strict-dynamic'", "'wasm-unsafe-eval'", ...(dev ? ["'unsafe-eval'"] : [])]],
    ['worker-src', ["'self'", 'blob:']],
    ['connect-src', ["'self'", 'data:', ...connect, ...(dev ? ['ws:'] : [])]],
    ['style-src', ["'self'", "'unsafe-inline'"]],
    ['img-src', ["'self'", 'data:', 'blob:']],
    ['font-src', ["'self'"]],
    ['object-src', ["'none'"]],
    ['base-uri', ["'self'"]],
    ['form-action', ["'self'"]],
    ['frame-ancestors', ["'none'"]],
  ];
  return directives.map(([k, v]) => `${k} ${v.join(' ')}`).join('; ');
}

export const SECURITY_HEADERS: Record<string, string> = {
  // Isolation lets Zama's encryption use threads. Safari ignores `credentialless` and uses one thread.
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'credentialless',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
  'X-Frame-Options': 'DENY',
};
