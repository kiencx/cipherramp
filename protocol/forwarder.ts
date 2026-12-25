// How the website's forwarder proves to cr-api that a request comes from it: DESIGN-G2 section 5.3.
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, toBytes } from 'viem';

export const AUTH_HEADER = 'x-cr-auth';
export const CLIENT_IP_HEADER = 'x-cr-client-ip';
/** Seconds the two clocks may differ. */
export const AUTH_MAX_SKEW = 60;

export interface Forwarded {
  method: string;
  /** Path with its query, exactly as sent to cr-api, e.g. `/api/runs/0123?after=4`. */
  path: string;
  body: string;
  clientIp: string;
}
const hex = (b: Uint8Array) => bytesToHex(b).slice(2);
// Each part ends its line, and none may hold a line break: two different requests never give the same text.
function message(f: Forwarded, t: number): string {
  const parts = [f.method, f.path, String(t), hex(sha256(toBytes(f.body))), f.clientIp];
  if (parts.some((p) => /[\r\n]/.test(p))) throw new Error('a line break in a signed field');
  return parts.join('\n');
}
const mac = (key: Uint8Array, f: Forwarded, t: number) => hmac(sha256, key, toBytes(message(f, t)));

/** The value of `x-cr-auth`. `now` in unix seconds. */
export function signForwarded(key: Uint8Array, f: Forwarded, now: number): string {
  if (key.length < 32) throw new Error('the forwarder key must have at least 32 bytes');
  const t = Math.floor(now);
  return `t=${t},mac=${hex(mac(key, f, t))}`;
}
export function isForwarded(key: Uint8Array, f: Forwarded, header: string | undefined, now: number): boolean {
  const m = /^t=(\d{1,12}),mac=([0-9a-f]{64})$/.exec(header ?? '');
  if (!m || key.length < 32 || Math.abs(now - Number(m[1])) > AUTH_MAX_SKEW) return false;
  let want: string;
  try {
    want = hex(mac(key, f, Number(m[1])));
  } catch {
    return false;
  }
  let differs = 0; // in the same time wherever the first difference is
  for (let i = 0; i < want.length; i++) differs |= want.charCodeAt(i) ^ m[2]!.charCodeAt(i);
  return differs === 0;
}
