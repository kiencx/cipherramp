// DESIGN-G2 5.4 step 2, on the machine before any key is there: does the wallet work here, does the public Zcash server
// serve a data-centre address, and how long does an encryption take on these processors?   sudo cr-tool trial [--minutes 10]
// A throwaway wallet without money and a throwaway key; nothing is sent. Runs without rights and leaves nothing.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { cpus, tmpdir, totalmem } from 'node:os';
import { join } from 'node:path';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { zamaFhe } from '../../services/src/bsc/fhe.ts';
import { options } from '../../services/src/core/config.ts';
import { DEFAULT_LIGHTWALLETD, DEFAULT_RPC, TOKEN } from '../../services/src/core/constants.ts';
import { errorText, sleep, waitFor } from '../../services/src/core/util.ts';
import { Lightwalletd } from '../../services/src/zcash/lightwalletd.ts';
import { Zwallet } from '../../services/src/zcash/zwallet.ts';

const { minutes } = options({ minutes: '3' });
const bin = '/opt/cipherramp/current/bin/zwallet';
const dir = mkdtempSync(join(tmpdir(), 'trial-'));
const s = (from: number) => ((Date.now() - from) / 1000).toFixed(1);
let bad = false;
const step = async (what: string, f: () => Promise<string>) => {
  try {
    console.log(`ok    ${what}: ${await f()}`);
  } catch (e) {
    bad = true;
    console.log(`FAIL  ${what}: ${errorText(e)}`);
  }
};
console.log(`${cpus().length} processors (${cpus()[0]?.model}), ${Math.round(totalmem() / 2 ** 30)} GB, ${process.arch}`);
const zwallet = (...args: string[]) => JSON.parse(execFileSync(bin, [...args, '--dir', dir, '--server', DEFAULT_LIGHTWALLETD], { encoding: 'utf8' }).trim().split('\n').at(-1)!) as Record<string, unknown>;
await step('a throwaway wallet', async () => {
  const at = Date.now();
  const w = zwallet('create').wallet as { birthday: number };
  return `made in ${s(at)} s, birthday ${w.birthday}`;
});
await step('its first reading of the chain', async () => {
  const at = Date.now();
  return `height ${zwallet('once').height} in ${s(at)} s`;
});
await step(`it follows the chain for ${minutes} minutes`, async () => {
  const problems: string[] = [];
  const at = Date.now();
  const w = await Zwallet.open({ bin, dir, server: DEFAULT_LIGHTWALLETD }, { problem: (t: string) => void problems.push(t) });
  await waitFor('the first scan', 180_000, 200, async () => w.scan.complete);
  const first = w.scan.height;
  let most = 0;
  const memory = () => (most = Math.max(most, Number(/^VmRSS:\s+(\d+)/m.exec(readFileSync(`/proc/${w.pid}/status`, 'utf8'))?.[1] ?? 0)));
  for (const until = at + Number(minutes) * 60_000; Date.now() < until; await sleep(5000)) memory();
  const server = new Lightwalletd(DEFAULT_LIGHTWALLETD);
  const tip = (await server.latest().finally(() => server.close())).height;
  const { height } = w.scan;
  const ending = Date.now();
  await w.quit();
  if (tip - height > 3) throw new Error(`the wallet is at ${height}, the server at ${tip}`);
  return `${first} to ${height} (server ${tip}), ${problems.length} problems${problems.length ? ` (${problems[0]})` : ''}, at most ${Math.round(most / 1024)} MB, saved and ended in ${s(ending)} s`;
});
await step('three encryptions (more than 12 s for the later ones is too slow: DESIGN-G2 5.4)', async () => {
  const fhe = zamaFhe(privateKeyToAccount(generatePrivateKey()), DEFAULT_RPC, false);
  const took: number[] = [];
  let blocked = 0;
  let beat = Date.now();
  const timer = setInterval(() => ((blocked = Math.max(blocked, Date.now() - beat - 50)), (beat = Date.now())), 50);
  for (let n = 0; n < 3; n++) {
    const at = Date.now();
    await fhe.encrypt(1n, TOKEN);
    took.push(Number(s(at)));
  }
  clearInterval(timer);
  fhe.close();
  const seen = `${took.join(', ')} s; Node stood still for up to ${(blocked / 1000).toFixed(1)} s; ${Math.round(process.resourceUsage().maxRSS / 1024)} MB`;
  if (Math.max(...took.slice(1)) > 12) throw new Error(seen);
  return seen;
});
rmSync(dir, { recursive: true });
process.exit(bad ? 1 : 0);
