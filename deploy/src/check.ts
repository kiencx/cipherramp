// cr-check: what a person wants to know first. Exit code 0 when nothing is wrong that can be seen from the machine.
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { formatUnits } from 'viem';
import type { Facts } from './doctor.ts';
import { ALERT_STATE, deskFacts, FACTS, NAMES, readJson } from './machine.ts';

if (!existsSync(FACTS)) {
  console.log('cr-doctor has not run yet. Is the desk switched on? systemctl status cipherramp.target');
  process.exit(1);
}
const f = readJson<Facts>(FACTS);
const age = Math.round((Date.now() - f.at) / 1000);
const mb = (n: number) => `${Math.round(n / 1048576)} MB`;
let bad = age > 150;
const line = (ok: boolean, text: string) => {
  bad ||= !ok;
  console.log(`${ok ? 'ok   ' : 'LOOK '} ${text}`);
};
console.log(`Desk ${deskFacts().desk} (${deskFacts().chain}), seen ${age} s ago${age > 150 ? ': cr-doctor does not run' : ''}`);
if (!f.units) line(false, 'the desk is switched off (cipherramp.target)');
else for (const n of NAMES) line(f.units[n].state === 'active', `cr-${n}: ${f.units[n].state}, up ${Math.round(f.units[n].up / 60)} min, ${f.units[n].restarts} restarts by itself, ${mb(f.units[n].own)} (limit 1200 MB)`);
if (f.status && 'mode' in f.status) line(f.status.mode !== 'paused', `button: ${f.status.mode}${f.status.reason ? ` (${f.status.reason})` : ''}; /pay: ${f.status.own}; ${f.status.finished} runs finished, median ${f.status.medianSeconds ?? '-'} s; ${f.openRuns} of the website's runs under way`);
else if (f.status) line(false, `cr-api: ${f.status.error}`);
if (f.units) line(f.payer !== null, f.payer ? `payer: ${f.payer.spendable} zat, ${f.payer.notes} notes, ${f.payer.scan.complete ? 'scanned' : 'scanning'} at ${f.payer.scan.height}` : 'payer: no answer');
if (f.watcher) line(f.watcher.scan.complete && Object.keys(f.watcher.holds).length === 0, `watcher: ${f.watcher.scan.complete ? 'scanned' : 'scanning'} at ${f.watcher.scan.height}, ${Object.keys(f.watcher.holds).length} orders held`);
if (f.inventory !== null) line(BigInt(f.inventory) > 4_000_000n, `inventory: about ${formatUnits(BigInt(f.inventory), 6)} cUSDCMock`);
line(f.exceptions.length === 0, `payments that need a person: ${f.exceptions.length}`);
for (const e of f.exceptions) console.log(`        ${e.class} ${e.txid}/${e.pool}/${e.index}${e.order ? `, names order ${e.order}` : ''}`);
if (f.settledElsewhere) console.log(`        ${f.settledElsewhere} more left out: UNMATCHED here, but Settled on chain. Each of these orders was released once; a payer who says otherwise has paid a second time`);
line(f.alarms.length === 0, `alarms: ${f.alarms.length}`);
for (const a of f.alarms) console.log(`        ${new Date(a.at).toISOString()} ${a.text}`);
line(f.disk < 0.8, `disk: ${Math.round(f.disk * 100)}% full`);
line(!f.backup.error && f.backup.at !== null, `newest copy: ${f.backup.at ? `${Math.round((Date.now() - f.backup.at) / 60_000)} min old` : 'none'}${f.backup.error ? `, last try failed: ${f.backup.error}` : ''}`);
// What cr-alert found, with every number: its journal has them only without.
const told = Object.values(existsSync(ALERT_STATE) ? readJson<{ open: Record<string, { told: number | null; text: string }> }>(ALERT_STATE).open : {}).filter((o) => o.told !== null);
line(told.length === 0, `open problems of cr-alert: ${told.length}`);
for (const o of told) console.log(`        ${o.text}`);
// The chain itself is asked as a user without rights. Open orders are no fault; those past their time are cr-alert's.
if (process.argv[2] !== '--local') {
  let out: string;
  try {
    out = execFileSync('runuser', ['-u', 'cr-alert', '--', process.execPath, '--no-warnings', join(import.meta.dirname, 'orders.ts')], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 });
  } catch (e) {
    const x = e as { status: number | null; stdout?: string; stderr?: string };
    out = x.status === 1 ? x.stdout! : '';
    if (!out) line(false, `open orders on chain: could not be read: ${x.stderr?.trim() || 'no answer'}`);
  }
  const [head, ...rest] = out.trimEnd().split('\n');
  if (head) console.log(`ok    ${head}`);
  for (const l of rest) console.log(`        ${l.trim()}`);
}
if (f.rebootRequired) console.log('note  an update waits for the reboot at 04:30 UTC');
process.exit(bad ? 1 : 0);
