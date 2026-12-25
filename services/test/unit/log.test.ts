// What reaches the journal: DESIGN-G2 section 5.5 and test T-O2, as far as our own code decides it.
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { jsonLog, safeText, serviceLog } from '../../src/core/loop.ts';
import { sleep } from '../../src/core/util.ts';
import { Zwallet } from '../../src/zcash/zwallet.ts';

const dir = mkdtempSync(join(tmpdir(), 'cr-log-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
afterEach(() => void vi.restoreAllMocks());

/** Shaped like the real thing, and none of it real. */
const KEY = `0x${'5e'.repeat(32)}`;
const SECRETS = {
  key: KEY, 'key without 0x': KEY.slice(2), 'a key cut short': KEY.slice(0, 40),
  seed: 'abandon ability able about above absent absorb abstract absurd abuse access accident account accuse achieve acid acoustic acquire across act action actor actress actual'.replace(' act ', ' '),
  'viewing key': `uviewtest1${'q8x7'.repeat(30)}`, 'a spending key': `secret-extended-key-test1${'q8x7'.repeat(30)}`, address: `utest1${'z9y2'.repeat(40)}`, 'a transparent address': 'tmXq9KJ7eD3bWc4mYtN8pRsV2uHgLfZaE1x',
  memo: `CR1:${'ab'.repeat(32)}`, base64: Buffer.from('ab/+'.repeat(20)).toString('base64'), ip: '198.51.100.23', ip6: '2001:db8:85a3::8a2e:370:7334', bearer: `Bearer ${KEY}`,
};
const lines = () => {
  const out: string[] = [];
  vi.spyOn(process.stdout, 'write').mockImplementation((s) => (out.push(String(s)), true));
  return out;
};

describe('a line of the log', () => {
  it('holds known fields only', () => {
    const out = lines();
    const id = `0x${'12'.repeat(32)}`;
    serviceLog('run', { orderId: id, tx: id, txid: '34'.repeat(32), runId: '56'.repeat(16), state: 'PAID', height: 7, orphaned: false, recipient: '0x1', zat: 5n, memo: 'm', payKey: 'k', ip: 'i', notes: [1] });
    expect(JSON.parse(out[0]!)).toEqual({ t: expect.any(Number), event: 'run', orderId: id, tx: id, txid: '34'.repeat(32), runId: '56'.repeat(16), state: 'PAID', height: 7, orphaned: false });
  });
  it('of cr-doctor and of the soak keeps the fields their report reads', () => {
    const out = lines();
    const facts = { mode: 'live', usedMb: 120, mb: { api: 90, watcher: 80 }, runs: 3, why: ['a', 'b'], wei: 5n };
    jsonLog('facts', facts);
    expect(JSON.parse(out[0]!)).toEqual({ t: expect.any(Number), event: 'facts', ...facts, wei: '5' });
  });
  it('holds an id only where it is shaped like one', () => {
    const out = lines();
    serviceLog('x', { orderId: SECRETS.seed, tx: 'x', txid: KEY, runId: KEY, address: SECRETS['viewing key'], state: { payKey: KEY } });
    expect(JSON.parse(out[0]!)).toMatchObject({ orderId: null, tx: null, txid: null, runId: null, address: null, state: 'not a text' });
  });
  it.each(Object.entries(SECRETS))('never holds %s, in whichever text it comes', (_, secret) => {
    const out = lines();
    for (const k of ['error', 'why', 'text', 'what', 'state', 'status', 'problem', 'result', 'mode']) for (const s of [secret, `it said "${secret}" and ended`, `x=${secret};`, `https://rpc.example/${encodeURIComponent(secret)}?k=${secret}`]) serviceLog('e', { [k]: s });
    const text = out.join('');
    expect(text).not.toContain(secret);
    for (const part of secret.match(/[0-9A-Za-z+/]{12}/g) ?? []) expect(text).not.toContain(part);
    if (secret.includes(' ab')) expect(text).not.toContain('ability able');
  });
  it('holds no amount', () => {
    for (const s of ['sending 123456 zatoshis', 'have 123456, need 234567 including fee', 'value: 123456', 'amount of 123456', '0.00123456 ZEC left', 'balance 1_123456', 'left 0.00123456', 'got 12.123456, wanted 7.234567']) expect(safeText(s)).not.toMatch(/123456|234567/);
  });
  it('still tells what failed', () => {
    for (const s of [
      'zwallet ended: another zwallet process is using /var/lib/cipherramp/watch', 'GetTransaction: no answer within 10000 ms', 'connect ECONNREFUSED 127.0.0.1:9067', 'insufficient funds for gas * price + value',
      'the server has the transaction at 4078123 height, the wallet at 4078122', 'nonce too low: next nonce 57, tx nonce 56', 'the contract answers RateLimited', 'SQLITE_BUSY: database is locked', 'HTTP request failed. Status: 429',
      'sync_error: transport error: tls handshake eof', 'the wallet does not follow the chain any more', "thread 'main' panicked at src/main.rs:120:5:", 'the block at that height has changed', 'cr-payer did not take a payment: refused', 'viem@2.58.13 after 12.5 s, 0.25 of it waiting', 'lib 1.2.3456 and lib 1.234.5',
    ]) expect(safeText(s)).toBe(s);
    expect(safeText('fetch https://user:pw@rpc.example.org:8545/v3/abc?key=1 failed')).toBe('fetch https://rpc.example.org:8545 failed');
    expect(safeText('\x1b[31mERROR\x1b[0m broken\npipe')).toBe('ERROR broken pipe');
    expect(safeText('x '.repeat(1000)).length).toBeLessThanOrEqual(300);
  });
});

describe('what others print', () => {
  const wallet = (name: string, code: string) => {
    const bin = join(dir, name);
    writeFileSync(bin, `#!${process.execPath}\nconsole.error(${JSON.stringify(`thread 'main' panicked: bad seed ${SECRETS.seed} ${KEY}`)});\nconsole.log(JSON.stringify({ ev: 'open', wallet: { address: 'utest1x', birthday: 1, has_spend_key: false } }));\n${code}`);
    chmodSync(bin, 0o755);
    return { bin, dir, server: '' };
  };
  it('the wallet process has no way past the filter', async () => {
    const said: string[] = [];
    const w = await Zwallet.open(wallet('w', 'setInterval(() => {}, 1e6);'), { stderr: (t: string) => void said.push(t) });
    for (let i = 0; i < 100 && !said.length; i++) await sleep(10);
    await w.kill();
    expect(said).toEqual(["thread 'main' panicked: [words] [hex]"]);
  });
  it('nor when nobody listens', () => {
    const w = wallet('v', 'setTimeout(() => {}, 200);');
    const code = `import { Zwallet } from ${JSON.stringify(join(import.meta.dirname, '../../src/zcash/zwallet.ts'))}; const w = await Zwallet.open(${JSON.stringify(w)}); await w.exited;`;
    const r = spawnSync(process.execPath, ['--no-warnings', '--input-type=module', '-e', code], { encoding: 'utf8' });
    expect([r.status, r.stderr]).toEqual([0, "zwallet: thread 'main' panicked: [words] [hex]\n"]);
  });
  it.each([['thrown', 'setTimeout(() => { throw new Error(t); });'], ['of a promise', 'void Promise.reject(new Error(t));'], ['at the top', 'await Promise.reject(new Error(t));']])('an error nobody caught, %s, ends the process with one clean line', (_, code) => {
    const src = `import { logCrashes } from ${JSON.stringify(join(import.meta.dirname, '../../src/core/loop.ts'))}; logCrashes(); const t = ${JSON.stringify(`bad ${KEY}`)}; ${code}`;
    const file = join(dir, 'crash.mjs');
    writeFileSync(file, src);
    const r = spawnSync(process.execPath, ['--no-warnings', file], { encoding: 'utf8' });
    expect([r.status, r.stderr, JSON.parse(r.stdout)]).toEqual([1, '', { t: expect.any(Number), event: 'fatal', error: 'bad [hex]' }]);
  });
  it('all three programs use this logger, and none hands a stream of its own to a child', async () => {
    const { readFileSync } = await import('node:fs');
    const at = (f: string) => readFileSync(join(import.meta.dirname, '../../src', f), 'utf8');
    for (const f of ['cli/api.ts', 'cli/watcher.ts', 'cli/payer.ts']) {
      expect(at(f), f).toMatch(/import \{ logCrashes,[^}]*serviceLog as log[^}]*\} from '\.\.\/core\/loop\.ts'/);
      expect(at(f), f).toMatch(/\nlogCrashes\(\);\n/);
      expect(at(f), f).not.toMatch(/console\.|process\.std(out|err)/);
    }
    expect(at('zcash/zwallet.ts')).not.toContain("'inherit'");
  });
});
