// In the place of the `zwallet` program when Zcash is simulated: the same command line and the same JSON lines
// (zwallet/README.md), over the made-up network of sim/zcash.ts. Its folder holds wallet.json instead of a wallet.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { WalletTx } from '../services/src/zcash/types.ts';

interface Wallet {
  address: string;
  has_spend_key: boolean;
  /** The control address of the stand-in network. */
  network: string;
}
const dir = process.argv[process.argv.indexOf('--dir') + 1]!;
const wallet = JSON.parse(readFileSync(join(dir, 'wallet.json'), 'utf8')) as Wallet;
const say = (ev: string, more: object = {}) => console.log(JSON.stringify({ ev, t: Date.now(), ...more }));
const ask = async (path: string, body?: object): Promise<Record<string, unknown>> => {
  const r = await fetch(`${wallet.network}${path}`, { ...(body && { method: 'POST', body: JSON.stringify(body) }), signal: AbortSignal.timeout(5_000) });
  const answer = (await r.json()) as Record<string, unknown>;
  if (!r.ok) throw new Error(String(answer.error));
  return answer;
};
const look = async () => (await ask(`/wallet?address=${wallet.address}`)) as unknown as { height: number; transactions: WalletTx[]; spendable: number };

say('open', { wallet: { address: wallet.address, birthday: 1, has_spend_key: wallet.has_spend_key } });
const told = new Map<string, string>();
let height = 0;
const pass = async () => {
  const now = await look();
  for (const tx of now.transactions) {
    // Before it is mined its height is only the next one, which is no news.
    const text = JSON.stringify({ ...tx, height: tx.status === 'confirmed' ? tx.height : 0 });
    if (told.get(tx.txid) !== text) say('tx', { tx });
    told.set(tx.txid, text);
  }
  if (now.height !== height) say('height', { height: (height = now.height), complete: true });
};
let failing = false;
const poll = async () => {
  await pass().then(() => (failing = false), (e: Error) => {
    if (!failing) say('sync_error', { error: e.message });
    failing = true;
  });
  setTimeout(() => void poll(), 400);
};
void poll();

type Command = { id: number; cmd: string; to: string; zat: number; memo: string; txid: string; outputs: { to: string; zat: number }[] };
const spend = async (id: number, ev: string, f: () => Promise<unknown>) => {
  if (!wallet.has_spend_key) return say('send_failed', { id, error: 'this wallet can only watch', broadcast: 'never' });
  await f().then((result) => say(ev, { id, result }), (e: Error) => say('send_failed', { id, error: e.message, broadcast: ev === 'sent' ? 'unknown' : 'never' }));
};
createInterface({ input: process.stdin }).on('line', (line) => {
  const c = JSON.parse(line) as Command;
  const { id } = c;
  const failed = (e: Error) => say('error', { id, error: e.message });
  if (c.cmd === 'list') void look().then((w) => say('list', { id, transactions: w.transactions }), failed);
  if (c.cmd === 'balance') void look().then((w) => say('balance', { id, balance: { ironwood: { confirmed: w.spendable } } }), failed);
  if (c.cmd === 'build') void spend(id, 'built', () => ask('/build', { from: wallet.address, outputs: [{ to: c.to, zat: c.zat, memo: c.memo }] }));
  if (c.cmd === 'broadcast') void spend(id, 'sent', () => ask('/broadcast', { txid: c.txid }));
  if (c.cmd === 'send') {
    void spend(id, 'sent', async () => {
      const built = await ask('/build', { from: wallet.address, outputs: c.outputs });
      await ask('/broadcast', { txid: built.txid });
      return built;
    });
  }
  if (c.cmd === 'quit') process.exit(0);
}).on('close', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => {}); // Ctrl-C reaches the whole terminal; the parent ends this one when it is done
