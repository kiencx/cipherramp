// Replays what the real zwallet printed in milestone G0, line by line, through the watcher (DESIGN 11.2).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { WalletTx } from '../../src/zcash/types.ts';
import { bench } from '../support/bench.ts';

type Line = { ev: string; tx?: WalletTx; height?: number; complete?: boolean };
const read = (name: string): Line[] =>
  readFileSync(join(import.meta.dirname, '../../../spike/g0/results', `${name}.jsonl`), 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as Line)
    // Run A was recorded before zwallet printed `block_hash`. Today's binary always prints it, null when unknown.
    .map((l) => (l.tx ? { ...l, tx: { ...l.tx, block_hash: l.tx.block_hash ?? null } } : l));

/** Runs the recorded processes one after another, each with a new watcher on the same database. */
async function replay(files: string[]) {
  const runs = files.map(read);
  const all = runs.flat().filter((l) => l.tx).map((l) => l.tx!);
  const target = all.at(-1)!; // the payment that is made to pay our order
  const b = await bench();
  b.zcash.tip = Math.min(...runs.flat().filter((l) => l.height).map((l) => l.height!));
  b.zcash.complete = false;
  const q = await b.reserved({ zatoshi: BigInt(target.received[0]!.zat), payWindowBlocks: 1000 });
  let settledAt: number | null = null;
  const minedAt = all.filter((t) => t.txid === target.txid && t.status === 'confirmed').at(-1)!.height;
  for (const run of runs) {
    await b.restart();
    b.zcash.complete = false;
    for (const l of run) {
      if (l.tx) {
        const tx = l.tx.txid === target.txid ? { ...l.tx, received: l.tx.received.map((n) => ({ ...n, memo: q.memo })) } : l.tx;
        b.zcash.txs.set(tx.txid, tx);
        if (tx.block_hash) b.zcash.setBlock(tx.height, tx.block_hash);
        b.watcher.onTx(tx);
      }
      if (l.ev === 'height') {
        b.zcash.tip = l.height!;
        b.zcash.complete = l.complete!;
      }
      await b.watcher.tick();
      if (settledAt === null && b.chain.settles().length) settledAt = b.zcash.tip;
    }
  }
  return { b, q, all, settledAt, minedAt };
}

describe('recorded zwallet output', () => {
  it.each([
    ['ten payments in a row', ['runA-watch-raw'], 10],
    ['watcher killed in the mempool phase and again at the first mined report', ['runB-watch-raw-1', 'runB-watch-raw-2', 'runB-watch-raw-3'], 15],
  ])('%s', async (_, files, count) => {
    const { b, q, all, settledAt, minedAt } = await replay(files);
    expect(new Set(all.map((t) => t.txid)).size).toBe(count);
    expect(b.db.payments()).toHaveLength(count);
    expect(b.db.payments().every((p) => p.status === 'confirmed' && p.zat >= 20_000n)).toBe(true);
    // The recording may stop before the third confirmation; the chain goes on.
    b.zcash.complete = true;
    if (b.zcash.tip < minedAt + 2) expect(settledAt).toBeNull();
    await b.blocks(3);
    await b.ticks();
    expect(b.state(q)).toBe('SETTLED');
    expect(b.chain.settles()).toHaveLength(1);
    if (settledAt !== null) expect(settledAt).toBeGreaterThanOrEqual(minedAt + 2);
    expect(b.classes().sort()).toEqual(['EXACT', ...Array(count - 1).fill('UNMATCHED')]);
  });
});
