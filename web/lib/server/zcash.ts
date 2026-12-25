// The Zcash height and the place of a transaction, read by this site itself from a public Zcash server, because a
// browser cannot ask one (docs/DESIGN-G2.md 6.1). Does not touch the desk's machine and works when that is down.
import { GrpcError, Lightwalletd } from '@cipherramp/protocol/lightwalletd';
import { LIGHTWALLETD } from '../config';

export interface ZcashReader {
  latest(): Promise<{ height: number; hash: string }>;
  txHeight(txid: string): Promise<number | null>;
  blockHash(height: number): Promise<string>;
  close?(): void;
}
/** Everything a visitor's question may take. The browser gives up after 10 s (lib/api.ts). */
export const LIMIT_MS = 9_000;
/** An answer usually takes 1 to 3 s. A first connection sometimes takes much longer, or never comes about. */
export const SECOND_TRY_MS = 3_000;
export const zcashReader = (): ZcashReader => new Lightwalletd(LIGHTWALLETD, { timeoutMs: LIMIT_MS, retryWaitsMs: [] });

export type Ask = <T>(read: (z: ZcashReader) => Promise<T>) => Promise<T>;
/**
 * Asks over the connection of the last question. When that fails, or is silent for three seconds, asks once more over a
 * new one, and takes whichever answers first; the first is not given up, because it may only be slow.
 */
export function twice(open: () => ZcashReader = zcashReader): Ask {
  let kept: ZcashReader | undefined;
  return async (read) => {
    const first = (kept ??= open());
    const one = read(first);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const slow = new Promise<'slow'>((r) => (timer = setTimeout(() => r('slow'), SECOND_TRY_MS)));
    const early = await Promise.race([one.then(() => 'answered', () => 'failed'), slow]);
    clearTimeout(timer);
    if (early === 'answered') return one;
    const fresh = open();
    const two = read(fresh);
    const drop = (z: ZcashReader) => {
      if (kept === z) kept = undefined;
      z.close?.();
    };
    void two.then(() => {
      if (kept !== undefined && kept !== first) return fresh.close?.(); // another question was faster
      if (kept === first) first.close?.();
      kept = fresh;
    }, () => drop(fresh));
    void one.catch(() => drop(first));
    return Promise.any([one, two]).catch((e: AggregateError) => Promise.reject(e.errors[1] as Error));
  };
}

const height = (n: number) => Number.isSafeInteger(n) && n > 0;
const answer = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { 'cache-control': status === 200 ? 'public, max-age=0, s-maxage=5' : 'no-store' } });

async function guarded(read: () => Promise<Response>): Promise<Response> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([read(), new Promise<never>((_, no) => (timer = setTimeout(() => no(new Error('timeout')), LIMIT_MS)))]);
  } catch (e) {
    console.error(`zcash: ${e instanceof GrpcError ? `grpc status ${e.code}` : (e as Error).name}`);
    return answer({ error: 'the public Zcash server is not answering' }, 503);
  } finally {
    clearTimeout(timer);
  }
}
export const tip = (ask: Ask): Promise<Response> =>
  guarded(() => ask(async (z) => {
    const t = await z.latest();
    if (!height(t.height)) throw new Error('no height');
    return answer({ tip: t.height });
  }));
/** `height` null: not known, in the mempool, or only on a fork. */
export const transaction = async (ask: Ask, txid: string): Promise<Response> => {
  if (!/^[0-9a-f]{64}$/.test(txid)) return answer({ error: 'not found' }, 404);
  return guarded(() => ask(async (z) => {
    const [t, at] = await Promise.all([z.latest(), z.txHeight(txid)]);
    if (!height(t.height) || (at !== null && !height(at))) throw new Error('no height');
    const blockHash = at === null ? null : await z.blockHash(at);
    if (blockHash !== null && !/^[0-9a-f]{64}$/.test(blockHash)) throw new Error('no hash');
    return answer({ height: at, blockHash, tip: t.height });
  }));
};
