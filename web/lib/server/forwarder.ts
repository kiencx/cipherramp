// The way from this site to the desk's machine: docs/DESIGN-G2.md 5.3. Only the calls of 6.1 pass, over TLS that is
// pinned to the machine's own certificate, each with a MAC. Nothing of a visitor's request goes on except what is named
// here, and nothing of the machine's answer comes back except its status and its JSON.
import https from 'node:https';
import { isIP } from 'node:net';
import { PUBLISHED_CHECKERS } from '@cipherramp/protocol/constants';
import { AUTH_HEADER, CLIENT_IP_HEADER, signForwarded } from '@cipherramp/protocol/forwarder';

export interface Backend {
  url: URL;
  /** The machine's certificate. It is the only one accepted. */
  cert: string;
  key: Uint8Array;
}
/** All time a call may take, a second try included: the answer must be there within 9 s. */
export const TIMEOUT_MS = 8_000;
export const MAX_BODY = 2_048;
const MAX_ANSWER = 256 * 1024;
const PASSED_STATUS = new Set([200, 201, 202, 400, 404, 409, 429, 503]);

/** Null when the site has no desk: then every call is answered 503. A half-set configuration is an error in the log. */
export function backendFrom(env: Record<string, string | undefined>): Backend | null {
  const { BACKEND_URL: url, BACKEND_CERT_PEM: pem, BACKEND_HMAC_KEY: key } = env;
  if (!url && !pem && !key) return null;
  try {
    const u = new URL(url ?? '');
    if (u.protocol !== 'https:' || u.pathname !== '/' || u.search || u.username) throw new Error('BACKEND_URL must be https://host:port');
    // Some dashboards keep line breaks as \n.
    const cert = (pem ?? '').replaceAll('\\n', '\n');
    if (!cert.includes('BEGIN CERTIFICATE') || cert.includes('PRIVATE KEY')) throw new Error('BACKEND_CERT_PEM must be the certificate and nothing else');
    if (!/^(0x)?[0-9a-f]{64}$/i.test(key ?? '')) throw new Error('BACKEND_HMAC_KEY must be 32 bytes in hex');
    return { url: u, cert, key: Buffer.from(key!.replace(/^0x/, ''), 'hex') };
  } catch (e) {
    console.error(`forwarder: ${(e as Error).message}`);
    return null;
  }
}

const ID = '[0-9a-f]{32}';
const ALLOWED: [method: string, path: RegExp, query: RegExp][] = [
  ['GET', /^\/api\/status$/, /^$/],
  ['POST', /^\/api\/runs$/, /^$/],
  ['GET', new RegExp(`^/api/runs/${ID}$`), /^(\?after=\d{1,9})?$/],
  ['POST', new RegExp(`^/api/runs/${ID}/(pay|leave)$`), /^$/],
];
export const isAllowed = (method: string, path: string, query: string): boolean => ALLOWED.some(([m, p, q]) => m === method && p.test(path) && q.test(query));

const json = (status: number, body: string, cache = 'no-store') => new Response(body, { status, headers: { 'content-type': 'application/json', 'cache-control': cache } });
const problem = (status: number, error: string) => json(status, JSON.stringify({ error }));

/** The visitor's address as the host saw it. Outside Vercel the header is whatever the visitor wrote, so it is not used. */
export function clientIp(headers: Headers, onVercel: boolean): string {
  const first = (onVercel ? (headers.get('x-forwarded-for') ?? '') : '').split(',')[0]!.trim();
  return isIP(first) ? first : '0.0.0.0';
}

/** The body as text, or null when it is longer than allowed. Never holds more than the limit in memory. */
async function readBody(request: Request): Promise<string | null> {
  if (Number(request.headers.get('content-length') ?? 0) > MAX_BODY) return null;
  const parts: Uint8Array[] = [];
  let size = 0;
  const reader = request.body?.getReader();
  if (!reader) return '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(parts).toString('utf8');
    size += value.length;
    if (size > MAX_BODY) {
      await reader.cancel();
      return null;
    }
    parts.push(value);
  }
}

interface Call {
  method: string;
  path: string;
  body: string;
  headers: Record<string, string>;
}
function send(b: Backend, agent: https.Agent, call: Call, signal: AbortSignal): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        host: b.url.hostname.replace(/^\[|\]$/g, ''), port: b.url.port || 443, method: call.method, path: call.path, headers: call.headers, agent, signal,
        ca: b.cert, rejectUnauthorized: true, minVersion: 'TLSv1.2',
      },
      (res) => {
        const parts: Buffer[] = [];
        let size = 0;
        res.on('data', (c: Buffer) => {
          size += c.length;
          if (size > MAX_ANSWER) req.destroy(new Error('the answer is too long'));
          else parts.push(c);
        });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(parts).toString('utf8') }));
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    req.end(call.body);
  });
}

export function makeForwarder(backend: Backend | null, { onVercel = false, timeoutMs = TIMEOUT_MS, log = (line: string) => console.error(line) } = {}) {
  const agent = new https.Agent({ keepAlive: true, maxSockets: 50 });
  return async function forward(request: Request): Promise<Response> {
    const { pathname: path, search } = new URL(request.url);
    const { method } = request;
    if (!isAllowed(method, path, search)) return problem(404, 'not found');
    // A page of another site cannot start runs through its visitors: such a call would need a preflight, which nobody
    // here answers, and browsers say where a request comes from.
    const from = request.headers.get('sec-fetch-site');
    if (from !== null && from !== 'same-origin' && !(method === 'GET' && from === 'none')) return problem(404, 'not found');
    let body = '';
    if (method === 'POST') {
      if (!/^application\/json\b/i.test(request.headers.get('content-type') ?? '')) return problem(400, 'the body must be JSON');
      const read = await readBody(request);
      if (read === null) return problem(413, 'the body is too long');
      body = read;
      let plain: string;
      try {
        plain = JSON.stringify(JSON.parse(body)).toLowerCase(); // without escapes
      } catch {
        return problem(400, 'the body must be JSON');
      }
      // Everybody can read what this address may read. The desk refuses it too; here it holds as soon as the key is on the site.
      if (PUBLISHED_CHECKERS.some((a) => plain.includes(a.slice(2).toLowerCase()))) return problem(400, 'that is the address whose key this website publishes');
    }
    if (!backend) return problem(503, 'the live desk is not connected');
    const target = path + search;
    const ip = clientIp(request.headers, onVercel);
    const secret = /^Bearer 0x[0-9a-f]{64}$/.exec(request.headers.get('authorization') ?? '')?.[0];
    const signal = AbortSignal.timeout(timeoutMs);
    for (let left = method === 'GET' ? 1 : 0; ; left--) {
      try {
        const headers = {
          [AUTH_HEADER]: signForwarded(backend.key, { method, path: target, body, clientIp: ip }, Date.now() / 1000), [CLIENT_IP_HEADER]: ip, accept: 'application/json',
          ...(method === 'POST' ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) } : {}), ...(secret ? { authorization: secret } : {}),
        };
        const r = await send(backend, agent, { method, path: target, body, headers }, signal);
        if (!PASSED_STATUS.has(r.status)) throw new Error(`the desk answered ${r.status}`);
        const clean = JSON.stringify(JSON.parse(r.body)); // never anything but JSON to the visitor
        return json(r.status, clean, r.status === 200 && path === '/api/status' ? 'public, max-age=0, s-maxage=3' : 'no-store');
      } catch (e) {
        if (left > 0 && !signal.aborted) continue;
        // No path, address or body in the log: a run id or an IP address does not belong there.
        log(`forwarder: ${method} failed: ${(e as NodeJS.ErrnoException).code ?? (e as Error).name}`);
        return problem(503, 'the live desk is not answering');
      }
    }
  };
}
