// The door of cr-api: DESIGN-G2 section 5.3, and T-H4 as far as it concerns this side.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { request as plain, type RequestOptions, type Server } from 'node:http';
import { request as secure } from 'node:https';
import { type AddressInfo, connect, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AUTH_HEADER, CLIENT_IP_HEADER, signForwarded } from '../../../protocol/forwarder.ts';
import { apiServer, MAX_CONNECTIONS } from '../../src/api/http.ts';

const KEY = new Uint8Array(32).fill(7);
const RUN = 'ab'.repeat(16);
const SECRET = `0x${'cd'.repeat(32)}`;
let server: Server | null = null;
afterEach(() => {
  server?.closeAllConnections();
  server?.close();
});

/** Remembers what reached it. */
function service() {
  const calls: unknown[][] = [];
  const say = (name: string, status: number) => (...a: unknown[]) => (calls.push([name, ...a]), { status, body: { name } as never });
  let busy: number | null = null;
  return {
    calls, limit: (at: number) => void (busy = at),
    api: { tooMany: () => busy, status: say('status', 200), create: say('create', 201), get: say('get', 200), pay: say('pay', 202), leave: say('leave', 200) },
  };
}
async function open(s = service(), tls: { key: string; cert: string } | null = null, now?: () => number) {
  const logs: unknown[] = [];
  server = apiServer(s.api, { key: KEY, tls, log: (...a) => void logs.push(a), ...(now && { now }) });
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
  return { ...s, logs, port: (server.address() as AddressInfo).port };
}
interface Ask { method?: string; path: string; body?: string; ip?: string; key?: Uint8Array; at?: number; headers?: Record<string, string>; options?: RequestOptions & { ca?: string }; tls?: boolean; sign?: Partial<{ method: string; path: string; body: string; clientIp: string }> }
function ask(port: number, a: Ask) {
  const { method = 'GET', path, body = '', ip = '192.0.2.1' } = a;
  const mark = signForwarded(a.key ?? KEY, { method, path, body, clientIp: ip, ...a.sign }, a.at ?? Date.now() / 1000);
  return new Promise<{ status: number; body: unknown }>((resolve, reject) => {
    const r = (a.tls ? secure : plain)({ host: '127.0.0.1', port, method, path, headers: { [AUTH_HEADER]: mark, [CLIENT_IP_HEADER]: ip, ...a.headers }, ...a.options }, (res) => {
      let text = '';
      res.on('data', (c) => (text += c));
      res.on('end', () => resolve({ status: res.statusCode!, body: JSON.parse(text) }));
    });
    r.on('error', reject);
    r.end(body);
  });
}

describe('only what the forwarder marked comes in', () => {
  const path = `/api/runs/${RUN}/pay`;
  it.each([
    ['another key', { key: new Uint8Array(32).fill(8) }], ['a mark that is 61 s old', { at: Date.now() / 1000 - 62 }], ['a mark from the future', { at: Date.now() / 1000 + 63 }],
    ['a mark for another path', { sign: { path: '/api/status' } }], ['for another method', { sign: { method: 'GET' } }], ['for another body', { sign: { body: '{"a":1}' } }], ['for another visitor', { sign: { clientIp: '192.0.2.2' } }],
    ['no mark', { headers: { [AUTH_HEADER]: '' } }], ['nonsense', { headers: { [AUTH_HEADER]: 't=1,mac=zz' } }],
  ] as [string, Partial<Ask>][])('%s: 404, and nothing is done', async (_, over) => {
    const s = await open();
    expect(await ask(s.port, { method: 'POST', path, body: '{}', ...over })).toEqual({ status: 404, body: { error: 'not found' } });
    expect(s.calls).toEqual([]);
  });
  it('a body that is too long is not read to the service', async () => {
    const s = await open();
    expect((await ask(s.port, { method: 'POST', path: '/api/runs', body: 'x'.repeat(4097) })).status).toBe(404);
    expect(s.calls).toEqual([]);
  });
});

describe('whoever holds the door open', () => {
  /** A connection that sends `text` and then nothing. Resolves with the time until it is closed. */
  const dangling = (port: number, text: string) => new Promise<number>((resolve) => {
    const at = Date.now();
    const s = connect(port, '127.0.0.1', () => text && s.write(text));
    s.on('error', () => {});
    s.on('close', () => resolve(Date.now() - at));
  });
  it.each([
    ['nothing at all', ''], ['half a header', 'POST /api/runs HTTP/1.1\r\nhost: x\r\ncontent-le'], ['half a body', 'POST /api/runs HTTP/1.1\r\nhost: x\r\ncontent-length: 100\r\n\r\n{'],
  ])('with %s is cut off within seconds, and nothing is done', async (_, text) => {
    const s = await open();
    expect(await dangling(s.port, text)).toBeLessThan(8_500); // the limit is 5 s; Node looks every second
    expect(s.calls).toEqual([]);
  }, 15_000);
  it('with more connections than there are places is turned away, and there is room again when they are gone', async () => {
    const s = await open();
    const held = await Promise.all(Array.from({ length: MAX_CONNECTIONS }, () => new Promise<Socket>((r) => { const c = connect(s.port, '127.0.0.1', () => r(c)); c.on('error', () => {}); })));
    await expect(ask(s.port, { path: '/api/status' })).rejects.toThrow();
    for (const c of held) c.destroy();
    await expect.poll(() => ask(s.port, { path: '/api/status' }).then((r) => r.status, () => 0)).toBe(200);
  });
});

describe('the paths of 6.1', () => {
  it('reach what they name, with the secret and the visitor', async () => {
    const s = await open();
    const auth = { authorization: `Bearer ${SECRET}` };
    expect((await ask(s.port, { path: '/api/status' })).status).toBe(200);
    expect((await ask(s.port, { method: 'POST', path: '/api/runs', body: '{"a":1}' })).status).toBe(201);
    await ask(s.port, { method: 'POST', path: '/api/runs', body: '{' });
    await ask(s.port, { path: `/api/runs/${RUN}?after=4`, headers: auth });
    await ask(s.port, { path: `/api/runs/${RUN}` });
    await ask(s.port, { method: 'POST', path: `/api/runs/${RUN}/pay`, body: '{}', headers: auth });
    await ask(s.port, { method: 'POST', path: `/api/runs/${RUN}/leave`, body: '{}', headers: { authorization: 'Bearer nonsense' } });
    expect(s.calls).toEqual([
      ['status'], ['create', { a: 1 }, '192.0.2.1'], ['create', null, '192.0.2.1'], ['get', RUN, 4, SECRET], ['get', RUN, 0, null], ['pay', RUN, SECRET], ['leave', RUN, null],
    ]);
  });
  it('and no others', async () => {
    const s = await open();
    for (const [method, path] of [['GET', '/'], ['GET', '/api/runs'], ['DELETE', `/api/runs/${RUN}`], ['GET', `/api/runs/${RUN}/pay`], ['POST', `/api/runs/${RUN}`], ['GET', '/api/runs/../status'], ['GET', '/api/runs/ABAB'], ['POST', '/api/status'], ['GET', `/api/runs/${RUN}/x`]] as const) {
      const r = await ask(s.port, { method, path });
      expect(r.status === 404 || path.includes('..')).toBe(true);
    }
    for (const after of ['-1', '1.5', 'x', '1e99']) expect((await ask(s.port, { path: `/api/runs/${RUN}?after=${after}` })).status).toBe(400);
    expect(s.calls.filter(([n]) => n !== 'status')).toEqual([]);
  });
  it('too many requests: 429 with the time', async () => {
    const s = service();
    s.limit(123);
    const { port, calls } = await open(s);
    expect(await ask(port, { path: '/api/status' })).toEqual({ status: 429, body: { scope: 'visitor', retryAt: 123 } });
    expect(calls).toEqual([]);
  });
  it('an error inside says nothing about itself to the visitor', async () => {
    const s = service();
    s.api.status = () => { throw new Error('SQLITE_BUSY: secret detail'); };
    const { port, logs } = await open(s);
    expect(await ask(port, { path: '/api/status' })).toEqual({ status: 500, body: { error: 'internal error' } });
    expect(logs).toHaveLength(1);
  });
});

it('over TLS: the pinned certificate is accepted for its address, any other is not', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cr-tls-'));
  try {
    const make = (name: string) => {
      execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', join(dir, `${name}.key`), '-out', join(dir, `${name}.crt`), '-days', '2', '-subj', '/CN=cr-api', '-addext', 'subjectAltName=IP:127.0.0.1'], { stdio: 'ignore' });
      return { key: readFileSync(join(dir, `${name}.key`), 'utf8'), cert: readFileSync(join(dir, `${name}.crt`), 'utf8') };
    };
    const [ours, other] = [make('ours'), make('other')];
    const { port } = await open(service(), ours);
    expect((await ask(port, { path: '/api/status', tls: true, options: { ca: ours.cert } })).status).toBe(200);
    await expect(ask(port, { path: '/api/status', tls: true, options: { ca: other.cert } })).rejects.toThrow();
    await expect(ask(port, { path: '/api/status', tls: true })).rejects.toThrow();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
