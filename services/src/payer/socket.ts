// The Unix socket between cr-api and cr-payer: JSON over HTTP. Who may use it is decided by the file's mode and group.
import { chmodSync, existsSync, mkdirSync, unlinkSync } from 'node:fs';
import { createServer, request, type Server } from 'node:http';
import { connect } from 'node:net';
import { dirname } from 'node:path';
import type { Log } from '../core/loop.ts';
import { errorText } from '../core/util.ts';
import type { Accepted, Job, JobRequest, PayerHealth, PayerService } from './service.ts';

const MAX_BODY = 4096;

const inUse = (path: string) =>
  new Promise<boolean>((resolve) => {
    const s = connect(path);
    s.once('connect', () => (s.destroy(), resolve(true)));
    s.once('error', () => resolve(false));
  });

export async function servePayer(path: string, service: Pick<PayerService, 'accept' | 'job' | 'health' | 'split'>, log: Log): Promise<Server> {
  mkdirSync(dirname(path), { recursive: true });
  if (existsSync(path)) {
    if (await inUse(path)) throw new Error('another cr-payer listens on this socket');
    unlinkSync(path); // left by a process that was killed
  }
  const CODE = { new: 202, known: 200, refused: 400, conflict: 409, 'too-many': 429, 'not-ready': 503 } as const satisfies Record<Accepted['kind'], number>;
  const server = createServer({ requestTimeout: 10_000 }, (req, res) => {
    const answer = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) return void (answer(413, { error: 'too long' }), req.destroy());
      chunks.push(c);
    });
    req.on('error', () => {});
    req.on('end', () => {
      try {
        const what = `${req.method} ${req.url}`;
        if (what === 'GET /health') return answer(200, service.health());
        if (what === 'POST /split') {
          void service.split();
          return answer(202, {});
        }
        if (what === 'POST /jobs') {
          let job: JobRequest;
          try {
            job = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          } catch {
            return answer(400, { error: 'not JSON' });
          }
          const a = service.accept(job);
          return answer(CODE[a.kind], a);
        }
        const id = /^GET \/jobs\/(0x[0-9a-f]{64})$/.exec(what)?.[1];
        const job = id ? service.job(id) : null;
        return job ? answer(200, job) : answer(404, { error: 'not found' });
      } catch (e) {
        log('request-failed', { error: errorText(e) });
        if (!res.headersSent) answer(500, { error: 'internal error' });
      }
    });
  });
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(path, resolve));
  chmodSync(path, 0o660);
  return server;
}

/** What cr-api sees of the payer. Every call ends within `timeoutMs`; a payer that is down makes them throw. */
export interface PayerClient {
  accept(job: JobRequest): Promise<Accepted>;
  job(orderId: string): Promise<Job | null>;
  health(): Promise<PayerHealth>;
  split(): Promise<void>;
}
export function payerClient(path: string, timeoutMs = 5000): PayerClient {
  const call = (method: string, url: string, body?: unknown) =>
    new Promise<{ status: number; body: unknown }>((resolve, reject) => {
      const req = request({ socketPath: path, method, path: url, agent: false, headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(timeoutMs) }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('error', reject);
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode!, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
          } catch (e) {
            reject(e as Error);
          }
        });
      });
      req.on('error', reject);
      req.end(body === undefined ? undefined : JSON.stringify(body));
    });
  const good = (r: { status: number; body: unknown }) => {
    if (r.status >= 500) throw new Error(`the payer answered ${r.status}`);
    return r.body;
  };
  return {
    accept: async (job) => {
      const a = good(await call('POST', '/jobs', job)) as Accepted;
      if (typeof a?.kind !== 'string') throw new Error('the payer did not understand the job');
      return a;
    },
    job: async (id) => {
      const r = await call('GET', `/jobs/${id}`);
      return r.status === 404 ? null : (good(r) as Job);
    },
    health: async () => good(await call('GET', '/health')) as PayerHealth,
    split: async () => void good(await call('POST', '/split')),
  };
}
