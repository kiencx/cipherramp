// Read-only checks against the public Zcash testnet server. Sends nothing.
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LIGHTWALLETD, ZWALLET_BIN } from '../../src/core/config.ts';
import { sleep, waitFor } from '../../src/core/util.ts';
import { Lightwalletd } from '../../src/zcash/lightwalletd.ts';
import { Zwallet } from '../../src/zcash/zwallet.ts';

const server = new Lightwalletd(LIGHTWALLETD);
afterAll(() => server.close());

// The first run A payment of G0 (spike/g0/results).
const TXID = 'a8fb3c422e62826c8232554bef56f724a464a813798babaef3200e8eeaabb6f9';
const HEIGHT = 4_771_507;
const BLOCK = '00004d087362ead1d124c7cd80d4514f46e5618036670bcdcdd6e4c225d9e78f';

describe('T-W20 lightwalletd', () => {
  it('is a testnet server', async () => {
    expect((await server.info()).chain).toBe('test');
  });
  it('knows the recorded transaction by its displayed txid, at its recorded height and block', async () => {
    expect(await server.txHeight(TXID)).toBe(HEIGHT);
    expect(await server.blockHash(HEIGHT)).toBe(BLOCK);
  });
  it('does not know the same id in the other byte order', async () => {
    expect(await server.txHeight(Buffer.from(TXID, 'hex').reverse().toString('hex'))).toBeNull();
  });
});

describe('R2 zwallet does not outlive its parent and does not share a wallet', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cipherramp-zwallet-'));
  const args = ['run', '--dir', dir, '--server', LIGHTWALLETD];
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const gone = (pid: number) => waitFor(`process ${pid} to end`, 40_000, 100, async () => !alive(pid));
  /** Starts `zwallet run` under a parent process of its own, as the watcher does. */
  const nested = async (extra: string) => {
    const code = `const c = require('child_process').spawn(process.argv[1], process.argv.slice(2), {stdio: ['pipe', 'pipe', 'ignore']});
      c.stdout.once('data', () => { console.log(c.pid); ${extra} }); setInterval(() => {}, 1000);`;
    const parent = spawn(process.execPath, ['-e', code, ZWALLET_BIN, ...args], { stdio: ['ignore', 'pipe', 'inherit'] });
    const pid = Number(await new Promise((r) => parent.stdout.once('data', r)));
    return { parent, pid };
  };

  beforeAll(() => {
    // A new throwaway wallet; it never holds anything.
    const r = spawnSync(ZWALLET_BIN, ['create', '--dir', dir, '--server', LIGHTWALLETD], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`zwallet create failed: ${r.stdout}`);
  }, 60_000);
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('ends when its parent is killed', async () => {
    const { parent, pid } = await nested('');
    expect(alive(pid)).toBe(true);
    parent.kill('SIGKILL');
    await gone(pid);
  }, 60_000);

  it('ends when nobody reads its output, although stdin stays open', async () => {
    const { parent, pid } = await nested('c.stdout.destroy();');
    await gone(pid);
    parent.kill('SIGKILL');
  }, 60_000);

  it('ends on SIGTERM while stdin stays open', async () => {
    const { parent, pid } = await nested('');
    process.kill(pid, 'SIGTERM');
    await gone(pid);
    parent.kill('SIGKILL');
  }, 60_000);

  it('ends when stdin is closed, and the next process can open the wallet at once', async () => {
    const w = await Zwallet.open({ bin: ZWALLET_BIN, dir, server: LIGHTWALLETD });
    expect(w.info.has_spend_key).toBe(true);
    await w.quit();
    const again = await Zwallet.open({ bin: ZWALLET_BIN, dir, server: LIGHTWALLETD });
    await again.quit();
  }, 90_000);

  it('a second process waits for the first one, and gives up with a clear message', async () => {
    const w = await Zwallet.open({ bin: ZWALLET_BIN, dir, server: LIGHTWALLETD });
    const second = Zwallet.open({ bin: ZWALLET_BIN, dir, server: LIGHTWALLETD });
    await expect(second).rejects.toThrow('another zwallet process is using');
    const third = Zwallet.open({ bin: ZWALLET_BIN, dir, server: LIGHTWALLETD });
    await sleep(2000);
    await w.quit();
    await (await third).quit();
  }, 120_000);
});
