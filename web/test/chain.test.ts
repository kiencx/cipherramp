// The browser's readers when the public servers of BNB Chain disagree or are down. The servers are played by `fetch`.
import { type Hex, toEventSelector } from 'viem';
import { afterEach, expect, it, vi } from 'vitest';
import { deskReader, holderChain } from '../lib/chain';
import { TOKEN } from '../lib/config';
import { RPC_URLS } from '../lib/endpoints';
import { answering } from '../lib/fhe';

afterEach(() => vi.unstubAllGlobals());
const tx = `0x${'ab'.repeat(32)}` as Hex;
const zero = `0x${'0'.repeat(64)}`;
const receipt = {
  transactionHash: tx, blockNumber: '0x64', blockHash: zero, status: '0x1', logs: [], transactionIndex: '0x0', from: `0x${'1'.repeat(40)}`, to: null, contractAddress: null,
  cumulativeGasUsed: '0x1', gasUsed: '0x1', effectiveGasPrice: '0x1', logsBloom: `0x${'0'.repeat(512)}`, type: '0x0',
};
const block = { number: '0x64', timestamp: '0x1', transactions: [tx], hash: zero, gasLimit: '0x1', gasUsed: '0x1', size: '0x1', difficulty: '0x0', totalDifficulty: '0x0', nonce: '0x0000000000000000' };
type Says = 'has it' | 'has not' | 'down';
/** What each of the three servers says about the receipt and the block. */
function servers(says: Says[]) {
  const asked: string[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = (input instanceof Request ? input.url : String(input)).replace(/\/$/, '');
    const i = RPC_URLS.findIndex((u) => u === url);
    const { id, method, params } = JSON.parse(input instanceof Request ? await input.text() : String(init!.body));
    asked.push(`${i} ${method}`);
    if (says[i] === 'down') throw new TypeError('fetch failed');
    const mine = method === 'eth_getTransactionReceipt' ? receipt : method === 'eth_getBlockByNumber' ? block : null;
    const result = method === 'eth_chainId' ? '0x61' : method === 'eth_blockNumber' ? '0x100' : params?.[0] === 'finalized' ? block : says[i] === 'has it' ? mine : null;
    return Response.json({ jsonrpc: '2.0', id, result });
  });
  return asked;
}

it('there are three servers to ask', () => expect(RPC_URLS.length).toBe(3));
it.each<[Says[], string]>([
  [['has not', 'has it', 'down'], 'found'], [['has not', 'has not', 'has it'], 'found'], [['down', 'has not', 'has it'], 'found'],
  [['has not', 'has not', 'has not'], 'null'], [['has not', 'down', 'has not'], 'throws'],
])('a receipt when the servers say %j: %s', async (says, what) => {
  servers(says);
  const got = await deskReader().receipt(tx).then((r) => (r ? 'found' : 'null'), () => 'throws');
  expect(got).toBe(what);
});
it('a receipt says what the transaction cost, and names the transfers of the token only', async () => {
  const word = (a: string) => `0x${a.slice(2).toLowerCase().padStart(64, '0')}`;
  const [from, to, amount] = [`0x${'1'.repeat(40)}`, `0x${'2'.repeat(40)}`, `0x${'3'.repeat(64)}`];
  const topics = [toEventSelector('ConfidentialTransfer(address,address,bytes32)'), word(from!), word(to!), amount];
  const log = (address: string, t = topics) => ({ address, topics: t, data: '0x', blockNumber: '0x64', blockHash: zero, transactionHash: tx, transactionIndex: '0x0', logIndex: '0x0', removed: false });
  servers(['has it', 'has it', 'has it']);
  const kept = { ...receipt };
  Object.assign(receipt, { logs: [log(`0x${'9'.repeat(40)}`), log(TOKEN), log(TOKEN, [zero])], gasUsed: '0x8e11a', effectiveGasPrice: '0x5f5e100' });
  const r = await deskReader().receipt(tx).finally(() => Object.assign(receipt, kept));
  expect(r!.cost).toBe(581_914n * 100_000_000n);
  expect(r!.transfers).toEqual([{ from, to, amount }]);
});
it('a block names its transactions; without the block nothing is said', async () => {
  servers(['has not', 'has it', 'has it']);
  expect(await deskReader().includes(100n, tx)).toBe(true);
  expect(await deskReader().includes(100n, zero as Hex)).toBe(false);
  servers(['has not', 'has not', 'has not']);
  await expect(deskReader().includes(100n, tx)).rejects.toThrow('no public server');
});
it('a final block has 20 blocks on top, also when a server calls the newest one final', async () => {
  servers(['has it', 'has it', 'has it']);
  const real = { ...block };
  const at = async (finalized: number) => {
    Object.assign(block, { number: `0x${finalized.toString(16)}` });
    return (await deskReader().receipt(tx).finally(() => Object.assign(block, real)))!.final;
  };
  // The newest block is 0x100.
  Object.assign(receipt, { blockNumber: '0xed' });
  const [shallow, named] = [await at(0x100), await at(0xec)];
  Object.assign(receipt, { blockNumber: '0xec' });
  const deep = await at(0x100);
  Object.assign(receipt, { blockNumber: '0x64' });
  expect([shallow, named, deep]).toEqual([false, false, true]);
});
it('Zama’s SDK gets the first server that answers', async () => {
  for (const [says, i] of [[['has it', 'has it', 'has it'], 0], [['down', 'has it', 'has it'], 1], [['down', 'down', 'has it'], 2], [['down', 'down', 'down'], 0]] as [Says[], number][]) {
    servers(says);
    expect(await answering(RPC_URLS)).toBe(RPC_URLS[i]);
  }
  const asked = servers(['down']);
  expect(await answering(['http://127.0.0.1:1'])).toBe('http://127.0.0.1:1');
  expect(asked).toEqual([]);
});

// What /balance reads.
const handle = `0x${'cd'.repeat(32)}`;
/** Every server says the same; `estimate`: its answer to eth_estimateGas. */
function one(estimate: object = { result: '0x8e170' }, more: Record<string, object> = {}) {
  const asked: { method: string; params: unknown[] }[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const { id, method, params } = JSON.parse(input instanceof Request ? await input.text() : String(init!.body));
    asked.push({ method, params });
    const says: Record<string, object> = {
      eth_chainId: { result: '0x61' }, eth_blockNumber: { result: '0x100' }, eth_call: { result: handle }, eth_getBalance: { result: '0x7' }, eth_gasPrice: { result: '0x5f5e100' }, eth_estimateGas: estimate, ...more,
    };
    return Response.json({ jsonrpc: '2.0', id, ...says[method] });
  });
  return asked;
}
const someone = `0x${'1'.repeat(40)}` as Hex;
it('the balance after a transfer is read five blocks below the newest, and never from a server that is behind the transfer', async () => {
  const asked = one();
  expect(await holderChain().holding(someone, 251n)).toEqual({ handle, wei: 7n });
  expect(asked.filter((a) => a.method !== 'eth_blockNumber' && a.method !== 'eth_chainId').map((a) => [a.method, a.params.at(-1)])).toEqual(expect.arrayContaining([['eth_call', '0xfb'], ['eth_getBalance', '0xfb']]));
  await expect(holderChain().holding(someone, 252n)).rejects.toThrow('behind');
});
it('a server that fails is no balance of zero', async () => {
  one(undefined, { eth_call: { error: { code: -32000, message: 'header not found' } } });
  await expect(holderChain().holding(someone)).rejects.toThrow();
});
it('the cost of a transfer; a revert is a refusal of the token, any other error is not', async () => {
  one();
  expect(await holderChain().cost(someone, '0x12')).toEqual({ gas: 582_000n, price: 100_000_000n, wei: 7n });
  one({ error: { code: 3, message: 'execution reverted' } });
  expect(await holderChain().cost(someone, '0x12')).toBe('refused');
  one({ error: { code: -32005, message: 'limit exceeded' } });
  await expect(holderChain().cost(someone, '0x12')).rejects.toThrow();
}, 20_000);
