import { formatUnits } from 'viem';

/** Decimal text with every digit that matters and no trailing zeros. */
export const zec = (zat: bigint) => formatUnits(zat, 8);
export const usd = (base: bigint) => formatUnits(base, 6);
export const bnb = (wei: bigint) => formatUnits(wei, 18);
/** Two decimals, rounded to nearest: only for the limits block, never for a run's own numbers. */
export const usdRound = (base: bigint) => {
  const cents = (base + 5_000n) / 10_000n;
  return cents % 100n === 0n ? String(cents / 100n) : `${cents / 100n}.${String(cents % 100n).padStart(2, '0')}`;
};
export const group = (n: number) => n.toLocaleString('en-US');
/** `0x6099…a93e` */
export const short = (s: string, head = s.startsWith('0x') ? 6 : 4, tail = 4) => (s.length <= head + tail + 1 ? s : `${s.slice(0, head)}…${s.slice(-tail)}`);

const two = (n: number) => String(n).padStart(2, '0');
export const clock = (ms: number, seconds = false) => {
  const d = new Date(ms);
  return `${two(d.getUTCHours())}:${two(d.getUTCMinutes())}${seconds ? `:${two(d.getUTCSeconds())}` : ''}`;
};
export const date = (ms: number) => new Date(ms).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
export const mmss = (seconds: number) => `${two(Math.floor(Math.max(0, seconds) / 60))}:${two(Math.floor(Math.max(0, seconds) % 60))}`;
/** Rounded up to half a minute, for times that are only estimates (docs/DESIGN-G2.md 7.2). */
export const about = (seconds: number) => mmss(Math.ceil(Math.max(0, seconds) / 30) * 30);
export const errorText = (e: unknown): string => {
  const x = e as { shortMessage?: string; message?: string } | null;
  return (x?.shortMessage ?? x?.message ?? String(e)).split('\n')[0]!.slice(0, 200).replace(/\.+$/, ''); // the page sets its own full stop
};
