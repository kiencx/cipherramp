// Moves test ZEC between the operator's own wallets: laptop -> machine (fund-payer.ts), and the desk's takings back to
// the payer (`pnpm desk:owner --action sweep`). Never twice by accident: before it sends, it looks for an earlier one.
import { errorText, sleep, waitFor } from '../../services/src/core/util.ts';
import { Lightwalletd } from '../../services/src/zcash/lightwalletd.ts';
import type { WalletTx, ZcashServer } from '../../services/src/zcash/types.ts';
import { freeNotes, SendError, Zwallet } from '../../services/src/zcash/zwallet.ts';

/**
 * What is set aside for the fee: for each note that is spent or made, but at least two (ZIP 317). NOT the fee itself.
 * On testnet it is 1,000 today, but the wallet pays what its server reports as standard, and that may change. With too
 * little set aside a payment of everything fails; with too much the rest comes back as change and stays in this wallet.
 * The price before the reduction (ZIP 2009) is a bound that costs nothing.
 */
const MOST_PER_ACTION = 5_000;
/** The longest life the wallet gives a transaction, for one whose last block is not known. As in services/src/zcash/payer.ts. */
const MAX_EXPIRY_DELTA = 120;
/** One transaction signs that many notes in about a minute. The rest is for a second call. */
const MOST_NOTES = 40;
/** An earlier payment to the same address counts as "just now" for about two hours. */
const RECENT_BLOCKS = 100;

export interface Move {
  bin: string;
  dir: string;
  server: string;
  to: string;
  /** `all`: whatever is there, less what is set aside for the fee. */
  zat: number | 'all';
  parts: number;
  /** Each note that arrives has to be worth at least this. */
  least: number;
  yes: boolean;
  /** The option that says it. */
  yesOption: string;
  /** Sends although one went to this address just now. */
  again: boolean;
}
export const isAddress = (to: string) => /^utest1[0-9a-z]{8,}$/.test(to);
type Earlier = { txid: string; is: 'mined' | 'on its way' | 'unclear'; until: number; /** The wallet names neither its height nor its last block, so `until` moves on with the chain. */ undated?: boolean };
/** The last block it can be mined in. 0 is one that never expires. When the wallet names no height at all, it may be a minute old. */
const lastBlock = (t: WalletTx, height: number): number => (t.expiry_height === 0 ? Infinity : t.expiry_height ?? (t.height || height) + MAX_EXPIRY_DELTA);
const undated = (t: WalletTx): boolean => t.expiry_height == null && !t.height;
/**
 * A payment of this wallet to `to` that was mined just now, or that can still be mined. What the wallet calls
 * `calculated` or `failed` may have reached the network all the same (zwallet/README.md: a kill right after sending, a
 * lost answer), and lives until its last block. So it is not waited for, as nothing may ever come, but it is not
 * forgotten either: only when every block it could be in has been read, and the server does not know it.
 */
export async function earlier(list: readonly WalletTx[], to: string, height: number, server: Pick<ZcashServer, 'txHeight'>): Promise<Earlier | null> {
  const found: Earlier[] = [];
  for (const t of list) {
    if (!t.sent?.some((n) => n.to === to)) continue;
    const until = lastBlock(t, height);
    if (t.status === 'confirmed') {
      if (height - t.height < RECENT_BLOCKS) found.push({ txid: t.txid, is: 'mined', until });
    } else if (until + 3 > height) found.push({ txid: t.txid, is: t.status === 'mempool' || t.status === 'transmitted' ? 'on its way' : 'unclear', until, undated: undated(t) });
    else if (until + RECENT_BLOCKS > height && (await server.txHeight(t.txid)) !== null) found.push({ txid: t.txid, is: 'mined', until });
  }
  const rank = { 'on its way': 0, unclear: 1, mined: 2 };
  return found.sort((a, b) => rank[a.is] - rank[b.is])[0] ?? null;
}
export const unclear = (e: Earlier, height: number): string => e.undated
  ? `${e.txid} to that address was signed, and it is not clear whether it was sent. The wallet does not say when, so waiting and calling this again tells nothing new. Look the id up at testnet.zecblock.com. Two and a half hours after it was made it can no longer be mined: if it is not there then, --again 1 sends`
  :   `${e.txid} to that address was signed, and it is not clear whether it was sent. ${e.until === Infinity ? 'It never expires' : `It can be mined until block ${e.until}, about ${Math.max(1, Math.round((e.until + 3 - height) * 1.25))} minutes from now`}. Nothing new was sent: call this again after that, it looks first. (--again 1 sends now, and then BOTH may arrive)`;

export async function moveZec(m: Move): Promise<void> {
  const wallet = await Zwallet.open({ bin: m.bin, dir: m.dir, server: m.server });
  const server = new Lightwalletd(m.server);
  const mined = async (txid: string) => {
    await waitFor('the payment to be mined. It may still be: call this again, it looks first', 20 * 60_000, 5000, async () => {
      const t = (await wallet.list()).find((x) => x.txid === txid);
      if (t?.status === 'failed' || t?.status === 'calculated') throw new Error(unclear({ txid, is: 'unclear', until: lastBlock(t, wallet.scan.height), undated: undated(t) }, wallet.scan.height));
      return t?.status === 'confirmed';
    });
    console.log('mined');
  };
  try {
    console.log(`from ${wallet.info.address}`);
    if (wallet.info.address === m.to) throw new Error('that is the address of this wallet itself');
    if (!wallet.info.has_spend_key) throw new Error('this wallet can only watch');
    await waitFor('the wallet to read the chain', 20 * 60_000, 1000, async () => wallet.scan.complete);
    const list = await wallet.list();
    const before = m.again ? null : await earlier(list, m.to, wallet.scan.height, server);
    if (before?.is === 'unclear') throw new Error(unclear(before, wallet.scan.height));
    if (before) {
      console.log(`this wallet has sent to that address just now: ${before.txid}, ${before.is}`);
      if (before.is === 'mined') throw new Error('nothing was sent. If another one is wanted: --again 1');
      console.log('waiting for that one; nothing new is sent');
      return await mined(before.txid);
    }
    const has = await wallet.spendable();
    const notes = freeNotes(list).map((n) => n.zat).sort((a, b) => b - a);
    const reserve = (used: number) => MOST_PER_ACTION * Math.max(2, used, m.parts + 1);
    let zat: number;
    if (m.zat === 'all') {
      const used = notes.slice(0, MOST_NOTES);
      zat = used.reduce((n, x) => n + x, 0) - reserve(used.length);
      if (notes.length > used.length) console.log(`${notes.length} notes are there; one transaction takes about ${MOST_NOTES}, so call this again later for the rest`);
    } else zat = m.zat;
    const each = Math.floor(zat / m.parts);
    console.log(`this wallet can spend ${has} zat in ${notes.length} notes`);
    if (each < m.least) throw new Error(`each of the ${m.parts} notes would hold ${each} zat; it has to be ${m.least} at least`);
    if (has < zat + reserve(1)) throw new Error('that is not enough, with the fee');
    console.log(`${m.parts} note(s) of ${each} zat, ${each * m.parts} in all, to ${m.to}${m.zat === 'all' ? `. For the fee ${notes.slice(0, MOST_NOTES).reduce((n, x) => n + x, 0) - each * m.parts} are set aside; what it does not take stays here` : ''}`);
    if (!m.yes) return console.log(`nothing was sent. It needs the owner's yes, and then the option ${m.yesOption}`);
    let txid: string;
    try {
      txid = await wallet.split(m.to, BigInt(each), m.parts);
    } catch (e) {
      if (e instanceof SendError && e.broadcast === 'never') throw e;
      // It may have left. What the wallet knows decides, not a second try.
      await sleep(5000);
      const old = new Set(list.map((t) => t.txid));
      const sent = (await wallet.list().catch(() => [])).find((t) => !old.has(t.txid) && t.sent?.some((n) => n.to === m.to));
      if (!sent) throw new Error(`no answer (${errorText(e)}). It may have been sent all the same: call this again, it looks first`);
      txid = sent.txid;
    }
    console.log(`sent: ${txid}`);
    await mined(txid);
  } finally {
    server.close();
    await wallet.quit();
  }
}
/** One line for a person, not a stack. */
export function plainErrors(): void {
  process.on('uncaughtException', (e) => {
    console.error(errorText(e));
    process.exit(1);
  });
}
