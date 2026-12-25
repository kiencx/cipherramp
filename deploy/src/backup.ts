// The hourly copies of the two databases, and the way back. Run through /usr/local/sbin/cr-backup, as root.
//   cr-backup now | list
//   cr-backup restore <name> --yes [--forget-open-orders]     <name> from the list, also replaced-<time>
//   cr-backup export <name>|newest|keys                       a tar on stdout, for deploy/cutover/fetch-copy.sh
//   cr-backup import                                          a tar of `export <name>` from stdin, beside the others
// The wallets are not in the hourly copies: a wallet reads its past from the chain again, so the one copy of the payer's
// wallet that the owner takes after the setup stays good (docs/DEPLOY.md).
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { errorText } from '../../services/src/core/util.ts';
import { checkDatabase, copyDatabase, DATABASES, ETC, OPEN, sh, VAR } from './machine.ts';

const DIR = `${VAR}/backup`;
const KEEP = 48;
const NAME = /^\d{8}T\d{6}Z$/;
/** What a restore has put aside: for two days, because the website promises visitors that no copy lives longer. */
const ASIDE = /^replaced-\d{8}T\d{6}Z$/;
/** A copy that is being made, or that failed. */
const ASIDE_MS = 48 * 3_600_000;
const HALF = /^\.\d{8}T\d{6}Z$/;
const KINDS = ['desk', 'payer'] as const;
type Name = (typeof KINDS)[number];

const stamp = (ms = Date.now()) => new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d+/, '');
/** From the name: moving files into a folder changes its own time. */
const madeAt = (name: string): number => Date.parse(name.replace(/^.*?(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/, '$1-$2-$3T$4:$5:$6Z'));
const named = (what: RegExp): string[] => (existsSync(DIR) ? readdirSync(DIR).filter((n) => what.test(n)).sort().reverse() : []);
/** The finished copies, the newest first. */
export const copies = (): string[] => named(NAME);
export function newestCopyAt(): number | null {
  const n = copies()[0];
  return n ? statSync(join(DIR, n)).mtimeMs : null;
}

export async function backupNow(): Promise<string> {
  // What a killed one left behind. One that failed cleans up after itself below.
  for (const n of named(HALF)) if (Date.now() - statSync(join(DIR, n)).mtimeMs > 10 * 60_000) rmSync(join(DIR, n), { recursive: true });
  for (const n of named(ASIDE)) if (Date.now() - madeAt(n) > ASIDE_MS) rmSync(join(DIR, n), { recursive: true });
  const name = stamp();
  const half = join(DIR, `.${name}`); // gets its name when it is whole
  mkdirSync(half, { mode: 0o700 });
  try {
    let n = 0;
    for (const k of KINDS) {
      if (!existsSync(DATABASES[k].path)) continue;
      await copyDatabase(DATABASES[k].path, join(half, `${k}.db`));
      n++;
    }
    if (n === 0) throw new Error('there is no database yet');
    for (const f of ['desk.json', 'addresses.json']) if (existsSync(join(ETC, f))) copyFileSync(join(ETC, f), join(half, f));
    renameSync(half, join(DIR, name));
  } catch (e) {
    rmSync(half, { recursive: true, force: true });
    throw e;
  }
  for (const old of copies().slice(KEEP)) rmSync(join(DIR, old), { recursive: true });
  return name;
}

interface Held {
  orderId: string;
  state: string;
  paid: boolean;
}
/** Orders of a database that hold dollars and have not ended. Throws when it cannot be read. */
export function held(path: string): Held[] {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const marks = OPEN.map(() => '?').join(',');
    return (db.prepare(`SELECT order_id, state, EXISTS(SELECT 1 FROM payments WHERE lower(substr(memo,1,68))='cr1:'||substr(orders.order_id,3)) AS paid FROM orders WHERE state IN (${marks}) ORDER BY created_ms`)
      .all(...OPEN) as { order_id: string; state: string; paid: number }[]).map((r) => ({ orderId: r.order_id, state: r.state, paid: r.paid === 1 }));
  } finally {
    db.close();
  }
}

const UNITS = ['cipherramp.target', 'cr-doctor.timer', 'cr-alert.timer', 'cr-doctor.service', 'cr-api.service', 'cr-payer.service', 'cr-watcher.service'];
/** Why a restore would leave somebody without their dollars, line by line. Empty: it would not. */
function lost(from: string): string[] {
  const now = DATABASES.desk.path;
  if (!existsSync(now)) return [];
  let open: Held[];
  try {
    open = held(now);
  } catch (e) {
    return [`the desk's database cannot be read (${errorText(e)}), so nobody can say which orders are open: compare with sudo cr-tool orders`];
  }
  const there = new Map(held(join(from, 'desk.db')).map((o) => [o.orderId, o.state]));
  return open.map((o) => `${o.orderId}  ${o.state}${o.paid ? ', PAID' : ''}; ${there.has(o.orderId) ? `the copy has it as ${there.get(o.orderId)} and goes on from there` : 'the copy does not hold it: nobody would release or expire it'}`);
}

/** Both databases of one moment, never one alone. What is there now is kept in backup/replaced-<time>. */
function restore(name: string, forget: boolean): void {
  const from = join(DIR, name);
  if (!(NAME.test(name) || ASIDE.test(name)) || !existsSync(from)) throw new Error(`no copy ${name}; see cr-backup list`);
  const have = KINDS.filter((k) => existsSync(join(from, `${k}.db`)));
  if (have.length !== KINDS.length) throw new Error(`${name} does not hold both databases`);
  // One that was put aside can still have its journal beside it; this takes it in.
  for (const k of KINDS) checkDatabase(join(from, `${k}.db`));
  const refuse = (open: string[]) => {
    if (open.length === 0) return;
    for (const l of open) console.log(`  ${l}`);
    if (!forget) throw new Error(`${open.length} order(s) hold dollars and have not ended. Wait until sudo cr-tool orders shows none, or add --forget-open-orders and look after each by hand (docs/DEPLOY.md, section 4)`);
  };
  refuse(lost(from));
  // Only what runs now runs afterwards: on a new machine nothing may start before it is configured.
  const running = UNITS.filter((u) => ['active', 'activating'].includes(sh('systemctl', 'show', u, '-p', 'ActiveState', '--value')));
  const again = () => void (running.length && sh('systemctl', 'start', ...running));
  const aside = join(DIR, `replaced-${stamp()}`);
  mkdirSync(aside, { mode: 0o700 }); // throws, before anything stops, when there is one of this second
  console.log('stopping the desk; a wallet that is saving can take half a minute');
  const files = (k: Name) => ['', '-wal', '-shm'].map((x) => `${DATABASES[k].path}${x}`);
  const moved: string[] = [];
  const placed: string[] = [];
  try {
    sh('systemctl', 'stop', ...UNITS);
    refuse(forget ? [] : lost(from)); // one may have begun meanwhile
    for (const k of KINDS) for (const f of files(k)) {
      if (!existsSync(f)) continue;
      sh('mv', f, aside);
      moved.push(f);
    }
    for (const k of KINDS) {
      const { path, user, group, mode } = DATABASES[k];
      placed.push(path);
      copyFileSync(join(from, `${k}.db`), path);
      sh('chown', `${user}:${group}`, path);
      chmodSync(path, mode);
    }
  } catch (e) {
    // Back to what was there, both databases or none.
    try {
      for (const f of placed) rmSync(f, { force: true });
      for (const f of moved) sh('mv', join(aside, basename(f)), f);
      rmdirSync(aside);
    } finally {
      again();
    }
    throw new Error(`${errorText(e)}. ${moved.length ? 'The databases that were there are back; nothing was restored' : 'Nothing was changed'}`);
  }
  if (moved.length) console.log(`the databases that were there are in ${aside}, and can be restored under that name for two days`);
  else rmdirSync(aside);
  again();
  console.log(`restored ${name}. ${running.includes('cipherramp.target') ? 'After two minutes: sudo cr-check' : 'The desk was not running and was not started'}. An UNMATCHED payment can be a payer who got nothing: docs/DEPLOY.md, section 4`);
}

/** Its files on stdout. With an exit code, which the other end must look at. */
function tarOut(dir: string, names: string[]): void {
  const { status } = spawnSync('tar', ['-C', dir, '-cf', '-', ...names], { stdio: ['ignore', 'inherit', 'inherit'] });
  if (status !== 0) throw new Error('tar failed: this copy is not whole');
}
function exportKeys(): void {
  const active = sh('systemctl', 'show', 'cr-payer', '-p', 'ActiveState', '--value') === 'active';
  // A wallet file is whole only when nobody writes to it.
  if (active) sh('systemctl', 'stop', 'cr-payer');
  try {
    tarOut(VAR, ['keys/api/bsc', 'keys/api/forwarder.key', 'keys/watcher', 'wallets/payer']);
  } finally {
    if (active) sh('systemctl', 'start', 'cr-payer');
  }
}
/** Takes one copy, and only what a copy consists of. */
function importCopy(): string {
  const tmp = mkdtempSync(join(tmpdir(), 'copy-'));
  try {
    const { status } = spawnSync('tar', ['-C', tmp, '--no-same-owner', '-xf', '-'], { stdio: ['inherit', 'ignore', 'inherit'] });
    const [name, ...more] = readdirSync(tmp);
    if (status !== 0 || !name || more.length || !NAME.test(name)) throw new Error('that is not a copy made by cr-backup export');
    if (existsSync(join(DIR, name))) throw new Error(`${name} is here already`);
    for (const k of KINDS) checkDatabase(join(tmp, name, `${k}.db`));
    const to = join(DIR, name);
    mkdirSync(to, { mode: 0o700 });
    for (const k of KINDS) copyFileSync(join(tmp, name, `${k}.db`), join(to, `${k}.db`));
    return name;
  } finally {
    rmSync(tmp, { recursive: true });
  }
}

if (import.meta.main) {
  const [what, name, ...flags] = process.argv.slice(2);
  try {
    if (flags.some((f) => f !== '--yes' && f !== '--forget-open-orders')) throw new Error('the options are --yes and --forget-open-orders');
    if (what === 'now') console.log(await backupNow());
    else if (what === 'list') console.log([...copies(), ...named(ASIDE)].join('\n') || 'none');
    else if (what === 'export' && name === 'keys') exportKeys();
    else if (what === 'export' && name) {
      const n = name === 'newest' ? copies()[0] : name;
      if (!n || !NAME.test(n) || !existsSync(join(DIR, n))) throw new Error(`no copy ${name}; see cr-backup list`);
      tarOut(DIR, [n]);
    } else if (what === 'import') console.log(`took ${importCopy()}; now: cr-backup restore <that name> --yes`);
    else if (what === 'restore' && name) {
      if (!flags.includes('--yes')) throw new Error(`this stops the desk and goes back to ${name}: what happened since is forgotten. Add --yes`);
      restore(name, flags.includes('--forget-open-orders'));
    } else throw new Error('cr-backup now | list | restore <name> --yes | export <name>|newest|keys | import');
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }
}
