// The services against the real ConfidentialDesk and the real cUSDCMock bytecode on a local fork of chain 97, with
// Zama's host contracts replaced by cleartext ones. Zcash is a fake here; scripts/g1.ts runs the same with real payments.
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts';
import { tokenAbi } from '../../src/bsc/abi.ts';
import { deskChain } from '../../src/bsc/chain.ts';
import { decryptSoon, zamaFhe } from '../../src/bsc/fhe.ts';
import { TOKEN } from '../../src/core/constants.ts';
import { loadDeskKey } from '../../src/core/config.ts';
import { DeskDb } from '../../src/desk/db.ts';
import { decryptFree, lowerInventory, ownerBalance, restoreInventory } from '../../src/desk/owner.ts';
import { QuoteService } from '../../src/desk/quoteService.ts';
import { checkReservation } from '../../src/desk/taker.ts';
import { waitFor } from '../../src/core/util.ts';
import { Watcher } from '../../src/desk/watcher.ts';
import { type Env, simulatedEnvironment } from '../../../scripts/environment.ts';
import { FakeZcash } from '../support/fakes.ts';

let env: Env;
let quotes: QuoteService;
const zcash = new FakeZcash();
const db = new DeskDb(':memory:');
const recipient = privateKeyToAccount(generatePrivateKey());
const checker = privateKeyToAccount(generatePrivateKey());

beforeAll(async () => {
  env = await simulatedEnvironment(`test-${Date.now()}`);
  const fhe = zamaFhe(env.accounts.reserver, env.config.rpcUrl, true);
  quotes = await QuoteService.start({ db, chain: env.chain, server: zcash, fhe, reserver: env.accounts.reserver, quoteSigner: env.accounts.quoteSigner, payTo: 'utest1fake' });
}, 180_000);
afterAll(() => {
  env?.close();
  if (env) rmSync(dirname(env.configPath), { recursive: true, force: true }); // throwaway keys
});

const newWatcher = () =>
  Watcher.start({ db, wallet: zcash, server: zcash, chain: env.chain, settler: env.accounts.settler, fhe: zamaFhe(env.accounts.settler, env.config.rpcUrl, true), deskKey: loadDeskKey(env.config.keys) });
async function until(w: Watcher, id: `0x${string}`, state: string) {
  for (let i = 0; i < 120 && db.order(id)!.state !== state; i++) {
    await w.tick();
    await new Promise((r) => setTimeout(r, 500));
  }
  expect(db.order(id)!.state).toBe(state);
}

describe('services against the real contracts on a fork', () => {
  it('quote, reserve, check, settle; only the right accounts can decrypt', async () => {
    const asked = { zatoshi: 20_000n, recipient: recipient.address, checker: checker.address, wantsGas: true };
    const { quote: q } = await quotes.quote(asked);
    expect(await quotes.reserve(q.orderId)).toBe('RESERVED');
    const { signed, reserveTx } = db.order(q.orderId)!;
    const rpc = env.config.rpcUrl;
    const check = await checkReservation({ chain: env.chain, server: zcash, fhe: zamaFhe(checker, rpc, true) }, asked, signed, reserveTx!);
    expect(check).toMatchObject({ ok: true, locked: q.payout });
    const outsider = privateKeyToAccount(generatePrivateKey());
    const spy = await checkReservation({ chain: env.chain, server: zcash, fhe: zamaFhe(outsider, rpc, true), decryptTimeoutMs: 0 }, asked, signed, reserveTx!);
    expect(spy).toMatchObject({ ok: false, locked: null, failed: [{ condition: 5 }] });

    zcash.add([{ memo: q.memo }], zcash.tip + 1);
    zcash.tip += 2;
    const w = await newWatcher();
    await until(w, q.orderId, 'SETTLED');
    const handle = await env.client.readContract({ address: TOKEN, abi: tokenAbi, functionName: 'confidentialBalanceOf', args: [recipient.address] });
    expect(await decryptSoon(zamaFhe(recipient, rpc, true), handle, TOKEN)).toBe(q.payout);
    expect(await env.client.getBalance({ address: recipient.address })).toBe(q.drip);
    // The contract refuses what the watcher would never send.
    expect(await env.chain.dryRun(env.accounts.settler.address, { fn: 'settle', args: [q.orderId, `0x${'01'.repeat(32)}`] })).toBe('BadStatus');
    expect(await env.chain.paymentUsed(db.settlement(q.orderId)!.nullifier!)).toBe(true);
  }, 180_000);

  it('expires an unpaid order and gets the inventory back', async () => {
    const before = await decryptFree(env.client, env.chain.desk, env.ownerFhe);
    const { quote: q } = await quotes.quote({ zatoshi: 20_000n, recipient: recipient.address, checker: checker.address, wantsGas: false, lockSeconds: 12 * 60 });
    expect(await quotes.reserve(q.orderId)).toBe('RESERVED');
    zcash.tip = q.payByHeight + 3;
    const w = await newWatcher();
    await w.tick();
    expect(db.order(q.orderId)!.state).toBe('RESERVED');
    await env.sim!.warp(13 * 60);
    await until(w, q.orderId, 'EXPIRED');
    expect(await decryptFree(env.client, env.chain.desk, env.ownerFhe)).toBe(before);
  }, 180_000);

  it('replaces a reservation that is not mined, and several at once each arrive once', async () => {
    const own = new DeskDb(':memory:');
    const lines: string[] = [];
    const q = await QuoteService.start({
      db: own, chain: env.chain, server: zcash, fhe: zamaFhe(env.accounts.reserver, env.config.rpcUrl, true), reserver: env.accounts.reserver,
      quoteSigner: env.accounts.quoteSigner, payTo: 'utest1fake', replaceAfterMs: 1500, rebroadcastMs: 500, log: (event) => lines.push(event),
    });
    const ask = { zatoshi: 20_000n, recipient: recipient.address, checker: checker.address, wantsGas: false };
    const ids: `0x${string}`[] = [];
    for (let i = 0; i < 3; i++) ids.push((await q.quote(ask)).quote.orderId);
    const nonce = await env.chain.minedNonce(env.accounts.reserver.address);
    await env.sim!.rpc('evm_setAutomine', [false]);
    await env.sim!.rpc('evm_setIntervalMining', [0]);
    const all = Promise.all(ids.map((id) => q.reserve(id)));
    try {
      await waitFor('two replacements', 60_000, 100, async () => own.outbox().length === 1 && own.replaced(own.outbox()[0]!.id).length === 2);
    } finally {
      await env.sim!.rpc('evm_setIntervalMining', [1]);
    }
    expect(await all).toEqual(['RESERVED', 'RESERVED', 'RESERVED']);
    expect(await env.chain.minedNonce(env.accounts.reserver.address)).toBe(nonce + 3);
    const first = own.outbox()[0]!;
    const tx = await env.client.getTransaction({ hash: first.hash });
    expect([tx.nonce, tx.gasPrice]).toEqual([nonce, expect.any(BigInt)]);
    expect(tx.gasPrice! > 100_000_000n && tx.gasPrice! <= 1_000_000_000n).toBe(true);
    expect(own.order(first.orderId)!.reserveTx).toBe(first.hash);
    expect(lines.filter((l) => l === 'reserve-mined')).toHaveLength(3);
    own.close();
  }, 180_000);

  it('H1: ten reservations asked for at once all arrive, one transaction each, one nonce after the other', async () => {
    const own = new DeskDb(':memory:');
    const q = await QuoteService.start({
      db: own, chain: env.chain, server: zcash, fhe: zamaFhe(env.accounts.reserver, env.config.rpcUrl, true), reserver: env.accounts.reserver,
      quoteSigner: env.accounts.quoteSigner, payTo: 'utest1fake', reserveTimeoutMs: 10 * 60_000,
    });
    const ids: `0x${string}`[] = [];
    for (let i = 0; i < 10; i++) ids.push((await q.quote({ zatoshi: 20_000n + BigInt(i), recipient: recipient.address, checker: checker.address, wantsGas: false })).quote.orderId);
    const nonce = await env.chain.minedNonce(env.accounts.reserver.address);
    expect(await Promise.all(ids.map((id) => q.reserve(id)))).toEqual(Array(10).fill('RESERVED'));
    expect(own.outbox('reserver').map((r) => [r.nonce, r.state])).toEqual(ids.map((_, i) => [nonce + i, 'done']));
    expect(new Set(own.orders().map((o) => o.reserveTx)).size).toBe(10);
    expect(own.orders().map((o) => o.lockedValue)).toEqual(own.orders().map((o) => o.quote.payout));
    own.close();
  }, 600_000);

  it('reads the real deny list; the contract refuses the token as recipient or checker', async () => {
    expect(await env.chain.isBlocked(recipient.address)).toBe(false);
    expect(await env.chain.isBlocked(env.chain.desk)).toBe(false);
    const broken = { ...env.chain, ...deskChain(env.client, recipient.address) }; // no desk there: nothing can be read
    expect(await broken.isBlocked(recipient.address)).toBe(true);
    const { handle, proof } = await zamaFhe(env.accounts.reserver, env.config.rpcUrl, true).encrypt(1n, env.chain.desk);
    const expiry = (await env.chain.latestTimestamp()) + 1800;
    const id = `0x${'05'.repeat(32)}` as const;
    for (const [to, by] of [[TOKEN, checker.address], [env.chain.desk, checker.address], [recipient.address, TOKEN]] as const) {
      expect(await env.chain.dryRun(env.accounts.reserver.address, { fn: 'reserve', args: [id, to, by, expiry, 0n, id, handle, proof] })).toBe('BadParams');
    }
  }, 120_000);

  it('takes inventory out and puts it back, also when interrupted before or after either transaction', async () => {
    const c = env.ownerContext;
    const [free, held] = [await decryptFree(c.client, c.desk, c.fhe), await ownerBalance(c.client, c.owner.address, c.fhe)];
    const now = async () => [await decryptFree(c.client, c.desk, c.fhe), await ownerBalance(c.client, c.owner.address, c.fhe)];
    expect(await restoreInventory(c, env.restoreNote)).toBeNull();
    await lowerInventory(c, 5_000_000n, env.restoreNote);
    expect(await now()).toEqual([5_000_000n, held + free - 5_000_000n]);
    await expect(lowerInventory(c, 1n, env.restoreNote)).rejects.toThrow('not undone yet');
    const note = readFileSync(env.restoreNote, 'utf8');
    expect(await restoreInventory(c, env.restoreNote)).toBe(free - 5_000_000n);
    expect(await now()).toEqual([free, held]);
    // Stopped after the deposit but before the note was removed, or before the withdrawal was sent: nothing is moved.
    writeFileSync(env.restoreNote, note);
    expect(await restoreInventory(c, env.restoreNote)).toBe(0n);
    expect(await now()).toEqual([free, held]);
  }, 180_000);
});
