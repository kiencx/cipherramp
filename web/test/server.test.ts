// The forwarder against a TLS server of the test's own, and the Zcash routes. Certificates and keys are made here,
// in a temporary folder that is removed again.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isForwarded } from '@cipherramp/protocol/forwarder';
import { PUBLISHED_CHECKERS } from '@cipherramp/protocol/constants';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Backend, backendFrom, isAllowed, makeForwarder, MAX_BODY } from '../lib/server/forwarder';
import { GrpcError } from '@cipherramp/protocol/lightwalletd';
import { type Ask, LIMIT_MS, SECOND_TRY_MS, tip, transaction, twice, type ZcashReader } from '../lib/server/zcash';

const dir = mkdtempSync(join(tmpdir(), 'cr-forwarder-'));
const made = (name: string, san: string) => {
  const [key, cert] = [join(dir, `${name}.key`), join(dir, `${name}.pem`)];
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '2', '-subj', `/CN=${name}`, '-addext', `subjectAltName=${san}`, '-keyout', key, '-out', cert], { stdio: 'ignore' });
  return { key: readFileSync(key, 'utf8'), cert: readFileSync(cert, 'utf8') };
};
interface Got {
  method: string;
  url: string;
  headers: IncomingMessage['headers'];
  body: string;
}
let answer: (req: Got, res: ServerResponse) => void;
let got: Got[] = [];
const servers: https.Server[] = [];
const listen = async (tls: { key: string; cert: string }) => {
  const s = https.createServer(tls, (req, res) => {
    const parts: Buffer[] = [];
    req.on('data', (c: Buffer) => parts.push(c));
    req.on('end', () => {
      const g = { method: req.method!, url: req.url!, headers: req.headers, body: Buffer.concat(parts).toString() };
      got.push(g);
      answer(g, res);
    });
  });
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  return new URL(`https://127.0.0.1:${(s.address() as AddressInfo).port}`);
};
const key = crypto.getRandomValues(new Uint8Array(32));
const right = made('right', 'IP:127.0.0.1');
let good: Backend;
let logs: string[] = [];
const ID = 'ab'.repeat(16);
const SECRET = `Bearer 0x${'cd'.repeat(32)}`;
const via = (b: Backend | null, o = {}) => makeForwarder(b, { onVercel: true, log: (l: string) => void logs.push(l), ...o });
const ask = (path: string, init: RequestInit = {}) => new Request(`https://site.example${path}`, init);
const post = (path: string, body: BodyInit = '{}', headers: Record<string, string> = {}) => ask(path, { method: 'POST', body, headers: { 'content-type': 'application/json', ...headers } });
const json = (body: unknown, status = 200) => (_: Got, res: ServerResponse) => void res.writeHead(status, { 'set-cookie': 'a=b', 'x-powered-by': 'desk' }).end(JSON.stringify(body));

beforeAll(async () => {
  good = { url: await listen(right), cert: right.cert, key };
});
beforeEach(() => {
  got = [];
  logs = [];
  answer = json({ ok: 1 });
});
afterAll(() => {
  for (const s of servers) {
    s.closeAllConnections();
    s.close();
  }
  rmSync(dir, { recursive: true });
});

describe('the forwarder', () => {
  it('lets only the calls of 6.1 through', async () => {
    const yes: [string, string][] = [['GET', '/api/status'], ['POST', '/api/runs'], ['GET', `/api/runs/${ID}`], ['GET', `/api/runs/${ID}?after=12`], ['POST', `/api/runs/${ID}/pay`], ['POST', `/api/runs/${ID}/leave`]];
    const no: [string, string][] = [
      ['POST', '/api/status'], ['GET', '/api/runs'], ['GET', '/api/status?x=1'], ['GET', `/api/runs/${ID}?after=-1`], ['GET', `/api/runs/${ID}?after=1&b=2`], ['GET', `/api/runs/${ID}/pay`],
      ['DELETE', `/api/runs/${ID}`], ['GET', `/api/runs/${ID.toUpperCase()}`], ['GET', '/api/runs/../status'], ['GET', '/api/admin'], ['GET', '/api/status/'], ['GET', '/api/%73tatus'],
      ['GET', `/api/runs/${ID}%2Fpay`], ['POST', `/api/runs/${ID}/pay?x`], ['GET', '/metrics'], ['PUT', '/api/runs'],
    ];
    const split = (p: string) => p.split(/(?=\?)/) as [string, string?];
    for (const [m, p] of yes) expect(isAllowed(m, split(p)[0], split(p)[1] ?? ''), `${m} ${p}`).toBe(true);
    for (const [m, p] of no) {
      expect(isAllowed(m, split(p)[0], split(p)[1] ?? ''), `${m} ${p}`).toBe(false);
      if (p !== '/api/runs/../status') expect((await via(good)(ask(p, { method: m }))).status, p).toBe(404);
    }
    expect(got).toHaveLength(0);
  });
  it('signs what it sends, and sends nothing else of the visitor', async () => {
    const body = JSON.stringify({ mode: 'own', text: 'é' });
    const r = await via(good)(post('/api/runs', body, { 'x-forwarded-for': '203.0.113.9, 10.0.0.1', cookie: 'secret=1', 'user-agent': 'me', referer: 'https://x', 'x-cr-auth': 'forged', 'x-cr-client-ip': '1.1.1.1', authorization: SECRET }));
    expect(r.status).toBe(200);
    const g = got[0]!;
    expect(g.body).toBe(body);
    expect(Object.keys(g.headers).sort()).toEqual(['accept', 'authorization', 'connection', 'content-length', 'content-type', 'host', 'x-cr-auth', 'x-cr-client-ip']);
    expect(g.headers['x-cr-client-ip']).toBe('203.0.113.9');
    const call = { method: g.method, path: g.url, body: g.body, clientIp: '203.0.113.9' };
    const header = g.headers['x-cr-auth'] as string;
    const now = Date.now() / 1000;
    expect(isForwarded(key, call, header, now)).toBe(true);
    for (const other of [{ path: '/api/status' }, { method: 'GET' }, { body: '{}' }, { clientIp: '1.1.1.1' }]) expect(isForwarded(key, { ...call, ...other }, header, now)).toBe(false);
    expect(isForwarded(new Uint8Array(32), call, header, now)).toBe(false);
  });
  it('signs the query too, and passes a run secret only when it has the form of one', async () => {
    await via(good)(ask(`/api/runs/${ID}?after=3`, { headers: { authorization: 'Basic abc' } }));
    const g = got[0]!;
    expect(g.headers.authorization).toBeUndefined();
    expect(isForwarded(key, { method: 'GET', path: `/api/runs/${ID}?after=3`, body: '', clientIp: '0.0.0.0' }, g.headers['x-cr-auth'] as string, Date.now() / 1000)).toBe(true);
  });
  it('believes x-forwarded-for on Vercel only', async () => {
    await via(good, { onVercel: false })(ask('/api/status', { headers: { 'x-forwarded-for': '203.0.113.9' } }));
    await via(good)(ask('/api/status', { headers: { 'x-forwarded-for': 'no address' } }));
    expect(got.map((g) => g.headers['x-cr-client-ip'])).toEqual(['0.0.0.0', '0.0.0.0']);
  });
  it('gives back status and JSON, no header of the machine', async () => {
    answer = json({ error: 'full', retryAt: 5 }, 429);
    const r = await via(good)(post('/api/runs'));
    expect([r.status, await r.json()]).toEqual([429, { error: 'full', retryAt: 5 }]);
    expect([...r.headers.keys()].sort()).toEqual(['cache-control', 'content-type']);
    expect(r.headers.get('cache-control')).toBe('no-store');
    answer = json({ ok: 1 });
    expect((await via(good)(ask('/api/status'))).headers.get('cache-control')).toBe('public, max-age=0, s-maxage=3');
    expect((await via(good)(ask(`/api/runs/${ID}`))).headers.get('cache-control')).toBe('no-store');
  });
  it('accepts the pinned certificate and no other', async () => {
    const other = made('other', 'IP:127.0.0.1');
    const named = made('named', 'DNS:elsewhere.test');
    for (const b of [{ ...good, cert: other.cert }, { ...good, url: await listen(named), cert: named.cert }]) expect((await via(b)(ask('/api/status'))).status).toBe(503);
    expect(got).toHaveLength(0);
  });
  it('refuses long, foreign and malformed bodies before the machine sees them', async () => {
    const f = via(good);
    const long = `"${'x'.repeat(MAX_BODY)}"`;
    const stream = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(long)); c.close(); } });
    expect((await f(post('/api/runs', long))).status).toBe(413);
    expect((await f(new Request('https://site.example/api/runs', { method: 'POST', body: stream, duplex: 'half', headers: { 'content-type': 'application/json' } } as RequestInit))).status).toBe(413);
    expect((await f(post('/api/runs', '{'))).status).toBe(400);
    expect((await f(post('/api/runs', '{}', { 'content-type': 'text/plain' }))).status).toBe(400);
    for (const from of ['cross-site', 'same-site', 'none']) expect((await f(post('/api/runs', '{}', { 'sec-fetch-site': from }))).status).toBe(404);
    expect(got).toHaveLength(0);
    expect((await f(post('/api/runs', '{}', { 'sec-fetch-site': 'same-origin' }))).status).toBe(200);
  });
  it.each(PUBLISHED_CHECKERS)('starts no order for %s, whose key the site publishes or did, however it is written', async (plain) => {
    const f = via(good);
    const other = `0x${'12'.repeat(20)}`;
    const at = plain.search(/[a-f][0-9a-fA-F]*$/); // a letter: the escape of a digit ends in that digit
    const escaped = `${plain.slice(0, at)}\\u00${plain.charCodeAt(at).toString(16)}${plain.slice(at + 1)}`;
    expect(escaped.toLowerCase()).not.toContain(plain.slice(2).toLowerCase());
    for (const a of [plain, plain.toLowerCase(), `0x${plain.slice(2).toUpperCase()}`, escaped]) {
      for (const body of [`{"recipient":"${other}","checker":"${a}"}`, `{"recipient":"${a}","checker":"${other}"}`]) expect((await f(post('/api/runs', body))).status, body).toBe(400);
    }
    expect(got).toHaveLength(0);
    expect((await f(post('/api/runs', `{"recipient":"${other}","checker":"${other}"}`))).status).toBe(200);
  });
  it('a silent machine costs a bounded time, and a POST is never repeated', async () => {
    answer = () => {};
    const t = Date.now();
    for (const r of await Promise.all([via(good, { timeoutMs: 400 })(ask('/api/status')), via(good, { timeoutMs: 400 })(post('/api/runs'))])) expect(r.status).toBe(503);
    expect(Date.now() - t).toBeLessThan(1_500);
    got = [];
    answer = (g, res) => (got.length === 1 ? res.destroy() : json({ ok: g.method })(g, res));
    expect((await via(good)(ask('/api/status'))).status).toBe(200);
    expect(got).toHaveLength(2);
    got = [];
    expect((await via(good)(post('/api/runs'))).status).toBe(503);
    expect(got).toHaveLength(1);
  });
  it('turns what is not JSON, too long or unexpected into 503, and logs no address, path or body', async () => {
    const f = via(good);
    for (const a of [
      (_: Got, r: ServerResponse) => void r.end('<html>'), (_: Got, r: ServerResponse) => void r.end(`"${'x'.repeat(300_000)}"`), json({ stack: 'secret' }, 500), json({}, 302),
    ]) {
      answer = a;
      const r = await f(post(`/api/runs/${ID}/pay`, '{"a":"private"}', { 'x-forwarded-for': '203.0.113.9' }));
      expect([r.status, await r.json()]).toEqual([503, { error: 'the live desk is not answering' }]);
    }
    expect(logs.length).toBeGreaterThan(3);
    expect(logs.join()).not.toMatch(/203\.0|private|abab|secret/);
  });
  it('is off without a machine, and with half a configuration', async () => {
    expect((await via(null)(ask('/api/status'))).status).toBe(503);
    const env = { BACKEND_URL: 'https://203.0.113.9:8443', BACKEND_CERT_PEM: right.cert.replaceAll('\n', '\\n'), BACKEND_HMAC_KEY: 'ab'.repeat(32) };
    expect(backendFrom(env)).toMatchObject({ cert: right.cert });
    expect(backendFrom({})).toBeNull();
    const error = console.error;
    console.error = () => {};
    for (const bad of [{ BACKEND_URL: 'http://203.0.113.9' }, { BACKEND_URL: undefined }, { BACKEND_CERT_PEM: right.key }, { BACKEND_HMAC_KEY: 'ab' }]) expect(backendFrom({ ...env, ...bad }), JSON.stringify(bad)).toBeNull();
    console.error = error;
  });
});

describe('/api/zcash', () => {
  const [tx, block] = ['ab'.repeat(32), 'cd'.repeat(32)];
  const reader = (o: Partial<ZcashReader> = {}): ZcashReader => ({ latest: async () => ({ height: 100, hash: block }), txHeight: async () => 90, blockHash: async () => block, ...o });
  const z = (o: Partial<ZcashReader> = {}): Ask => twice(() => reader(o));
  it('answers height and place, cached for five seconds', async () => {
    const r = await tip(z());
    expect([await r.json(), r.headers.get('cache-control')]).toEqual([{ tip: 100 }, 'public, max-age=0, s-maxage=5']);
    expect(await (await transaction(z(), tx)).json()).toEqual({ height: 90, blockHash: block, tip: 100 });
    expect(await (await transaction(z({ txHeight: async () => null }), tx)).json()).toEqual({ height: null, blockHash: null, tip: 100 });
  });
  it('has no guess when the server is down or answers nonsense, and does not keep the failure', async () => {
    const error = console.error;
    console.error = () => {};
    for (const bad of [z({ latest: async () => Promise.reject(new Error('down')) }), z({ latest: async () => ({ height: 0, hash: '' }) }), z({ blockHash: async () => 'x' })]) {
      const r = await transaction(bad, tx);
      expect([r.status, r.headers.get('cache-control')]).toEqual([503, 'no-store']);
    }
    console.error = error;
    for (const id of ['x', tx.toUpperCase(), `${tx}0`]) expect((await transaction(z(), id)).status).toBe(404);
  });
  it('names the failure of the second try in the log: the first can be an old connection', async () => {
    const said = vi.spyOn(console, 'error').mockImplementation(() => {});
    const errors = [new GrpcError(1, 'old'), new GrpcError(14, 'down')];
    expect((await tip(twice(() => {
      const e = errors.shift()!;
      return reader({ latest: () => Promise.reject(e) });
    }))).status).toBe(503);
    expect(said.mock.calls).toEqual([['zcash: grpc status 14']]);
    said.mockRestore();
  });
  describe('a connection that is slow or dead', () => {
    const silent = () => new Promise<never>(() => {});
    const after = <T>(ms: number, v: T) => new Promise<T>((r) => setTimeout(() => r(v), ms));
    /** Each connection answers `latest` as the list says, the last entry for all that follow. */
    function connections(...how: (() => Promise<{ height: number; hash: string }>)[]) {
      const log = { opened: 0, closed: [] as number[] };
      const ask = twice(() => {
        const n = log.opened++;
        return reader({ latest: how[Math.min(n, how.length - 1)]!, close: () => void log.closed.push(n) });
      });
      return { ask, log };
    }
    const good = async () => ({ height: 100, hash: block });
    beforeEach(() => void vi.useFakeTimers());
    afterEach(() => void vi.useRealTimers());
    it('is asked once more over a new one, which is kept', async () => {
      const { ask, log } = connections(silent, good);
      const r = transaction(ask, tx);
      await vi.advanceTimersByTimeAsync(SECOND_TRY_MS - 1);
      expect(log.opened).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect((await r).status).toBe(200);
      expect((await transaction(ask, tx)).status).toBe(200);
      expect(log).toEqual({ opened: 2, closed: [0] });
    });
    it('at once when the first fails', async () => {
      const { ask, log } = connections(async () => Promise.reject(new Error('reset')), good);
      expect((await transaction(ask, tx)).status).toBe(200);
      expect((await transaction(ask, tx)).status).toBe(200);
      expect(log).toEqual({ opened: 2, closed: [0] });
    });
    it('the first may still answer, when it was only slow', async () => {
      const { ask, log } = connections(() => after(5_000, { height: 100, hash: block }), silent);
      const r = transaction(ask, tx);
      await vi.advanceTimersByTimeAsync(5_000);
      expect((await r).status).toBe(200);
      expect(log.opened).toBe(2);
    });
    it('two questions at once open two new ones: the first to answer is kept, the other is closed', async () => {
      const { ask, log } = connections(silent, () => after(1_000, { height: 100, hash: block }), () => after(2_000, { height: 100, hash: block }));
      const both = [transaction(ask, tx), transaction(ask, tx)];
      await vi.advanceTimersByTimeAsync(SECOND_TRY_MS + 2_000);
      expect((await Promise.all(both)).map((r) => r.status)).toEqual([200, 200]);
      expect(log).toEqual({ opened: 3, closed: [0, 2] });
      const next = transaction(ask, tx);
      await vi.advanceTimersByTimeAsync(1_000);
      expect((await next).status).toBe(200);
      expect(log.opened).toBe(3); // over the one that was kept
    });
    it('a new one that fails is closed, and the slow first one is kept', async () => {
      const { ask, log } = connections(() => after(4_000, { height: 100, hash: block }), async () => Promise.reject(new Error('reset')));
      const r = transaction(ask, tx);
      await vi.advanceTimersByTimeAsync(4_000);
      expect((await r).status).toBe(200);
      expect(log).toEqual({ opened: 2, closed: [1] });
      const next = ask(async () => 'over the first');
      expect(await next).toBe('over the first');
      expect(log.opened).toBe(2);
    });
    it('a first one that fails after the new one has answered does not take that away', async () => {
      const { ask, log } = connections(() => after(4_000, 0).then(() => Promise.reject(new Error('reset'))), good);
      const r = transaction(ask, tx);
      await vi.advanceTimersByTimeAsync(4_000);
      expect((await r).status).toBe(200);
      expect((await transaction(ask, tx)).status).toBe(200);
      expect(log.opened).toBe(2);
      expect(log.closed).not.toContain(1);
    });
    it('when both fail, both are closed and the next question opens another', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const bad = async () => Promise.reject(new Error('reset'));
      const { ask, log } = connections(bad, bad, good);
      expect((await transaction(ask, tx)).status).toBe(503);
      expect(log).toEqual({ opened: 2, closed: [0, 1] });
      expect((await transaction(ask, tx)).status).toBe(200);
      expect(log.opened).toBe(3);
    });
    it('no third time, and an answer before the browser gives up', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const { ask, log } = connections(silent);
      const r = transaction(ask, tx);
      await vi.advanceTimersByTimeAsync(LIMIT_MS);
      expect((await r).status).toBe(503);
      expect(log.opened).toBe(2);
      expect(LIMIT_MS).toBeLessThan(10_000);
    });
  });
});
