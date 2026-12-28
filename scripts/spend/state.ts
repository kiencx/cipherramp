// What a run must remember to go on after a break: the keys made here, and every transaction from before it is sent.
// It holds keys, so it lies outside the repository, readable by nobody else.
import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import type { Address, Hex } from 'viem';
import { REPO } from '../../services/src/core/config.ts';
import type { AppId, Party, StepId } from './apps.ts';

export interface Sent {
  by: Party;
  from: Address;
  to: Address;
  nonce: number;
  /** The signed bytes. They are written down before they are sent; only they are ever sent again. */
  raw: Hex;
  tx: Hex;
  gasPrice: string;
  signedAt: string;
  /** Once it is final. */
  result?: { ok: boolean; block: string; gasUsed: string; fee: string };
}
export interface Data {
  schema: 'cipherramp/spend-state/1';
  app: AppId;
  site: string;
  startedAt: string;
  /** What the website's own code stores for its run, the keys of the new address and of the checker among it. */
  session: string | null;
  helper: Address | null;
  payeeKey: Hex | null;
  /** The website's receipt of the order, once it is paid out and every check of a visitor has passed. */
  receipt: Record<string, unknown> | null;
  /** The new address as it was found before its first transaction. */
  fresh: { block: string; nonce: 0; gas: string; dollars: string; before: { block: string; gas: string; nonce: number; handle: Hex } | null } | null;
  /** What the receipts of earlier steps told: the council, the proposal, the ciphertexts that moved. */
  facts: { council?: Address; proposal?: string; moved?: Hex; passed?: Hex; paid?: Hex };
  closedBy: { by: Party; why: string } | null;
  steps: Partial<Record<StepId, Sent>>;
  evidence: string | null;
}

/** The path with every link in it followed, also when its last parts do not exist yet. */
function real(path: string): string {
  const p = resolve(path);
  return existsSync(p) ? realpathSync(p) : join(real(dirname(p)), basename(p));
}
export function insideRepo(path: string, repo = REPO): boolean {
  const [p, r] = [real(path), real(repo)].map((x) => x.toLowerCase()) as [string, string]; // the Mac's disk does not tell A from a
  return p === r || p.startsWith(r + sep);
}
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
};

export class State {
  readonly data: Data;
  readonly dir: string;
  private constructor(dir: string, data: Data) {
    this.dir = dir;
    this.data = data;
  }

  static open(path: string, app: AppId, site: string, repo = REPO): State {
    if (insideRepo(path, repo)) throw new Error('--state must be a folder outside the repository: it will hold keys');
    const dir = real(path);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
    const at = lstatSync(dir);
    if (!at.isDirectory()) throw new Error(`${dir} is not a folder`);
    if ((at.mode & 0o077) !== 0) throw new Error(`${dir} is open to others; chmod 700 it`);
    const file = join(dir, 'state.json');
    const strange = readdirSync(dir).filter((f) => !['state.json', 'state.json.tmp', 'lock'].includes(f));
    if (strange.length) throw new Error(`${dir} holds other files (${strange.slice(0, 3).join(', ')}); name an empty or a new folder`);
    let data: Data = {
      schema: 'cipherramp/spend-state/1', app, site, startedAt: new Date().toISOString(), session: null, helper: null, payeeKey: null, receipt: null, fresh: null,
      facts: {}, closedBy: null, steps: {}, evidence: null,
    };
    if (existsSync(file)) {
      if ((lstatSync(file).mode & 0o077) !== 0) throw new Error(`${file} is open to others; chmod 600 it`);
      try {
        data = JSON.parse(readFileSync(file, 'utf8')) as Data;
      } catch {
        throw new Error(`${file} cannot be read as a state file`); // without its text: it holds keys
      }
      if (data.schema !== 'cipherramp/spend-state/1') throw new Error(`${file} is not a state of this script`);
      if (data.app !== app) throw new Error(`${dir} belongs to a run with ${data.app}; every run has a folder of its own`);
      if (data.site !== site) throw new Error(`${dir} belongs to a run through ${data.site}`);
    }
    // Two processes on one folder could sign two transactions for one step.
    const lock = join(dir, 'lock');
    if (existsSync(lock)) {
      const pid = Number(readFileSync(lock, 'utf8'));
      if (pid !== process.pid && Number.isSafeInteger(pid) && pid > 0 && alive(pid)) throw new Error(`process ${pid} is working with ${dir}`);
      rmSync(lock);
    }
    const f = openSync(lock, 'wx', 0o600);
    writeSync(f, String(process.pid));
    closeSync(f);
    return new State(dir, data);
  }

  /** On disk before this returns. */
  save(): void {
    const file = join(this.dir, 'state.json');
    rmSync(`${file}.tmp`, { force: true });
    const f = openSync(`${file}.tmp`, 'wx', 0o600);
    try {
      writeSync(f, JSON.stringify(this.data, null, 2));
      fsyncSync(f);
    } finally {
      closeSync(f);
    }
    renameSync(`${file}.tmp`, file);
  }
  close(): void {
    rmSync(join(this.dir, 'lock'), { force: true });
  }

  /** For the website's session, in the place of the browser's storage. */
  get storage() {
    return {
      getItem: () => this.data.session,
      setItem: (_: string, text: string) => {
        this.data.session = text;
        this.save();
      },
      removeItem: () => {
        this.data.session = null;
        this.save();
      },
    };
  }
}
