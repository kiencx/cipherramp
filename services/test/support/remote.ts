// Serves in-memory fakes over local HTTP, so that a process under test can be killed while the chains live on.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { DeskChain } from '../../src/bsc/chain.ts';
import type { Fhe } from '../../src/bsc/fhe.ts';
import { DESK, FakeDesk } from './fakes.ts';

export const pack = (v: unknown, indent?: number) => JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? { $big: x.toString() } : x), indent);
export const unpack = (s: string) => JSON.parse(s, (_, x) => (x && typeof x === 'object' && '$big' in x ? BigInt(x.$big) : x));

/** Serves the methods of `targets`; the first one that has the method answers. `scanNow` reads the `scan` property. */
export async function serve(...targets: object[]): Promise<{ url: string; server: Server }> {
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', async () => {
      const { method, args } = unpack(body) as { method: string; args: unknown[] };
      try {
        const target = targets.find((t) => method in t || (method === 'scanNow' && 'scan' in t)) as Record<string, (...a: unknown[]) => unknown>;
        const result = method === 'scanNow' ? target.scan : await target[method]!(...args);
        res.end(pack({ result: result ?? null }));
      } catch (e) {
        res.end(pack({ error: (e as Error).message }));
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server };
}

/** Calls the methods of what `serve` serves. `local` holds what must not go over the wire. */
export function remote<T extends object>(url: string, local: Partial<T> = {}): T {
  return new Proxy(local as T, {
    get(own, method: string) {
      if (method in own) return own[method as keyof T];
      if (method === 'then') return undefined;
      return async (...args: unknown[]) => {
        const r = unpack(await (await fetch(url, { method: 'POST', body: pack({ method, args }) })).text()) as { result: unknown; error?: string };
        if (r.error) throw new Error(r.error);
        return r.result;
      };
    },
  });
}

export function remoteDesk(url: string): DeskChain & Fhe & Pick<FakeDesk, 'waitUntil'> {
  const desk = new FakeDesk(); // signs in this process; keys do not travel
  return remote<DeskChain & Fhe & Pick<FakeDesk, 'waitUntil'>>(url, { desk: DESK, sign: desk.sign.bind(desk), close: () => {} });
}
