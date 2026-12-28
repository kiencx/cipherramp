import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { REPO } from '../../services/src/core/config.ts';
import { Secrets } from '../spend/secrets.ts';
import { insideRepo, State } from '../spend/state.ts';
import { folder, SITE } from './support/drive.ts';

const open = (dir: string, app: 'conclave' | 'veilline' = 'veilline', site = SITE) => State.open(dir, app, site);

describe('the state folder', () => {
  it('is refused inside the repository, by whatever name', () => {
    const link = join(folder('link'), 'there');
    symlinkSync(REPO, link);
    for (const p of [REPO, join(REPO, 'state'), join(REPO, 'evidence/../x/y'), join(link, 'new'), join(REPO.toUpperCase(), 'state')]) {
      expect(insideRepo(p), p).toBe(true);
      expect(() => open(p)).toThrow(/outside the repository/);
    }
    expect(existsSync(join(REPO, 'state'))).toBe(false);
    expect(insideRepo(`${REPO}-local`)).toBe(false);
  });
  it('is readable by nobody else: 700 and 600', () => {
    const dir = join(folder('mode'), 'a', 'b');
    const s = open(dir);
    s.save();
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(join(dir, 'state.json')).mode & 0o777).toBe(0o600);
    s.close();
    chmodSync(join(dir, 'state.json'), 0o644);
    expect(() => open(dir)).toThrow(/chmod 600/);
    chmodSync(dir, 0o755);
    expect(() => open(dir)).toThrow(/chmod 700/);
  });
  it('serves one run: not another app, another site, foreign files or a second process', () => {
    const dir = join(folder('one'), 'run');
    const s = open(dir);
    s.save();
    writeFileSync(join(dir, 'lock'), String(process.ppid));
    expect(() => open(dir)).toThrow(/is working with/);
    writeFileSync(join(dir, 'lock'), '999999999'); // a process that is gone
    open(dir).close();
    expect(() => open(dir, 'conclave')).toThrow(/a folder of its own/);
    expect(() => open(dir, 'veilline', 'https://other.test')).toThrow(/belongs to a run through/);
    const other = join(folder('other'), 'x');
    mkdirSync(other, { mode: 0o700 });
    writeFileSync(join(other, 'notes.txt'), '');
    expect(() => open(other)).toThrow(/holds other files/);
  });
  it('does not repeat what a broken state file says', () => {
    const dir = join(folder('broken'), 'run');
    const s = open(dir);
    s.save();
    s.close();
    writeFileSync(join(dir, 'state.json'), '{"payeeKey": "0xsecret', { mode: 0o600 });
    expect(() => open(dir)).toThrow(/cannot be read/);
    expect(() => open(dir)).not.toThrow(/secret/);
    expect(readFileSync(join(dir, 'state.json'), 'utf8')).toContain('secret'); // and leaves it alone
  });
});

describe('the search for keys', () => {
  it('knows a key in every form it could take', () => {
    const key = `0x00${'a7'.repeat(31)}` as const;
    const s = new Secrets();
    s.add(key);
    for (const text of [key, key.slice(2), key.toUpperCase(), String(BigInt(key)), Buffer.from(key.slice(2), 'hex').toString('base64')]) expect(s.clean(`at ${text}.`)).toBe('(a line that held a key; not shown)');
    expect(s.clean('0xa7')).toBe('0xa7');
    expect(() => s.add('0x12')).toThrow(/unknown form/);
  });
});
