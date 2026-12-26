// T-A1: every endpoint of DESIGN-G2 6.1 over HTTP, against the real contracts on a local fork, with a fake Zcash side.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { request } from 'node:https';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { type Hex, hexToBytes } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { RunView, Status } from '../../../protocol/api.ts';
import { AUTH_HEADER, CLIENT_IP_HEADER, signForwarded } from '../../../protocol/forwarder.ts';
import { quoteFromJson } from '../../../protocol/quote.ts';
import { type Env, simulatedEnvironment } from '../../../scripts/environment.ts';
import { apiServer } from '../../src/api/http.ts';
import { WatchedFhe } from '../../src/api/relayer.ts';
import { ApiService } from '../../src/api/service.ts';
import { tokenAbi } from '../../src/bsc/abi.ts';
import { encryptThread } from '../../src/bsc/encrypt-thread.ts';
import { decryptSoon, zamaFhe } from '../../src/bsc/fhe.ts';
import { loadDeskKey } from '../../src/core/config.ts';
import { TOKEN } from '../../src/core/constants.ts';
import { nullifierOf, type Pool } from '../../src/core/nullifier.ts';
import { sleep } from '../../src/core/util.ts';
import { DeskDb } from '../../src/desk/db.ts';
import { decryptFree } from '../../src/desk/owner.ts';
import { QuoteService } from '../../src/desk/quoteService.ts';
import { checkReservation } from '../../src/desk/taker.ts';
import { Watcher } from '../../src/desk/watcher.ts';
import { FakePayer, visitor, type Visitor } from '../support/api.ts';
import { FakeZcash } from '../support/fakes.ts';

const KEY = hexToBytes(generatePrivateKey());
const zcash = new FakeZcash();
const db = new DeskDb(':memory:');
const payer = new FakePayer(zcash);
let env: Env;
let api: ApiService;
let watcher: Watcher;
let door: Server;
let relayer: WatchedFhe;
let port = 0;
let running = true;
let work: Promise<void>;

beforeAll(async () => {
  env = await simulatedEnvironment(`api-${Date.now()}`);
  const { accounts, chain, client, config } = env;
  relayer = new WatchedFhe(encryptThread(zamaFhe(accounts.reserver, config.rpcUrl, true), { address: accounts.reserver.address, rpcUrl: config.rpcUrl, simulated: true }), chain.desk); // as in cli/api.ts
  const quotes = await QuoteService.start({ db, chain, server: zcash, fhe: relayer, reserver: accounts.reserver, quoteSigner: accounts.quoteSigner, payTo: zcash.info.address });
  watcher = await Watcher.start({ db, wallet: zcash, server: zcash, chain, settler: accounts.settler, fhe: zamaFhe(accounts.settler, config.rpcUrl, true), deskKey: loadDeskKey(config.keys) });
  api = new ApiService({ db, chain, quotes, payer, server: zcash, relayer, balance: (address) => client.getBalance({ address }), inventory: { free: 500_000_000n, at: 0 }, payTo: zcash.info.address, log: () => {} });
  door = apiServer(api, { key: KEY, tls: null, log: () => {} });
  await new Promise<void>((r) => door.listen(0, '127.0.0.1', r));
  port = (door.address() as AddressInfo).port;
  work = (async () => {
    while (running) {
      for (const tx of zcash.txs.values()) watcher.onTx(structuredClone(tx));
      await watcher.tick().catch(() => {});
      watcher.publish();
      await api.pass();
      await sleep(300);
    }
  })();
}, 180_000);
afterAll(async () => {
  running = false;
  await work;
  api?.stop();
  await api?.idle();
  watcher?.stop();
  relayer?.close();
  door?.close();
  env?.close();
  if (env) rmSync(dirname(env.configPath), { recursive: true, force: true }); // throwaway keys
}, 60_000);

async function ask<T>(method: string, path: string, v: Visitor | null = null, body: unknown = undefined, secret: Hex | null = v?.secret ?? null) {
  const text = body === undefined ? '' : JSON.stringify(body);
  const clientIp = v?.ip ?? '198.51.100.1';
  const headers: Record<string, string> = { [CLIENT_IP_HEADER]: clientIp, [AUTH_HEADER]: signForwarded(KEY, { method, path, body: text, clientIp }, Date.now() / 1000) };
  if (secret) headers.authorization = `Bearer ${secret}`;
  const r = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers, ...(text && { body: text }) });
  return { status: r.status, body: (await r.json()) as T };
}
const view = async (id: string, v: Visitor | null) => (await ask<{ view: RunView }>('GET', `/api/runs/${id}?after=0`, v)).body.view;
async function until(id: string, v: Visitor, ...states: string[]): Promise<RunView> {
  for (let i = 0; i < 180; i++) {
    const now = await view(id, v);
    if (states.includes(now.state)) return now;
    await sleep(1000); // well within the 120 requests a minute one visitor has
  }
  throw new Error(`still ${(await view(id, v)).state}`);
}

it('a demo run through the API: check, pay, release; both POSTs repeated; every refusal on the way', async () => {
  let s = await ask<Status>('GET', '/api/status');
  for (let i = 0; s.status !== 200 || s.body.mode !== 'live'; s = await ask<Status>('GET', '/api/status')) {
    if (++i > 100) throw new Error(JSON.stringify(s));
    await sleep(500);
  }
  // Today's limits of the desk: 12 releases an hour, 10 cUSDCMock an order.
  expect(s.body).toMatchObject({ budget: { hourLeft: 9, dayLeft: 78 }, limits: { maxOrder: '10000000', maxZat: 300_000, demoMinZat: 30_000, demoMaxZat: 60_000, minConf: 3 }, desk: env.chain.desk, payTo: zcash.info.address });

  const [recipient, checker] = [privateKeyToAccount(generatePrivateKey()), privateKeyToAccount(generatePrivateKey())];
  const v = visitor({ recipient: recipient.address, checker: checker.address });
  expect((await ask('POST', '/api/runs', v, { ...v.body, zatoshi: '1' })).status).toBe(400);
  const made = await ask<{ runId: string; view: RunView }>('POST', '/api/runs', v, v.body);
  expect(made.status).toBe(201);
  const id = made.body.runId;
  expect(await ask('POST', '/api/runs', v, v.body)).toMatchObject({ status: 200, body: { runId: id } });
  const again = visitor({}, v.ip);
  expect(await ask('POST', '/api/runs', again, again.body)).toMatchObject({ status: 429, body: { scope: 'visitor' } });
  expect((await ask('POST', `/api/runs/${id}/pay`, v, {})).status).toBe(409); // not reserved yet
  expect((await ask('POST', `/api/runs/${id}/leave`, v, {})).status).toBe(409);

  const reserved = await until(id, v, 'RESERVED');
  // What the page does before it pays: DESIGN section 5, with the key of the checker.
  const { desk, quote, signature } = reserved.signedQuote!;
  const check = await checkReservation(
    { chain: env.chain, server: zcash, fhe: zamaFhe(checker, env.config.rpcUrl, true) },
    { zatoshi: 30_000n, recipient: recipient.address, checker: checker.address, wantsGas: true }, { desk, quote: quoteFromJson(quote), signature }, reserved.reserve!.tx,
  );
  expect(check).toMatchObject({ ok: true, locked: BigInt(quote.payout) });
  expect((await view(id, null)).signedQuote).toBeUndefined();
  expect((await ask('POST', `/api/runs/${id}/pay`, v, {}, null)).status).toBe(404);
  expect((await ask('POST', `/api/runs/${id}/pay`, v, {})).status).toBe(202);
  expect((await ask('POST', `/api/runs/${id}/pay`, v, {})).status).toBe(200);

  await until(id, v, 'PAID');
  zcash.set(reserved.orderId!.slice(2), 'confirmed', zcash.tip + 1);
  zcash.tip += 2;
  const done = await until(id, v, 'SETTLED');
  expect(payer.requests).toHaveLength(1);
  const handle = await env.client.readContract({ address: TOKEN, abi: tokenAbi, functionName: 'confidentialBalanceOf', args: [recipient.address] });
  expect(await decryptSoon(zamaFhe(recipient, env.config.rpcUrl, true), handle, TOKEN)).toBe(BigInt(quote.payout));
  expect(await env.client.getBalance({ address: recipient.address })).toBe(BigInt(quote.drip));
  // The opening leads to the nullifier the contract has marked as used.
  const n = nullifierOf(env.chain.desk, { txid: done.payment!.txid, pool: done.payment!.pool as Pool, index: done.payment!.index, payKey: done.opening!.payKey });
  expect([done.settle!.nullifier, await env.chain.paymentUsed(n), done.settle!.final, done.settle!.dripFailed]).toEqual([n, true, true, false]);
  for (const t of [done.reserve!, done.settle!]) expect((await env.client.getTransactionReceipt({ hash: t.tx })).blockNumber.toString()).toBe(t.block);
  expect((await view(id, null)).opening).toEqual(done.opening);
  expect((await ask<Status>('GET', '/api/status')).body.lastRun!.seconds).toBeGreaterThan(0);
}, 240_000);

it('an own-wallet order, the queue, leaving it, and a desk that is full', async () => {
  const own = visitor({ mode: 'own', zatoshi: '20000', wantsGas: false });
  const { body: { runId } } = await ask<{ runId: string }>('POST', '/api/runs', own, own.body);
  // One token an hour with today's limits.
  const second = visitor({ mode: 'own' });
  expect(await ask('POST', '/api/runs', second, second.body)).toMatchObject({ status: 429, body: { scope: 'global', retryAt: expect.any(Number) } });

  const demo = Array.from({ length: 7 }, () => visitor());
  const answers = [];
  for (const v of demo) answers.push(await ask<{ runId: string; view: RunView; queueFull?: boolean }>('POST', '/api/runs', v, v.body));
  expect(answers.map((a) => a.status)).toEqual([201, 201, 201, 201, 201, 201, 409]);
  expect(answers[6]!.body).toMatchObject({ queueFull: true });
  expect(answers[4]!.body.view).toMatchObject({ state: 'QUEUED', queue: { position: 2 } });
  for (const i of [3, 4, 5]) expect((await ask('POST', `/api/runs/${answers[i]!.body.runId}/leave`, demo[i]!, {})).status).toBe(200);
  expect((await view(answers[4]!.body.runId, null)).problem!.code).toBe('left');

  // Four reservations at once, one nonce after the other.
  for (const i of [0, 1, 2]) await until(answers[i]!.body.runId, demo[i]!, 'RESERVED');
  const mine = await until(runId, own, 'RESERVED');
  expect(db.outbox('reserver').map((r) => r.nonce)).toEqual(db.outbox('reserver').map((_, i) => i));
  const { quote } = mine.signedQuote!;
  zcash.add([{ memo: quote.memo, zat: 20_000 }], zcash.tip + 1, quote.orderId.slice(2));
  zcash.tip += 2;
  expect((await until(runId, own, 'SETTLED')).payment!.confirmations).toBe(3);
  const strange = await view(runId, null);
  expect([strange.state, strange.payment, strange.opening]).toEqual(['SETTLED', undefined, undefined]);
}, 280_000);

it('an empty desk', async () => {
  const free = await decryptFree(env.client, env.chain.desk, env.ownerFhe);
  const { lowerInventory } = await import('../../src/desk/owner.ts');
  await lowerInventory(env.ownerContext, 1n, env.restoreNote);
  expect(free).toBeGreaterThan(1n);
  db.write('x', () => db.sql.exec("DELETE FROM buckets; UPDATE runs SET finished_ms=1 WHERE finished_ms IS NULL"));
  const v = visitor();
  const { body: { runId } } = await ask<{ runId: string }>('POST', '/api/runs', v, v.body);
  expect((await until(runId, v, 'NO_INVENTORY')).problem!.code).toBe('no_inventory');
  expect((await ask<Status>('GET', '/api/status')).body).toMatchObject({ mode: 'paused', reason: 'the desk is out of test dollars' });
  expect((await ask('POST', '/api/runs', visitor(), visitor().body)).status).toBe(503);
}, 180_000);

it('the process itself (cli/api.ts): TLS, status, liveness file, end; no key in what it prints', async () => {
  const dir = dirname(env.configPath);
  const at = (f: string) => join(dir, f);
  const key = generatePrivateKey();
  writeFileSync(at('forwarder.key'), key, { mode: 0o600 });
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', at('tls.key'), '-out', at('tls.crt'), '-days', '2', '-subj', '/CN=cr-api', '-addext', 'subjectAltName=IP:127.0.0.1'], { stdio: 'ignore' });
  const listen = { host: '127.0.0.1', port: 20_000 + (process.pid % 20_000) };
  const { chain, rpcUrl, desk, keys } = env.config;
  writeFileSync(at('api.json'), JSON.stringify({
    chain, rpcUrl, desk, keys, lightwalletd: 'http://127.0.0.1:1', db: at('api.db'), payerSocket: at('none.sock'), payTo: 'utest1fake', inventory: { free: '1000', at: 0 },
    listen, forwarderKey: at('forwarder.key'), tls: { key: at('tls.key'), cert: at('tls.crt') }, alive: at('api.alive'),
  }));
  const child = spawn(process.execPath, ['--no-warnings', join(import.meta.dirname, '../../src/cli/api.ts'), '--config', at('api.json')]);
  let out = '';
  for (const s of [child.stdout, child.stderr]) s.on('data', (c) => (out += c));
  const ended = new Promise<number | null>((r) => child.once('exit', (code) => r(code)));
  try {
    const path = '/api/status';
    const get = () => new Promise<{ status: number; text: string }>((resolve) => {
      const mark = signForwarded(hexToBytes(key), { method: 'GET', path, body: '', clientIp: '198.51.100.7' }, Date.now() / 1000);
      const r = request({ ...listen, path, ca: readFileSync(at('tls.crt'), 'utf8'), headers: { [AUTH_HEADER]: mark, [CLIENT_IP_HEADER]: '198.51.100.7' } }, (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => resolve({ status: res.statusCode!, text }));
      });
      r.on('error', (e) => resolve({ status: 0, text: String(e) }));
      r.end();
    });
    let s = await get();
    for (let i = 0; s.status !== 200 && i < 60; i++, s = await get()) await sleep(500);
    expect([s.status, s.text, out]).toEqual([200, expect.stringContaining('"mode":"paused"'), expect.stringContaining('"event":"ready"')]);
    expect(existsSync(at('api.alive'))).toBe(true);
  } finally {
    child.kill('SIGTERM');
  }
  expect(await ended).toBe(0);
  for (const f of ['bsc/reserver.key', 'bsc/quote-signer.key', 'forwarder.key']) expect(out).not.toContain(readFileSync(at(f), 'utf8').trim().slice(2));
  expect(out).not.toContain('198.51.100');
}, 120_000);
