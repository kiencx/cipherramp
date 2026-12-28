// One run from the order to the evidence file, and the look around before it. Everything outside comes in as an argument,
// so that the tests drive the same code against a chain of their own.
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { type Address, formatEther, getAddress, type Hex, isAddressEqual, keccak256, type LocalAccount, type PublicClient, toFunctionSelector } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { TOKEN } from '../../protocol/constants.ts';
import { errorText, writeFileAtomic } from '../../services/src/core/util.ts';
import { type AppId, APPS, factoryAbi } from './apps.ts';
import { evidenceOf, render } from './evidence.ts';
import { askedPrice, type Deps, onChain97, Stop } from './once.ts';
import { type Order, sessionKeys } from './order.ts';
import { gwei, makePlan } from './plan.ts';
import { checkFresh, conclave, type Run, veilline } from './scenarios.ts';
import type { Secrets } from './secrets.ts';
import type { Zama } from './zama.ts';

export interface Looked {
  id: string;
  ok: boolean;
  detail: string;
}
/** Reads only. `helper`: its balance is looked at too. `site`: null leaves the website out, for a run whose order is made already. */
export async function look(app: AppId, client: PublicClient, site: string | null, helper: Address | null): Promise<Looked[]> {
  const out: Looked[] = [];
  const it = async (id: string, go: () => Promise<[boolean, string]>) => {
    const [ok, detail] = await go().catch((e): [boolean, string] => [false, errorText(e)]);
    out.push({ id, ok, detail });
    return ok;
  };
  const x = APPS[app];
  if (!(await it('chain', async () => { const id = await client.getChainId(); return [id === 97, `chain ${id}`]; }))) return out;
  await it('contract', async () => {
    const code = await client.getCode({ address: x.contract });
    if (!code) return [false, `there is no contract at ${x.contract} any more`];
    const missing = x.functions.filter((f) => !code.includes(toFunctionSelector(f).slice(2)));
    if (missing.length) return [false, `functions are missing: ${missing.join(', ')}`];
    return keccak256(code) === x.codeHash ? [true, `${x.name} at ${x.contract}: the code that was read, with all ${x.functions.length} functions`] : [false, 'its code is not the code that was read; read it again before anything is sent'];
  });
  await it('token', async () => {
    const token = await client.readContract({ address: x.contract, abi: factoryAbi, functionName: 'token' });
    return [isAddressEqual(token, TOKEN), `it takes ${token}${isAddressEqual(token, TOKEN) ? ', the token of an order' : `, and an order pays ${TOKEN}`}`];
  });
  await it('gas', async () => {
    const plan = makePlan(app, await askedPrice(client));
    return [!plan.refused, plan.refused ?? `at ${gwei(plan.price)} gwei the new address uses ${formatEther(plan.new.cost)} of the ${formatEther(plan.new.cost + plan.new.left)} tBNB of its order${plan.moved ? `; ${plan.moved}` : ''}`];
  });
  if (helper) {
    await it('helper', async () => {
      const [balance, price] = await Promise.all([client.getBalance({ address: helper }), askedPrice(client)]);
      const { needs } = makePlan(app, price).helper;
      return [balance >= needs, `${helper} holds ${formatEther(balance)} tBNB; ${formatEther(needs)} is asked for`];
    });
  }
  if (site) {
    await it('website', async () => {
      const r = await fetch(`${site.replace(/\/$/, '')}/api/status`, { signal: AbortSignal.timeout(15_000) });
      const s = (await r.json().catch(() => null)) as { mode?: string; reason?: string | null; budget?: { hourLeft?: number; dayLeft?: number } } | null;
      return [r.ok && s?.mode === 'live', s?.mode === 'live' ? `live, ${s.budget?.hourLeft} runs left this hour` : `not live: ${s?.mode ?? `HTTP ${r.status}`}${s?.reason ? `, ${s.reason}` : ''}`];
    });
  }
  return out;
}

export interface Setup extends Deps {
  app: AppId;
  zama: Zama;
  secrets: Secrets;
  site: string;
  order: Order;
  helper: { account: LocalAccount; key: Hex } | null;
  /** The evidence folder. */
  out: string;
}

/** Makes the run, or goes on with the one in the state folder. Returns the path of the evidence file. */
export async function runSpend(d: Setup): Promise<string> {
  const { app, client, state, secrets, say, helper } = d;
  const { data } = state;
  if (helper) secrets.add(helper.key);
  if (data.payeeKey) secrets.add(data.payeeKey);
  if (data.session) secrets.add(...sessionKeys(data.session).all);
  if (data.evidence) throw new Stop(`this run is over; its file is ${data.evidence}. Another run needs another --state folder`);
  if ((app === 'conclave') !== (helper !== null)) throw new Stop(app === 'conclave' ? 'Conclave needs --helper-key: a council has two signers' : 'veilline needs no helper');
  if (helper && data.helper && !isAddressEqual(data.helper, helper.account.address)) throw new Stop(`this run began with the helper ${data.helper}, not with ${helper.account.address}`);
  await onChain97(client);

  if (!data.receipt) {
    // An order that is on its way is not held up by a price; the steps look at it themselves.
    const looked = await look(app, client, data.session ? null : d.site, helper?.account.address ?? null);
    for (const l of looked) say('look', l);
    const bad = looked.filter((l) => !l.ok);
    if (bad.length && !data.session) throw new Stop(`nothing was started: ${bad.map((l) => `${l.id}: ${l.detail}`).join('; ')}`);
    if (helper) data.helper = helper.account.address;
    state.save();
    data.receipt = await d.order(d);
    state.save();
  }
  const receipt = data.receipt as { quote: { recipient: Address; payout: string; drip: string; token: Address }; settle: { block: string } };
  const a = sessionKeys(data.session!).recipient;
  if (!isAddressEqual(a.address, receipt.quote.recipient)) throw new Stop('the order paid another address than the one this folder holds the key of');
  if (helper && isAddressEqual(helper.account.address, a.address)) throw new Stop('the helper is the new address');
  const run: Run = { ...d, a, payout: BigInt(receipt.quote.payout), ...(helper && { b: helper.account }) };
  await checkFresh(run, { drip: BigInt(receipt.quote.drip), token: receipt.quote.token }, BigInt(receipt.settle.block));

  const checks = await (app === 'conclave' ? conclave : veilline)(run);
  for (const c of checks) say('check', c);
  if (!checks.every((c) => c.ok)) throw new Stop(`the steps went through, but the end is not as it should be: ${checks.filter((c) => !c.ok).map((c) => c.found).join('; ')}. No evidence file was written`);

  const finishedAt = new Date(d.now()).toISOString();
  const payee = data.payeeKey ? getAddress(privateKeyToAccount(data.payeeKey).address) : null;
  const path = join(d.out, `g4-${finishedAt.slice(0, 19).replaceAll(':', '-')}Z-spend-${app}.json`);
  if (existsSync(path)) throw new Stop(`${path} is there already`);
  writeFileAtomic(path, render(evidenceOf(data, payee, checks, finishedAt, false), secrets));
  data.evidence = path;
  state.save();
  say('written', { path });
  return path;
}
