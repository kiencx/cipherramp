import type { PublicClient } from 'viem';
import { describe, expect, it } from 'vitest';
import { deskChain } from '../../src/bsc/chain.ts';

describe('the block an order is read from', () => {
  const read = async (at?: boolean | bigint) => {
    const asked: (bigint | undefined)[] = [];
    const client = {
      getBlock: async () => ({ number: 900n }), getBlockNumber: async () => 1000n,
      readContract: async (q: { blockNumber?: bigint }) => (asked.push(q.blockNumber), { status: 1 }),
    } as unknown as PublicClient;
    await deskChain(client, `0x${'11'.repeat(20)}`).order(`0x${'22'.repeat(32)}`, at);
    return asked;
  };
  it('is the newest, the final one, or the one named', async () => {
    expect(await read()).toEqual([undefined]);
    expect(await read(false)).toEqual([undefined]);
    expect(await read(true)).toEqual([900n]);
    expect(await read(5n)).toEqual([5n]);
    expect(await read(0n)).toEqual([0n]); // before the contract: an error of the chain, never the newest block
  });
});
