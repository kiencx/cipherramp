// How many runs may begin: DESIGN-G2 section 7.2. Pure arithmetic, no clock and no I/O.
//
// The contract releases at most S orders per clock hour. A paid order is released within 20 minutes of its admission,
// so the releases of one clock hour come from the admissions of at most 80 minutes. Two token buckets, one per kind of
// run, admit at most `capacity + floor(80 / minutes per token)` in any 80 minutes; the plan keeps their sum within S.
// An own-wallet order that nobody paid gives its token back, so those are counted over the time it was away as well.
import { isIP } from 'node:net';

export const WINDOW_MIN = 80;
/** After so long an own-wallet order that nobody paid gives its token back: 36 blocks to pay in, and some to be sure. */
export const UNPAID_MIN = 20;
const MINUTE = 60_000;

export interface Bucket {
  /** 0: this kind of run is closed. */
  capacity: number;
  everyMs: number;
}
export interface Plan {
  demo: Bucket;
  own: Bucket;
}
/** From the contract's own `maxSettlesPerHour`. For one-button runs S = 20 gives 7 and one per 14 minutes, S = 12 gives 6 and one per 20. */
export function planFor(maxSettlesPerHour: number): Plan {
  const s = Math.max(0, Math.floor(maxSettlesPerHour));
  // Below 5 there is no room for both; the one-button run is what the site is for.
  const own: Bucket = s >= 16 ? { capacity: 4, everyMs: 30 * MINUTE } : { capacity: s >= 5 ? 1 : 0, everyMs: 60 * MINUTE };
  const room = s - inWindow(own, WINDOW_MIN + UNPAID_MIN);
  const capacity = room > 0 ? Math.max(1, Math.floor((3 * room) / 5)) : 0;
  const refill = room - capacity;
  return { own, demo: { capacity, everyMs: (refill > 0 ? Math.ceil(WINDOW_MIN / refill) : WINDOW_MIN + 1) * MINUTE } };
}
/** The most a bucket can admit in any 80 minutes. With tokens that come back, count the time an unpaid one was away too. */
export const inWindow = (b: Bucket, minutes = WINDOW_MIN): number => (b.capacity === 0 ? 0 : b.capacity + Math.floor((minutes * MINUTE) / b.everyMs));

export interface Level {
  tokens: number;
  at: number;
}
/** What is in the bucket now. Null: it was never used, so it is full. A lower capacity than before takes effect at once. */
export function levelAt(b: Bucket, l: Level | null, now: number): Level {
  if (!l) return { tokens: b.capacity, at: now };
  // A clock that was set back must not give anything away: the time already counted is not counted again.
  const passed = Math.max(0, now - l.at);
  return { tokens: Math.min(b.capacity, l.tokens + passed / b.everyMs), at: Math.max(now, l.at) };
}
/** The token of an order that can no longer be released. `out`: orders that still have theirs; together never more than the bucket holds. */
export const putBack = (b: Bucket, l: Level, out: number): Level => ({ ...l, tokens: Math.min(Math.max(0, b.capacity - out), l.tokens + 1) });
/** Adding up fractions of a token leaves dust; without this a visitor would wait a poll longer than was announced. */
const DUST = 1e-9;
export const take = (l: Level): Level | null => (l.tokens >= 1 - DUST ? { ...l, tokens: Math.max(0, l.tokens - 1) } : null);
/** When there will be `n` tokens; for more than the bucket holds, as if somebody took each as it comes. Null: never. */
export function readyAt(b: Bucket, l: Level, n = 1): number | null {
  if (b.capacity === 0) return null;
  return l.tokens >= n - DUST ? l.at : l.at + Math.ceil((n - l.tokens) * b.everyMs);
}

/** From admission to the block that mines the payment, for the estimate a waiting visitor sees. */
export const EXPECTED_RUN_MS = 150_000;
/**
 * When the visitor at `position` (1 is next) can expect to begin: the later of its token and its place, rounded up to
 * half a minute. `running`: admission times of the runs that hold a place.
 */
export function startEstimate(b: Bucket, l: Level, running: readonly number[], places: number, position: number, now: number): number | null {
  const token = readyAt(b, l, position);
  if (token === null) return null;
  const ends = running.map((at) => Math.max(now, at + EXPECTED_RUN_MS)).sort((x, y) => x - y);
  const behind = position - (places - ends.length); // so many have to end first
  const place = behind <= 0 ? now : (ends[Math.min(behind, ends.length) - 1] ?? now);
  const wait = Math.max(token, place) - now;
  return now + Math.ceil(wait / 30_000) * 30_000;
}

/** What counts as one visitor: an IPv4 address, or the /64 a provider gives to one connection. */
export function visitorNetwork(ip: string): string {
  const v4 = /^(?:::ffff:)?(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip)?.[1];
  if (v4 && isIP(v4) === 4) return v4;
  if (isIP(ip) !== 6) return 'unknown'; // all of them share one allowance
  // URL writes every form of an address in one way; `%zone` it does not take, and that never comes over the internet.
  let short: string;
  try {
    short = new URL(`http://[${ip}]`).hostname.slice(1, -1);
  } catch {
    return 'unknown';
  }
  const [head, tail] = short.split('::') as [string, string?];
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const full = tail === undefined ? left : [...left, ...Array<string>(8 - left.length - right.length).fill('0'), ...right];
  return `${full.slice(0, 4).join(':')}::/64`;
}
