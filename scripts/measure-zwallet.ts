// Measures what G0 quoted without raw data (review item R4): first sync of a new watch-only wallet, one-shot checks,
// memory and CPU of a long-running watcher. Sends nothing.
//   node scripts/measure-zwallet.ts --out evidence/zcash/zwallet-resources.json
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { LIGHTWALLETD, LOCAL, options, walletDir, ZWALLET_BIN } from '../services/src/core/config.ts';
import { sleep, toJson, waitFor, writeFileAtomic } from '../services/src/core/util.ts';
import { Zwallet } from '../services/src/zcash/zwallet.ts';

const { out } = options({ out: '' });
const zwallet = (...args: string[]) => {
  const t = Date.now();
  const r = spawnSync(ZWALLET_BIN, args, { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`zwallet ${args[0]} failed: ${r.stdout}`);
  return { totalMs: Date.now() - t, out: JSON.parse(r.stdout.trim().split('\n').at(-1)!) };
};
const dir = mkdtempSync(join(LOCAL, 'wallets/measure-'));
const report: Record<string, unknown> = { at: new Date().toISOString(), server: LIGHTWALLETD };
try {
  zwallet('import-ufvk', '--dir', dir, '--ufvk-file', walletDir('desk.ufvk.json'));
  const first = zwallet('once', '--dir', dir, '--server', LIGHTWALLETD);
  report.firstSync = { blocks: first.out.height - first.out.wallet.birthday + 1, syncMs: first.out.sync_ms, totalMs: first.totalMs };
  const checks: unknown[] = [];
  for (let i = 0; i < 10; i++) {
    const c = zwallet('once', '--dir', dir, '--server', LIGHTWALLETD);
    checks.push({ syncMs: c.out.sync_ms, totalMs: c.totalMs });
    await sleep(5000);
  }
  report.oneShotChecks = checks;
  const started = Date.now();
  const w = await Zwallet.open({ bin: ZWALLET_BIN, dir, server: LIGHTWALLETD });
  await waitFor('sync', 120_000, 100, async () => w.scan.complete);
  const syncedAfterMs = Date.now() - started;
  const samples: unknown[] = [];
  for (let i = 0; i < 13; i++) {
    const [rss, cpu] = execFileSync('ps', ['-o', 'rss=,time=', '-p', String(w.pid)], { encoding: 'utf8' }).trim().split(/\s+/);
    samples.push({ ms: Date.now() - started, rssKiB: Number(rss), cpuTime: cpu });
    await sleep(5000);
  }
  await w.quit();
  report.longRunning = { firstCompleteScanMs: syncedAfterMs, samples };
} finally {
  rmSync(dir, { recursive: true, force: true });
}
if (out) writeFileAtomic(out, `${toJson(report)}\n`);
console.log(toJson(report));
