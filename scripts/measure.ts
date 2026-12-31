// Times and gas of the live runs, from the files in evidence/ alone: no network, no key. Prints docs/MEASUREMENTS.md.
//   pnpm measure            prints it
//   pnpm measure --check    exit code 1 when docs/MEASUREMENTS.md says something else
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { REPO } from '../services/src/core/config.ts';
import type { Case, Step } from '../services/src/core/timings.ts';

interface Live {
  case: Case;
  simulated: boolean;
  startedAt: string;
  assertions: { ok: boolean }[];
  timings: { step: Step; ms: number }[];
  quote: { drip: string };
  reserve: { gasUsed: string };
  settle?: { gasUsed: string } | null;
  expire?: { gasUsed: string } | null;
  spend?: { gasUsed: string } | null;
}
const dir = join(REPO, 'evidence');
const names = readdirSync(dir).filter((f) => f.endsWith('.json')).sort();
const runs = names.filter((f) => f.startsWith('g1-')).map((f) => ({ f, j: JSON.parse(readFileSync(join(dir, f), 'utf8')) as Live })).filter(({ j }) => j.simulated === false);
/** The orders whose dollars were then used in an app of another team; the receipt is the outer part of the file. */
const spends = names.filter((f) => /^g4-.*-spend-\w+\.json$/.test(f));
const receipts = [...names.filter((f) => f.endsWith('-receipt.json')), ...spends];
/** Receipts hold no times and no gas, only what was agreed. By name: `-local-web-` is the website on the laptop, `-server-` the desk on its machine, `-hosted-web-` the public website. */
const [laptop, server, hosted] = ['-local-web-', '-server-', '-hosted-web-'].map((where) => receipts.filter((f) => f.includes(where))) as [string[], string[], string[]];
if (laptop.length + server.length + hosted.length + spends.length !== receipts.length) throw new Error('a receipt whose name does not say where it was made');
const receiptDrips = receipts.map((f) => (JSON.parse(readFileSync(join(dir, f), 'utf8')) as Pick<Live, 'quote'>).quote.drip);
if (runs.some(({ j }) => !j.assertions.every((a) => a.ok))) throw new Error('a run whose assertions do not all hold is no measurement');

const at = (j: Live, step: Step) => j.timings.find((t) => t.step === step)?.ms;
/** Seconds from one step to another; null where a run has not got both. */
const between = (j: Live, a: Step | null, b: Step): number | null => {
  const [x, y] = [a === null ? 0 : at(j, a), at(j, b)];
  return x === undefined || y === undefined ? null : (y - x) / 1000;
};
const known = (v: (number | null)[]) => v.filter((x): x is number => x !== null).sort((a, b) => a - b);
const median = (v: number[]) => (v.length % 2 ? v[(v.length - 1) / 2]! : (v[v.length / 2 - 1]! + v[v.length / 2]!) / 2);
const s = (n: number) => `${n.toFixed(n < 10 ? 1 : 0)} s`;

const paid = runs.filter(({ j }) => j.settle);
const STEPS: [what: string, from: Step | null, to: Step, of: typeof runs][] = [
  ['Quote signed → dollars locked, final on BNB Chain, and decrypted by the payer', 'quote signed', 'lock decrypted by the taker', runs],
  ['Payment sent → seen by the desk, in the mempool', 'payment broadcast', 'payment first seen by the desk', paid],
  ['Payment sent → three Zcash confirmations', 'payment broadcast', 'minConf reached', paid],
  ['Three confirmations → release final on BNB Chain', 'minConf reached', 'settlement final', paid],
  ['Release final → balance decrypted by the recipient', 'settlement final', 'balance decrypted by the recipient', paid],
  ['**Payment sent → balance decrypted by the recipient**', 'payment broadcast', 'balance decrypted by the recipient', paid],
];
const row = ([what, a, b, of]: (typeof STEPS)[number]) => {
  const v = known(of.map(({ j }) => between(j, a, b)));
  return `| ${what} | ${v.length} | ${s(median(v))} | ${s(v[0]!)} | ${s(v.at(-1)!)} |`;
};
const gas = (what: string, v: (string | undefined)[]) => {
  const n = known(v.map((x) => (x === undefined ? null : Number(x))));
  const mid = Math.round(median(n));
  return `| ${what} | ${n.length} | ${mid.toLocaleString('en-US')} | ${n[0]!.toLocaleString('en-US')} to ${n.at(-1)!.toLocaleString('en-US')} | ${(mid * 1e-10).toFixed(7)} |`;
};
const mid = (v: (string | undefined)[]) => median(known(v.map((x) => (x === undefined ? null : Number(x)))));
const ownGas = (mid(runs.map(({ j }) => j.reserve.gasUsed)) + mid(paid.map(({ j }) => j.settle?.gasUsed))) * 1e-10;
/** Every amount of gas that orders carried, the oldest first, with its size beside the gas of the two calls. */
const drips = [...paid.map(({ j }) => j.quote.drip), ...receiptDrips];
const carried = [...new Set(drips)].map((d) => ({ tbnb: Number(d) / 1e18, orders: drips.filter((x) => x === d).length }));
const count = (c: Case) => runs.filter(({ j }) => j.case === c).length;

/** What the server's 24-hour tests said, from the first lines of their reports: every run of those hours, with the failed ones. */
const soaks = readdirSync(dir).filter((f) => /^g2-soak-.*\.md$/.test(f)).sort().map((f) => {
  const t = readFileSync(join(dir, f), 'utf8');
  const [, from, to, hours, how] = /^# Soak, (\S+) to (\S+) \(([\d.]+) h\)(?:: (.+))?$/m.exec(t) ?? [];
  const [, states, mid, longest] = /^All runs by state: (.+?)\. Seconds to release: median (\d+), longest (\d+)\.$/m.exec(t) ?? [];
  // Only what the tool wrote above its table: below it a person may have added words of their own.
  const head = t.split('\n| | What', 1)[0]!;
  const bad = /^(\d+) ROW\(S\) FAILED\./m.exec(head)?.[1];
  const result = how?.toLowerCase() ?? (bad ? `${bad} row(s) failed` : /^No row failed\. /m.test(head) ? 'no row failed' : undefined);
  if (!from || !to || !states || !result) throw new Error(`${f} does not begin like a soak report`);
  const short = (x: string) => `${x.slice(0, 10)} ${x.slice(11, 16)}`;
  return `| [${f}](../evidence/${f}) | ${short(from)} to ${short(to)} UTC, ${hours} h | ${result} | ${states} | ${mid} s | ${longest} s |`;
});
/** Counted by hand from the desk's public events, not from evidence/: how much more happened than has a file here. */
const DESK = { block: 151_664_371, when: '31 December 2026, 09:54 UTC', reserved: 137, released: 115, expired: 22, inOutage: 12 };
const [ended, planned] = [runs.length + receipts.length, runs.length - paid.length];
if (DESK.released + DESK.expired !== DESK.reserved) throw new Error('the count of the desk does not add up');

const text = `# Measurements

Made by \`pnpm measure\` from the files in \`evidence/\`. Both networks are public testnets; nothing here is simulated. The
samples are small. All times and gas below are of runs on 22 December 2026 from one laptop, not from a server.

## Orders on the live testnets

${runs.length + receipts.length} orders: ${runs.length} by script (milestone G1), ${laptop.length} through the website on a laptop, ${server.length} on the desk's own server and ${hosted.length} through the public website (G2)${spends.length ? `, and ${spends.length} whose dollars were then used in an app of another team` : ''}. ${paid.length + receipts.length} were paid and released. The other ${planned} were meant to end without a release.

| Case | Orders | What it shows |
|---|---|---|
| e1 | ${count('e1')} | Paid, released, and the new wallet spends from its own balance with the gas it was given |
| e2 | ${count('e2')} | The desk has too little: the lock decrypts to 0 and the payer does not pay |
| e3 | ${count('e3')} | Nobody pays: the lock returns to the desk after its expiry |
| e4 | ${count('e4')} | The watcher is killed while the payment waits: it is released once |
| e5 | ${count('e5')} | A payment that is too small releases nothing; the right one after it does |
| website | ${laptop.length} | One-button runs in a real browser; in one of them \`cr-api\` was killed after the payment |${server.length ? `\n| server | ${server.length} | The desk on its rented machine, since 23 December; the visitor there is a program with the website's code |` : ''}${hosted.length ? `\n| public website | ${hosted.length} | Runs through cipherramp.vercel.app, against the desk on its machine, in a real browser or, for the site's recorded run and the order that is open at both ends, by a script with the website's code; ${hosted.filter((f) => f.includes('own-wallet')).length} of them paid from a wallet that is not the desk's |` : ''}${spends.length ? `\n| app of another team | ${spends.length} | Runs through cipherramp.vercel.app by \`scripts/spend-elsewhere.ts\`; the new address then used its dollars in that app with the gas of its order |` : ''}

### What is not in these files

These are the ${ended} orders that have a file here, not all orders of the desk. Up to block ${DESK.block.toLocaleString('en-US')} (${DESK.when})
its public events show ${DESK.reserved} reserved orders: ${DESK.released} released and ${DESK.expired} expired. ${planned} of the expired ones are cases e2 and e3 above. ${DESK.inOutage} were
reserved on 24 December from 09:42 UTC on, while Zama's testnet did not decrypt new values in time, so nobody paid them. The other
${DESK.expired - planned - DESK.inOutage} ended unpaid too. Most orders without a file were made by the tests that let the server run for up to 24 hours, with faults made on purpose.
The reports of those that have ended count every run, also the failed ones:

| Report | Time | Result | Runs | Median to release | Longest |
|---|---|---|---|---|---|
${soaks.join('\n')}

The nine \`FAILED\` runs ended before anything was paid: Zama's testnet did not decrypt their lock in time. Times to the release are the server's own, from the start of a run
and with its time in the queue: the longest of the third report waited there for 32 minutes, in a burst made on purpose.

## Time

| Step | Runs | Median | Fastest | Slowest |
|---|---|---|---|---|
${STEPS.map(row).join('\n')}

Most of the wait is Zcash: three blocks, at uneven intervals on this testnet. The orders of the websites and the server are not
in this table, because their receipts hold no times.

## Gas on BNB Smart Chain testnet

| Call | Transactions | Median gas | Range | tBNB at 0.1 gwei |
|---|---|---|---|---|
${[
  gas('`reserve`', runs.map(({ j }) => j.reserve.gasUsed)), gas('`settle`, to a new address', runs.map(({ j }) => j.settle?.gasUsed)),
  gas('`expire`', runs.map(({ j }) => j.expire?.gasUsed)), gas("A confidential transfer by the recipient", runs.map(({ j }) => j.spend?.gasUsed)),
].join('\n')}

The payer needs no BNB. For an order the desk pays \`reserve\` and \`settle\`, and on top of that it sends the recipient gas for its
first transfers: ${carried.map((c) => `${c.tbnb} tBNB in ${c.orders} orders, ${(c.tbnb / ownGas).toFixed(1)} times the gas of the two calls`).join('; ').replace('in 1 orders', 'in 1 order')}.

## Files

${[...runs.map(({ f }) => f), ...receipts].map((f) => `- \`evidence/${f}\``).join('\n')}

Each can be checked without a key: \`pnpm verify evidence/<file>\`.${spends.length ? ' For the `g4` files, `pnpm verify:spend evidence/<file>` also checks what the address did afterwards.' : ''}
`;
if (process.argv.includes('--check')) {
  const same = readFileSync(join(REPO, 'docs/MEASUREMENTS.md'), 'utf8') === text;
  console.log(same ? 'docs/MEASUREMENTS.md says what the evidence says' : 'docs/MEASUREMENTS.md differs: pnpm measure > docs/MEASUREMENTS.md');
  process.exitCode = same ? 0 : 1;
} else process.stdout.write(text);
