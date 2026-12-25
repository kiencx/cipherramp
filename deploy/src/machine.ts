// What the tools on the machine share: where things are, how to ask cr-api, and copies of the databases to look into.
// Everything here runs on the server, from /opt/cipherramp/current/deploy/src.
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync, rmSync, statfsSync } from 'node:fs';
import { request } from 'node:https';
import { join } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import type { Status } from '../../protocol/api.ts';
import { AUTH_HEADER, CLIENT_IP_HEADER, signForwarded } from '../../protocol/forwarder.ts';
import { readSecret } from '../../services/src/core/config.ts';
import type { OrderState } from '../../services/src/desk/db.ts';

export const VAR = '/var/lib/cipherramp';
export const ETC = '/etc/cipherramp';
export const RUN = '/run/cipherramp';
export const FACTS = `${RUN}/doctor/facts.json`;
/** What cr-alert remembers. Written by a user without rights: nothing in it is an instruction. */
export const ALERT_STATE = `${VAR}/alert/state.json`;
export const NAMES = ['watcher', 'payer', 'api'] as const;
export type Name = (typeof NAMES)[number];
export const alive = (n: Name): string => `${RUN}/${n}/alive`;
/** Orders that hold dollars and have not ended. */
export const OPEN: readonly OrderState[] = ['RESERVE_SENT', 'RESERVED', 'PAYMENT_SEEN', 'CONFIRMED', 'SETTLE_SENT', 'EXPIRE_SENT'];
/** Each database with its owner, as setup.sh and the units make them. */
export const DATABASES = {
  desk: { path: `${VAR}/db/desk/desk.db`, user: 'cr-watcher', group: 'cr-desk', mode: 0o660 },
  payer: { path: `${VAR}/db/payer/payer.db`, user: 'cr-payer', group: 'cr-payer', mode: 0o600 },
} as const;

/** /etc/cipherramp/desk.json: public facts, written by configure.ts. */
export interface DeskFacts {
  chain: 'live' | 'sim';
  desk: `0x${string}`;
  /** No order of this desk is older. */
  deployBlock: number;
  rpcUrl: string;
  lightwalletd: string;
  payTo: string;
  /** This machine's public address, which is in the certificate. */
  ip: string;
  inventory: { free: string; at: number };
}
export const readJson = <T>(path: string): T => JSON.parse(readFileSync(path, 'utf8')) as T;
export const deskFacts = (): DeskFacts => readJson(`${ETC}/desk.json`);

export const sh = (cmd: string, ...args: string[]): string => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
export interface Unit {
  /** `active`, `activating` (also while it waits to be started again), `inactive`, `failed`. */
  state: string;
  pid: number;
  /** Seconds since it was started. */
  up: number;
  restarts: number;
  /** All memory the limit counts, and of that what the processes themselves hold, without files the kernel keeps at hand. */
  memory: number;
  own: number;
}
export function unit(name: string): Unit {
  const out = sh('systemctl', 'show', name, '-p', 'ActiveState,MainPID,NRestarts,MemoryCurrent,ControlGroup,ActiveEnterTimestampMonotonic');
  const v = Object.fromEntries(out.split('\n').map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)])) as Record<string, string>;
  const since = Number(v.ActiveEnterTimestampMonotonic) / 1e6; // on the clock that hrtime reads too
  return {
    state: v.ActiveState ?? 'unknown', pid: Number(v.MainPID), up: since > 0 ? Number(process.hrtime.bigint()) / 1e9 - since : 0, restarts: Number(v.NRestarts),
    memory: Number(v.MemoryCurrent) || 0, own: anonymous(v.ControlGroup ?? ''),
  };
}
function anonymous(group: string): number {
  if (!group) return 0; // not running. An empty path would be the whole machine
  try {
    return Number(/^anon (\d+)$/m.exec(readFileSync(`/sys/fs/cgroup${group}/memory.stat`, 'utf8'))?.[1] ?? 0);
  } catch {
    return 0;
  }
}

/** One question to cr-api on this machine, with the forwarder's mark. Only root can read the key. */
export function askApi(path: string, clientIp = '127.0.0.1', timeoutMs = 8000): Promise<{ status: number; body: unknown }> {
  const mark = signForwarded(readSecret(`${VAR}/keys/api/forwarder.key`), { method: 'GET', path, body: '', clientIp }, Date.now() / 1000);
  return new Promise((resolve, reject) => {
    const req = request({
      host: '127.0.0.1', port: 8443, path, ca: readFileSync(`${ETC}/api-cert.pem`), headers: { [AUTH_HEADER]: mark, [CLIENT_IP_HEADER]: clientIp }, signal: AbortSignal.timeout(timeoutMs),
    }, (res) => {
      const parts: Buffer[] = [];
      res.on('data', (c: Buffer) => parts.push(c));
      res.on('error', reject);
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(parts).toString('utf8')) });
        } catch (e) {
          reject(e as Error);
        }
      });
    });
    req.on('error', reject);
    req.end();
  });
}
export const askStatus = async (): Promise<Status> => {
  const r = await askApi('/api/status');
  if (r.status !== 200) throw new Error(`cr-api answered ${r.status}`);
  return r.body as Status;
};

/** A whole, checked copy of a database that others may be writing to at this moment. */
export async function copyDatabase(from: string, to: string): Promise<void> {
  rmSync(to, { force: true });
  const source = new DatabaseSync(from, { readOnly: true });
  try {
    source.exec('PRAGMA busy_timeout=10000');
    await backup(source, to);
  } finally {
    source.close();
  }
  checkDatabase(to);
}
/** Throws unless every page is right. Leaves one single file, without a journal beside it. */
export function checkDatabase(path: string): void {
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA journal_mode=DELETE');
    const r = db.prepare('PRAGMA integrity_check').all() as { integrity_check: string }[];
    if (r.length !== 1 || r[0]!.integrity_check !== 'ok') throw new Error(`${path} is damaged: ${r[0]?.integrity_check}`);
  } finally {
    db.close();
  }
}
/** What the files below a folder take, in bytes. The rest of the disk belongs to the system and its updates. */
export function bytesUnder(path: string): number {
  if (!existsSync(path)) return 0;
  let n = 0;
  for (const e of readdirSync(path, { withFileTypes: true, recursive: true })) {
    if (e.isFile()) n += (lstatSync(join(e.parentPath, e.name), { throwIfNoEntry: false })?.blocks ?? 0) * 512;
  }
  return n;
}
/** Used part of the disk that holds `path`, from 0 to 1. */
export function diskUsed(path: string): number {
  const s = statfsSync(path);
  return 1 - s.bavail / (s.blocks - s.bfree + s.bavail);
}
