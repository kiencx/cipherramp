// cr-api's door: HTTPS, only for the website's forwarder. DESIGN-G2 sections 5.3 and 6.1.
// A request without a valid mark of the forwarder gets 404, whatever it asks for, and reaches nothing behind this file.
import { createServer as plainServer, type IncomingMessage, type RequestListener, type Server, type ServerResponse } from 'node:http';
import { createServer as tlsServer } from 'node:https';
import { RUN_ID } from '../../../protocol/api.ts';
import { AUTH_HEADER, CLIENT_IP_HEADER, isForwarded } from '../../../protocol/forwarder.ts';
import type { Log } from '../core/loop.ts';
import { errorText } from '../core/util.ts';
import type { ApiService } from './service.ts';

const MAX_BODY = 4096;
/** Far more than the forwarder ever holds open. Whoever opens more waits outside, before the first byte costs anything. */
export const MAX_CONNECTIONS = 200;
/** For a whole request, which is at most a few kilobytes. Node looks at them every `connectionsCheckingInterval`. */
const TIMES = { requestTimeout: 5_000, headersTimeout: 4_000, connectionsCheckingInterval: 1_000 };

export interface DoorOptions {
  /** The key shared with the forwarder. */
  key: Uint8Array;
  /** Null: plain HTTP, for tests on this machine only. */
  tls: { key: string; cert: string } | null;
  log: Log;
  now?: () => number;
}

/** Null when it is too long or broken off. */
function bodyOf(req: IncomingMessage): Promise<string | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size <= MAX_BODY) chunks.push(c);
    });
    req.on('end', () => resolve(size > MAX_BODY ? null : Buffer.concat(chunks).toString('utf8')));
    req.on('error', () => resolve(null));
    req.on('close', () => resolve(null));
  });
}
const one = (v: string | string[] | undefined): string | undefined => (Array.isArray(v) ? undefined : v);

export function apiServer(service: Pick<ApiService, 'tooMany' | 'status' | 'create' | 'get' | 'pay' | 'leave'>, o: DoorOptions): Server {
  const now = o.now ?? Date.now;
  const answer = (res: ServerResponse, status: number, body: unknown) => {
    const text = JSON.stringify(body);
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text), 'cache-control': 'no-store' });
    res.end(text);
  };
  const route = (method: string, path: string, body: string, secret: string | null, ip: string): { status: number; body: unknown } => {
    const url = new URL(path, 'http://x');
    const at = `${method} ${url.pathname}`;
    const parsed = () => {
      try {
        return JSON.parse(body) as unknown;
      } catch {
        return null;
      }
    };
    if (at === 'GET /api/status') return service.status();
    if (at === 'POST /api/runs') return service.create(parsed(), ip);
    const [, id, act] = /^\/api\/runs\/([^/]+)(?:\/(pay|leave))?$/.exec(url.pathname) ?? [];
    if (id && RUN_ID.test(id)) {
      if (method === 'GET' && !act) {
        const after = Number(url.searchParams.get('after') ?? 0);
        return Number.isSafeInteger(after) && after >= 0 ? service.get(id, after, secret) : { status: 400, body: { error: 'after must be a whole number' } };
      }
      if (method === 'POST' && act === 'pay') return service.pay(id, secret);
      if (method === 'POST' && act === 'leave') return service.leave(id, secret);
    }
    return { status: 404, body: { error: 'not found' } };
  };
  const listener: RequestListener = async (req, res) => {
    const { method = '', url = '' } = req;
    try {
      const body = await bodyOf(req);
      const clientIp = one(req.headers[CLIENT_IP_HEADER]) ?? '';
      if (body === null || !isForwarded(o.key, { method, path: url, body, clientIp }, one(req.headers[AUTH_HEADER]), now() / 1000)) return answer(res, 404, { error: 'not found' });
      const retryAt = service.tooMany(clientIp);
      if (retryAt !== null) return answer(res, 429, { scope: 'visitor', retryAt });
      const secret = /^Bearer (0x[0-9a-f]{64})$/.exec(req.headers.authorization ?? '')?.[1] ?? null;
      const a = route(method, url, body, secret, clientIp);
      answer(res, a.status, a.body);
    } catch (e) {
      o.log('request-failed', { error: errorText(e) });
      if (!res.headersSent) answer(res, 500, { error: 'internal error' });
    }
  };
  const limits = { ...TIMES, maxHeaderSize: 8192 };
  const server = o.tls ? tlsServer({ ...limits, ...o.tls, minVersion: 'TLSv1.2', handshakeTimeout: TIMES.headersTimeout }, listener) : plainServer(limits, listener);
  server.maxConnections = MAX_CONNECTIONS;
  server.on('clientError', (_, socket) => socket.destroy());
  return server;
}
