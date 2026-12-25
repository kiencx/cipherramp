// Milestone G1, end to end: DESIGN sections 3, 11.3 and 12.
//   pnpm g1 --case e1 | e2 | e3 | e4 | e5 | all          local fork of chain 97 (simulated BNB Chain and Zama)
//   pnpm g1 --case e1 --chain live --confirm 97          the public testnet
// Zcash is the real testnet in both modes: e1 and e4 pay 20,000 zat each, e5 twice, between the project's own wallets.
// Exits 0 only if every assertion holds. Writes evidence/g1-<time>-<case>[-sim].json.
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { decodeEventLog, type Hex, hexToBytes, type LocalAccount, parseAbiItem } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { deskAbi, tokenAbi } from '../services/src/bsc/abi.ts';
import { decryptSoon, zamaFhe } from '../services/src/bsc/fhe.ts';
import { LIGHTWALLETD, options, REPO, walletDir, ZWALLET_BIN } from '../services/src/core/config.ts';
import { CHAIN_ID, HOST, TOKEN } from '../services/src/core/constants.ts';
import { writeEvidence } from '../services/src/core/evidence.ts';
import { nullifierOf } from '../services/src/core/nullifier.ts';
import { quoteToJson } from '../services/src/core/quote.ts';
import { type Case, CASES, EVIDENCE_SCHEMAS, Timings } from '../services/src/core/timings.ts';
import { errorText, sleep, waitFor } from '../services/src/core/util.ts';
import { DeskDb, type PaymentRow } from '../services/src/desk/db.ts';
import { decryptFree, lowerInventory, restoreInventory, sendCall } from '../services/src/desk/owner.ts';
import { preflight } from '../services/src/desk/preflight.ts';
import { QuoteService } from '../services/src/desk/quoteService.ts';
import { checkReservation } from '../services/src/desk/taker.ts';
import type { Checked } from '../services/src/desk/verify.ts';
import { Watcher } from '../services/src/desk/watcher.ts';
import { Lightwalletd } from '../services/src/zcash/lightwalletd.ts';
import { Payer } from '../services/src/zcash/payer.ts';
import { Zwallet } from '../services/src/zcash/zwallet.ts';
import { type Env, liveEnvironment, simulatedEnvironment, SIMULATED_PARTS } from './environment.ts';
import { WatcherProcess } from './watcher-process.ts';

const ZATOSHI = 20_000n;
const MINUTE = 60_000;

const o = options({ case: 'e1', chain: 'sim', confirm: '' });
if (o.chain !== 'sim' && o.chain !== 'live') throw new Error('--chain is sim or live');
if (o.chain === 'live' && o.confirm !== '97') throw new Error('this sends transactions on the public testnet; add --confirm 97');
const wanted = o.case === 'all' ? [...CASES] : CASES.filter((c) => c === o.case);
if (!wanted.length) throw new Error(`--case is one of ${CASES.join(', ')}, all`);

const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const say = (text: string) => console.log(`${new Date().toISOString().slice(11, 19)}  ${text}`);

say(o.chain === 'sim' ? `SIMULATED chain 97. ${SIMULATED_PARTS.join('. ')}. Zcash testnet is real.` : 'LIVE on the public BNB Smart Chain testnet');
const env: Env = o.chain === 'live' ? await liveEnvironment() : await simulatedEnvironment(`sim-${stamp}`);
const { client, chain, config, accounts } = env;
const dir = join(env.configPath, '..');
const db = new DeskDb(config.db);
const server = new Lightwalletd(LIGHTWALLETD);
const watchLog = join(dir, 'watcher.log.jsonl');
let payerWallet: Zwallet | null = null;
let watcher: WatcherProcess | null = null;

/** Step times of the case that is running. */
let started = Date.now();
let timings = new Timings(started);
/** The order of the case that is running; events of leftover orders are not its steps. */
let current: Hex | null = null;
const mark: Timings['mark'] = (step, at) => timings.mark(step, at);

async function bscTx(hash: Hex) {
  const r = await client.getTransactionReceipt({ hash });
  // HCULimit keeps its meter in one slot of 48-bit fields: block cap, used in this block, metered block, ...
  const hcu = await client
    .getStorageAt({ address: HOST.hcuLimit.address, slot: '0xc13af6c514bff8997f30c90003baa82bd02aad978179d1ce58d85c4319ad6500', blockNumber: r.blockNumber })
    .then((v) => {
      const field = (n: bigint) => (BigInt(v ?? 0) >> (48n * n)) & 0xffff_ffff_ffffn;
      return field(2n) === r.blockNumber ? field(1n) : undefined;
    })
    .catch(() => undefined); // old state is not served by public nodes
  return { tx: hash, block: r.blockNumber, gasUsed: r.gasUsed, hcuInBlock: hcu };
}
async function settleCount(orderId: Hex, fromBlock: bigint): Promise<number> {
  const latest = await client.getBlockNumber({ cacheTime: 0 });
  let n = 0;
  for (let from = fromBlock; from <= latest; from += 1000n) {
    const toBlock = from + 999n < latest ? from + 999n : latest;
    const event = parseAbiItem('event Settled(bytes32 indexed orderId, bytes32 nullifier)');
    n += (await client.getLogs({ address: chain.desk, event, args: { orderId }, fromBlock: from, toBlock })).length;
  }
  return n;
}
const newAccount = (): LocalAccount => {
  const key = generatePrivateKey();
  env.secrets.push(hexToBytes(key));
  return privateKeyToAccount(key);
};
const describeNote = async (p: PaymentRow) => ({
  txid: p.txid, pool: p.pool, index: p.index, zat: p.zat, height: p.height, blockHash: p.blockHash,
  confirmations: (await server.latest()).height - p.height! + 1,
});
async function startWatcher(): Promise<WatcherProcess> {
  watcher = new WatcherProcess(env.configPath, watchLog);
  await watcher.until('the first complete scan', 5 * MINUTE, (e) => e.event === 'caught-up');
  return watcher;
}

// -- Preflight ----------------------------------------------------------------------------------------------------
const probe = await Zwallet.open({ bin: ZWALLET_BIN, dir: config.watchWallet, server: LIGHTWALLETD });
const watchInfo = probe.info;
await probe.quit();
const quotes = await QuoteService.start({
  db, chain, server, fhe: zamaFhe(accounts.reserver, config.rpcUrl, env.sim !== null), reserver: accounts.reserver,
  quoteSigner: accounts.quoteSigner, payTo: watchInfo.address,
  log: (event, data) => {
    if (data?.orderId === current) timings.markEvent(event);
    if (event === 'resume-failed') say(`left over from an earlier run: ${data?.error}`);
  },
});
const roles = { owner: accounts.owner.address, reserver: accounts.reserver.address, settler: accounts.settler.address, quoteSigner: accounts.quoteSigner.address };
const checks = await preflight({
  client, chain, server, watch: watchInfo, roles, payout: (ZATOSHI * 621n) / 100n, simulated: env.sim !== null,
  free: () => decryptFree(client, chain.desk, env.ownerFhe),
});
for (const c of checks) say(`preflight ${c.ok ? 'ok  ' : 'FAIL'} ${c.id}: ${c.detail}`);

async function payer(): Promise<Zwallet> {
  if (!payerWallet) {
    payerWallet = await Zwallet.open({ bin: ZWALLET_BIN, dir: walletDir('payer'), server: LIGHTWALLETD });
    const w = payerWallet;
    await waitFor('the payer wallet to be synced', 5 * MINUTE, 500, async () => w.scan.complete);
    const have = await w.spendable();
    if (have < 100_000) throw new Error(`the payer wallet has only ${have} zat to spend`);
  }
  return payerWallet;
}

// -- Cases --------------------------------------------------------------------------------------------------------
class Result {
  readonly assertions: Checked[] = [];
  /** Fields of the evidence file. */
  readonly data: Record<string, unknown> = {};
  expect(id: string, ok: boolean, detail: string): void {
    this.assertions.push({ id, ok, detail });
    say(`${ok ? 'ok  ' : 'FAIL'} ${id}: ${detail}`);
  }
}

/** Quote and reservation, then the taker's six checks with the checker key. */
async function reserve(r: Result, zatoshi: bigint, over: { payWindowBlocks?: number; lockSeconds?: number } = {}) {
  const recipient = newAccount();
  const checker = newAccount();
  const asked = { zatoshi, recipient: recipient.address, checker: checker.address, wantsGas: true, ...over };
  const signed = await quotes.quote(asked);
  const q = signed.quote;
  current = q.orderId;
  mark('quote signed');
  say(`order ${q.orderId}: ${zatoshi} zat for ${q.payout} base units`);
  const state = await quotes.reserve(q.orderId);
  const { reserveTx, digest } = db.order(q.orderId)!;
  if (state === 'RESERVE_FAILED') throw new Error('the reservation failed on chain');
  const checkerFhe = zamaFhe(checker, config.rpcUrl, env.sim !== null);
  const check = await checkReservation({ chain, server, fhe: checkerFhe }, asked, signed, reserveTx!);
  mark('lock decrypted by the taker');
  const { locked } = await chain.order(q.orderId);
  Object.assign(r.data, {
    quote: { ...quoteToJson(q) }, signature: signed.signature, quoteDigest: digest, reserve: await bscTx(reserveTx!),
    lock: { handle: locked, value: check.locked },
  });
  return { q, asked, signed, recipient, checkerFhe, check };
}

/** E1, and with options E4 (kill) and E5 (short payment first). */
async function order(r: Result, how: { kill?: boolean; short?: boolean; full?: boolean }): Promise<void> {
  const wallet = await payer();
  let w = await startWatcher();
  const pay = new Payer(join(dir, 'payer.db'), wallet, server, {
    log: (event, data) => {
      if (event === 'sent' || event === 'send-outcome-unknown') mark('payment broadcast');
      say(`payer: ${event} ${data.txid ?? data.error ?? ''}`);
    },
  });
  const { q, asked, signed, recipient, checkerFhe, check } = await reserve(r, ZATOSHI);
  const failed = check.ok ? [] : check.failed;
  const terms = failed.filter((f) => f.condition <= 3 || f.condition === 6);
  r.expect('a', !terms.length, terms.map((f) => f.why).join('; ') || 'reservation final, equal to the signed quote and to what was asked for');
  r.expect('b', check.locked === q.payout, `the checker decrypted ${check.locked}, quoted ${q.payout}`);
  if (!check.ok) throw new Error(`the taker refuses to pay: ${check.failed.map((f) => f.why).join('; ')}`);

  if (how.short) {
    const { txid } = await wallet.build(q.payTo, ZATOSHI - 1n, q.memo);
    await wallet.broadcast(txid);
    mark('short payment broadcast');
    const short = await waitFor('the short payment to be classified', 20 * MINUTE, 1000, async () => db.payments().find((p) => p.txid === txid && p.class === 'SHORT' && p.height));
    await sleep(6000);
    const state = db.order(q.orderId)!.state;
    r.expect('e5-short', state === 'RESERVED' && !db.settlement(q.orderId), `one zatoshi short: class SHORT, order still ${state}`);
    r.data.shortPayment = await describeNote(short);
    const again = await checkReservation({ chain, server, fhe: checkerFhe }, asked, signed, db.order(q.orderId)!.reserveTx!);
    if (!again.ok) throw new Error(`no time left to pay in full: ${again.failed.map((f) => f.why).join('; ')}`);
  }

  const old = new Set(db.payments().map((p) => p.txid)); // a new database replays payments of earlier runs
  const paying = pay.pay(check.request, false);
  if (how.kill) {
    // Kill it at the first sight of the payment, while the transaction is still in the mempool (review item R7).
    const seen = await w.until('the payment', 10 * MINUTE, (e) => e.event === 'payment' && !old.has(String(e.txid)));
    await w.kill();
    say(`killed the watcher after it saw the payment as ${seen.status}`);
    r.expect('e4-killed-in-time', !db.settlement(q.orderId), 'no settlement was signed before the kill');
    w = await startWatcher();
    const back = w.events.find((e) => e.event === 'caught-up')!;
    const statusAfterRestart = Number(back.inMempool) > 0 ? 'mempool' : 'confirmed';
    say(`watcher restarted; the payment is now ${statusAfterRestart}`);
    r.data.watcher = { starts: 2, killedAfter: String(seen.status), statusAfterRestart };
    mark('payment first seen by the desk', seen.t);
  }
  const paid = await paying;
  if (paid.kind !== 'paid') throw new Error(`${paid.kind === 'not_paid' ? 'not paid' : 'it is not known whether the payment went through'}: ${'why' in paid ? paid.why : paid.kind}`);
  if (!how.kill) mark('payment first seen by the desk', (await w.until('the payment', 10 * MINUTE, (e) => e.event === 'payment' && e.txid === paid.txid)).t);
  mark('minConf reached', (await w.state(q.orderId, 'CONFIRMED', 30 * MINUTE)).t);
  await w.until('settle finality', 10 * MINUTE, (e) => e.event === 'settle-done' && e.orderId === q.orderId);
  for (const e of w.events) if (e.orderId === q.orderId) timings.markEvent(e.event, e.t);
  const end = await w.until('the end of the order', 10 * MINUTE, (e) => e.event === 'order' && e.orderId === q.orderId && (e.state === 'SETTLED' || e.state === 'UNDERPAID'));
  mark('receipt decrypted by the desk', end.t);

  const s = db.settlement(q.orderId)!;
  const note = db.payment(s.note!)!;
  const payment = await describeNote(note);
  const serverHeight = await server.txHeight(note.txid);
  r.expect('c', note.txid === paid.txid && note.zat >= q.zatoshi && note.memo === q.memo && note.height! <= q.payByHeight && serverHeight === note.height && payment.confirmations >= q.minConf,
    `payment of ${note.zat} zat at height ${note.height} (last allowed ${q.payByHeight}), ${payment.confirmations} confirmations`);

  const opening = Watcher.opening(db, q.orderId)!;
  const receipt = await client.getTransactionReceipt({ hash: s.txHash! });
  const event = receipt.logs.filter((l) => l.address.toLowerCase() === chain.desk.toLowerCase()).map((l) => decodeEventLog({ abi: deskAbi, data: l.data, topics: l.topics })).find((e) => e.eventName === 'Settled');
  const nullifier = nullifierOf(chain.desk, opening);
  const count = await settleCount(q.orderId, BigInt((r.data.reserve as { block: bigint }).block));
  r.expect('d', receipt.status === 'success' && event?.eventName === 'Settled' && event.args.nullifier === nullifier && count === 1,
    `settled ${count} time(s), with the nullifier of this payment`);

  const recipientFhe = zamaFhe(recipient, config.rpcUrl, env.sim !== null);
  const balanceOf = () => client.readContract({ address: TOKEN, abi: tokenAbi, functionName: 'confidentialBalanceOf', args: [recipient.address] });
  const balanceHandle = await balanceOf();
  const balance = await decryptSoon(recipientFhe, balanceHandle, TOKEN);
  mark('balance decrypted by the recipient');
  const { paid: paidHandle } = await chain.order(q.orderId);
  const paidValue = await decryptSoon(checkerFhe, paidHandle, chain.desk);
  r.expect('e', balance === q.payout && paidValue === q.payout, `recipient holds ${balance}, receipt says ${paidValue}, quoted ${q.payout}`);
  const gasBalance = await client.getBalance({ address: recipient.address });
  r.expect('f', gasBalance === q.drip, `recipient holds ${gasBalance} wei for gas, promised ${q.drip}`);
  Object.assign(r.data, {
    payment, paymentAttempts: paid.attempts, opening: { payKey: opening.payKey }, settle: { ...(await bscTx(s.txHash!)), nullifier },
    recipient: { balanceHandle, balance, paidHandle, paid: paidValue, gasBalance },
    watcher: { starts: 1, ...(r.data.watcher as object), settleTransactions: count },
  });

  if (how.full) {
    const sink = newAccount().address;
    const { handle, proof } = await recipientFhe.encrypt(1n, TOKEN);
    const spent = await sendCall(client, config.rpcUrl, recipient, { address: TOKEN, abi: tokenAbi, functionName: 'confidentialTransfer', args: [sink, handle, proof] });
    mark('recipient spent from its own balance');
    const left = await decryptSoon(recipientFhe, await balanceOf(), TOKEN);
    const gasLeft = await client.getBalance({ address: recipient.address });
    r.expect('g', left === q.payout - 1n && gasLeft > 0n, `the new wallet sent 1 base unit with the gas it was given; ${left} left`);
    r.data.spend = { ...(await bscTx(spent.transactionHash)), sink, amount: 1n, gasLeft };
  }
  recipientFhe.close();
  checkerFhe.close();
  pay.close();
  await w.stop();

  if (how.full) {
    const before = { nonce: await chain.minedNonce(roles.settler), rows: db.outbox().length };
    w = await startWatcher();
    await sleep(15_000);
    await w.stop();
    const after = { nonce: await chain.minedNonce(roles.settler), rows: db.outbox().length };
    r.expect('i', after.nonce === before.nonce && after.rows === before.rows, `a second watcher run on the same database sent ${after.nonce - before.nonce} transactions`);
  }
}

const run: Record<Case, (r: Result) => Promise<void>> = {
  e1: (r) => order(r, { full: true }),
  e4: (r) => order(r, { kill: true }),
  e5: (r) => order(r, { short: true }),
  async e2(r) {
    // An amount above the free inventory but not above maxOrder is only possible when less than one full order is free.
    const { maxOrder } = await chain.info();
    const initially = await decryptFree(client, chain.desk, env.ownerFhe);
    try {
      if (initially >= maxOrder) {
        await lowerInventory(env.ownerContext, maxOrder / 2n, env.restoreNote);
        say(`the owner took out inventory: ${initially} -> ${maxOrder / 2n}`);
        started = Date.now();
        timings = new Timings(started);
      }
      const free = await decryptFree(client, chain.desk, env.ownerFhe);
      const { q, check, checkerFhe } = await reserve(r, quotes.zatoshiFor(free + 1n));
      checkerFhe.close();
      r.data.freeBefore = free;
      r.expect('e2-lock-is-zero', q.payout > free && q.payout <= maxOrder && check.locked === 0n, `asked for ${q.payout} of ${free}; the lock decrypts to ${check.locked}`);
      r.expect('e2-refused', !check.ok && check.failed.length === 1 && check.failed[0]!.condition === 5, check.ok ? 'the taker would pay' : check.failed.map((f) => f.why).join('; '));
      const after = await decryptFree(client, chain.desk, env.ownerFhe);
      r.data.freeAfter = after;
      const { status } = await chain.order(q.orderId);
      r.expect('e2-nothing-settled', status === 'Reserved' && after === free && !db.settlement(q.orderId), `order ${status}, free inventory still ${after}`);
    } finally {
      await restoreInventory(env.ownerContext, env.restoreNote);
      const restored = (await decryptFree(client, chain.desk, env.ownerFhe)) === initially;
      r.expect('e2-restored', restored, `free inventory back to ${initially}`);
    }
  },
  async e3(r) {
    const before = await decryptFree(client, chain.desk, env.ownerFhe);
    const w = await startWatcher();
    const { q, checkerFhe } = await reserve(r, ZATOSHI, { payWindowBlocks: 1, lockSeconds: 12 * 60 });
    checkerFhe.close();
    const during = await decryptFree(client, chain.desk, env.ownerFhe);
    r.expect('e3-locked', during === before - q.payout, `free inventory ${before} -> ${during}`);
    if (env.sim) await env.sim.warp(13 * 60);
    else say('waiting for the reservation to expire, about 12 minutes');
    await w.until('expiry', 40 * MINUTE, (e) => e.event === 'expire-done' && e.orderId === q.orderId);
    mark('expired, final');
    const after = await decryptFree(client, chain.desk, env.ownerFhe);
    const { status } = await chain.order(q.orderId);
    r.expect('e3-returned', status === 'Expired' && after === before, `order ${status}, free inventory back to ${after}`);
    Object.assign(r.data, { freeBefore: before, freeAfter: after, expire: await bscTx(db.outbox('settler').find((x) => x.orderId === q.orderId && x.action === 'expire' && x.state === 'done')!.hash) });
    await w.stop();
  },
};

const verify = (file: string) =>
  new Promise<boolean>((resolve) => {
    const args = ['--no-warnings', join(REPO, 'services/src/cli/verify.ts'), file, '--rpc', config.rpcUrl];
    // A bare environment: this process must not need anything from us.
    spawn(process.execPath, args, { stdio: 'inherit', env: { PATH: process.env.PATH } }).once('close', (code) => resolve(code === 0));
  });

async function runCase(name: Case): Promise<boolean> {
  say(`case ${name}`);
  started = Date.now();
  timings = new Timings(started);
  current = null;
  const r = new Result();
  const file = join(REPO, 'evidence', `g1-${stamp}-${name}${env.sim ? '-sim' : ''}.json`);
  const save = () =>
    writeEvidence(file, {
      schema: EVIDENCE_SCHEMAS[1], case: name, simulated: env.sim !== null, simulatedParts: env.sim ? SIMULATED_PARTS.map((part) => ({ part })) : [],
      startedAt: new Date(started).toISOString(), finishedAt: new Date().toISOString(), chainId: CHAIN_ID, desk: chain.desk, deskDeployTx: env.deployTx,
      roles, ...r.data, timings: timings.list(), assertions: r.assertions.map((a) => ({ ...a, detail: a.detail.replace(/(0x)?[0-9a-f]{64}/gi, '(hash)').replace(/[^\w .,:;()'/+=<>&%@-]/g, '').slice(0, 200) })),
    }, env.secrets);
  try {
    await run[name](r);
    const missing = timings.missing(name);
    r.expect('timings', !missing.length, missing.length ? `no time for: ${missing.join('; ')}` : 'every required step has a time');
    save();
    r.expect('h', await verify(file), 'the evidence file verifies without any key');
  } catch (e) {
    r.expect('completed', false, errorText(e));
    await watcher?.stop();
  }
  save();
  const ok = r.assertions.every((a) => a.ok);
  for (const t of timings.list()) say(`  ${(t.ms / 1000).toFixed(1).padStart(7)} s  ${t.step}`);
  say(`case ${name}: ${ok ? 'PASS' : 'FAIL'}  ${file}`);
  return ok;
}

let allOk = checks.every((c) => c.ok);
if (!allOk) say('preflight failed; nothing was sent');
else {
  if (await restoreInventory(env.ownerContext, env.restoreNote)) say('put back the inventory an interrupted run of e2 had taken out');
  // Load Zama's public key before any quote starts its clock.
  await quotes.warmUp();
  await quotes.resume(); // reservations an interrupted run left behind
  for (const c of wanted) allOk = (await runCase(c)) && allOk;
}
await (watcher as WatcherProcess | null)?.stop();
await (payerWallet as Zwallet | null)?.quit();
db.close();
server.close();
env.close();
say(allOk ? 'ALL PASS' : 'FAILED');
process.exit(allOk ? 0 : 1);
