// Shows that the confidential dollars of a CipherRamp order can be spent in an app of another team on BNB testnet: an order
// through the public website pays a brand-new address, and that address uses the app with nothing but what the order gave it.
//   node scripts/spend-elsewhere.ts --app conclave | veilline      says what it would do and what that costs
//     --check                         reads only: the other contract, its token, the gas price, the website
//     --rehearse                      sends nothing: the same calls in a simulation on the real state of chain 97
//     --yes --state <folder>          makes the run, or goes on with the one in that folder. Conclave also needs
//     --helper-key <file>             0x and 64 hex characters, mode 600: a wallet of ours with some tBNB, the second signer of the council
//     --site <address>                another website than the public one
// The state folder holds keys: outside the repository, mode 700. One run for each folder. Built for docs/PROGRESS.md, "Spend elsewhere".
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type Address, formatEther, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { makePublicClient, MIN_GAS_PRICE } from '../services/src/bsc/chain.ts';
import { LIGHTWALLETD, LIVE_DEPLOYMENT, LIVE_RPC, loadDeployment, options, readSecret, REPO } from '../services/src/core/config.ts';
import { errorText, sleep } from '../services/src/core/util.ts';
import { Lightwalletd } from '../services/src/zcash/lightwalletd.ts';
import { AMOUNTS, type AppId, APPS, READ_ON, STEPS } from './spend/apps.ts';
import { Stop } from './spend/once.ts';
import { webOrder } from './spend/order.ts';
import { GIFT, gwei, makePlan } from './spend/plan.ts';
import { rehearse } from './spend/rehearse.ts';
import { look, runSpend } from './spend/run.ts';
import { Secrets } from './spend/secrets.ts';
import { insideRepo, State } from './spend/state.ts';
import { verifySpend } from './spend/verify.ts';
import { liveZama } from './spend/zama.ts';

const MODES = ['--check', '--rehearse', '--yes'];
const args = process.argv.slice(2);
const modes = MODES.filter((m) => args.includes(m));
if (modes.length > 1) throw new Error(`one of ${MODES.join(', ')} at a time`);
const o = options({ app: '', state: '', 'helper-key': '', site: 'https://cipherramp.vercel.app' }, args.filter((a) => !MODES.includes(a)));
if (!Object.hasOwn(APPS, o.app)) throw new Error('--app is conclave or veilline');
const app = o.app as AppId;
const client = makePublicClient(LIVE_RPC);
const secrets = new Secrets();
/** Every line goes through the search for keys. */
const say = (event: string, more: object = {}) =>
  console.log(secrets.clean(JSON.stringify({ at: new Date().toISOString(), event, ...more }, (_, v) => (typeof v === 'bigint' ? String(v) : v))));

function readHelper(): { account: ReturnType<typeof privateKeyToAccount>; key: Hex } | null {
  const path = o['helper-key'];
  if (!path) return null;
  if (/[0-9a-f]{64}/i.test(path)) throw new Error('--helper-key takes the path of a file, not the key; it is now in the history of your shell'); // and not in this message
  if (insideRepo(path)) throw new Error('--helper-key must be a file outside the repository');
  const key: Hex = `0x${Buffer.from(readSecret(path)).toString('hex')}`;
  secrets.add(key);
  return { account: privateKeyToAccount(key), key };
}

function table(price: bigint): string {
  const plan = makePlan(app, price);
  const who = { new: 'new address', helper: 'helper wallet' };
  const rows = plan.lines.map((l, i) => `  ${`${i + 1}.`.padEnd(3)}${who[l.by].padEnd(14)}${STEPS[app].find((s) => s.id === l.id)!.what.padEnd(92)}${l.gas.toLocaleString('en-US').padStart(10)} gas  ${formatEther(l.cost)} tBNB`);
  return `${rows.join('\n')}
  The new address uses ${formatEther(plan.new.cost)} of the ${formatEther(GIFT)} tBNB that come with its order and keeps ${((Number(plan.new.left) / Number(GIFT)) * 100).toFixed(1)}%.${plan.moved ? `\n  Moved: ${plan.moved}.` : ''}
${plan.helper.gas ? `  The helper uses about ${formatEther(plan.helper.cost)} tBNB and must hold ${formatEther(plan.helper.needs)} before the start.\n` : ''}${plan.refused ? `  REFUSED: ${plan.refused}\n` : ''}`;
}

async function main(): Promise<number> {
  const x = APPS[app];
  if (!modes.length) {
    const amounts = Object.entries(AMOUNTS[app]).map(([k, v]) => `${k} ${Number(v) / 1e6}`).join(', ');
    console.log(`This would make ONE LIVE ORDER through ${o.site}, as a visitor does: one of the three runs a day of this network address.
The order pays a brand-new address 0.19 to 0.37 test dollars and ${formatEther(GIFT)} tBNB for gas; the desk's test wallets pay for it.
Then that address uses ${x.name}, an app of ${x.by} (${x.repo}, read on ${READ_ON}), at ${x.contract}.
Test dollars moved there: ${amounts}. All on BNB testnet, chain 97.

At ${gwei(MIN_GAS_PRICE)} gwei:
${table(MIN_GAS_PRICE)}
It would write evidence/g4-<UTC time>-spend-${app}.json. Nothing was started, and nothing was read from a network.
  To look first:  node scripts/spend-elsewhere.ts --app ${app} --check
  To do it:       node scripts/spend-elsewhere.ts --app ${app} --yes --state <folder outside the repository>${app === 'conclave' ? ' --helper-key <file>' : ''}`);
    return 1;
  }
  if (modes[0] === '--check') {
    const looked = await look(app, client, o.site, readHelper()?.account.address ?? null);
    for (const l of looked) console.log(secrets.clean(`${l.ok ? 'ok  ' : 'FAIL'} ${l.id}  ${l.detail}`));
    console.log('Read only; nothing was sent.');
    return looked.every((l) => l.ok) ? 0 : 1;
  }
  if (modes[0] === '--rehearse') {
    const { quote } = JSON.parse(readFileSync(join(REPO, 'web/public/recorded/run.json'), 'utf8')) as { quote: { recipient: Address } };
    const done = await rehearse(app, quote.recipient, { client, zama: liveZama(LIVE_RPC), say: console.log });
    for (const r of done) console.log(`${r.ok ? 'ok  ' : 'FAIL'} ${r.step.padEnd(12)} ${r.gas.toLocaleString('en-US').padStart(10)} gas${r.error ? `  ${r.error}` : ''}`);
    console.log('SIMULATED on the real state of chain 97, with inputs that Zama really encrypted. Nothing was sent.');
    return done.every((r) => r.ok) ? 0 : 1;
  }

  if (!o.state) throw new Error('--yes needs --state <folder outside the repository>');
  const helper = readHelper();
  const state = State.open(o.state, app, o.site);
  try {
    const path = await runSpend({ app, client, state, secrets, say, sleep, now: Date.now, zama: liveZama(LIVE_RPC), site: o.site, order: webOrder(o.site), helper, out: join(REPO, 'evidence') });
    const server = new Lightwalletd(LIGHTWALLETD);
    const { checks } = await verifySpend(JSON.parse(readFileSync(path, 'utf8')), { client, server, deployment: loadDeployment(LIVE_DEPLOYMENT) });
    server.close();
    for (const c of checks) say('verify', c);
    const good = checks.every((c) => c.ok);
    say('end', { good, next: `node scripts/verify-spend.ts ${path}` });
    return good ? 0 : 1;
  } finally {
    state.close();
  }
}

let code = 1;
try {
  code = await main();
} catch (e) {
  // No stack and no `cause`: they may quote what was sent.
  console.error(secrets.clean(`${e instanceof Stop ? 'STOPPED' : 'ERROR'}: ${e instanceof Stop ? e.message : errorText(e)}`));
}
process.exit(code);
