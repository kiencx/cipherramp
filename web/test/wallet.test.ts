// lib/wallet.ts: how a browser wallet is found, and what may be asked of it. The wallets are stand-ins (test/support/wallet.ts).
import { encodeFunctionData } from 'viem';
import { describe, expect, it } from 'vitest';
import { tokenAbi } from '@cipherramp/protocol/abi';
import { TOKEN } from '../lib/config';
import { accountOf, addChain, ask, chainOf, findWallets, type FoundWallet, isBeforeSending, isDeclined, isUnknownChain, METHODS, sendTransfer } from '../lib/wallet';
import { coded, newHash, otherAbi, permitFor, someone, StandIn } from './support/wallet';

const later = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** A window with wallets in it. */
function windowWith(wallets: { name: unknown; uuid: unknown; provider: unknown }[], ethereum?: unknown): Window {
  const w = new EventTarget();
  w.addEventListener('eip6963:requestProvider', () => {
    for (const { provider, ...info } of wallets) w.dispatchEvent(Object.assign(new Event('eip6963:announceProvider'), { detail: { info, provider } }));
  });
  return Object.assign(w, { ethereum }) as unknown as Window;
}
async function look(win: Window): Promise<{ last: readonly FoundWallet[] | undefined; times: number }> {
  let last: readonly FoundWallet[] | undefined;
  let times = 0;
  const stop = findWallets((f) => ((last = f), times++), win, 5);
  await later(20);
  stop();
  return { last, times };
}

describe('finding a wallet', () => {
  it('asks no wallet anything', async () => {
    const [a, b] = [new StandIn([someone()]), new StandIn([someone()])];
    await look(windowWith([{ name: 'A', uuid: '1', provider: a }], b));
    expect([...a.calls, ...b.calls]).toEqual([]);
  });
  it('none: says so once it has looked', async () => expect(await look(windowWith([]))).toEqual({ last: [], times: 1 }));
  it('two that announce themselves: both, once each, and not window.ethereum beside them', async () => {
    const [a, b] = [new StandIn([]), new StandIn([])];
    const { last } = await look(windowWith([{ name: 'A', uuid: '1', provider: a }, { name: 'B', uuid: '2', provider: b }, { name: 'A', uuid: '1', provider: a }], a));
    expect(last!.map((w) => [w.name, w.provider])).toEqual([['A', a], ['B', b]]);
  });
  it('window.ethereum when none announces itself, also when it comes late', async () => {
    const a = new StandIn([]);
    expect((await look(windowWith([], a))).last).toEqual([{ id: 'window.ethereum', name: 'Browser wallet', provider: a }]);
    const w = windowWith([]);
    const seen: number[] = [];
    const stop = findWallets((f) => seen.push(f.length), w, 5);
    await later(15);
    Object.assign(w, { ethereum: a });
    w.dispatchEvent(new Event('ethereum#initialized'));
    stop();
    w.dispatchEvent(new Event('ethereum#initialized'));
    expect(seen).toEqual([0, 1]);
  });
  it('what is no provider is left out, and a name is only a short name', async () => {
    const a = new StandIn([]);
    const { last } = await look(windowWith([{ name: 'X', uuid: '1', provider: {} }, { name: 'Y', uuid: 7, provider: a }, { name: `<b>${'n'.repeat(99)}`, uuid: '3', provider: a }, { name: null, uuid: '4', provider: a }]));
    expect(last!.map((w) => w.name)).toEqual([`b${'n'.repeat(31)}`, 'Browser wallet']);
  });
});

describe('what may be asked of a wallet', () => {
  const me = someone();
  const data = encodeFunctionData({ abi: tokenAbi, functionName: 'confidentialTransfer', args: [someone(), newHash(), '0x01'] });
  const good = { from: me, to: TOKEN, data, value: '0x0', gas: '0x1', gasPrice: '0x1', chainId: '0x61' };
  const refused = async (method: string, params: unknown[], account = me) => {
    const w = new StandIn([me]);
    await expect(ask(w, method as never, params, account), JSON.stringify(params)).rejects.toMatchObject({ name: 'NotAllowedError' });
    expect(w.calls).toEqual([]);
  };
  it('only the methods on the list, and none of them gives a right to spend', async () => {
    expect([...METHODS].sort()).toEqual(['eth_accounts', 'eth_chainId', 'eth_requestAccounts', 'eth_sendTransaction', 'eth_signTypedData_v4', 'wallet_addEthereumChain', 'wallet_switchEthereumChain']);
    for (const m of ['personal_sign', 'eth_sign', 'eth_signTypedData', 'eth_signTypedData_v3', 'eth_signTransaction', 'wallet_sendCalls', 'wallet_requestPermissions', 'eth_getEncryptionPublicKey']) await refused(m, []);
  });
  it('the signature: only the right to read this token, on chain 97, for one day, by this account', async () => {
    const w = new StandIn([me]);
    await expect(ask(w, 'eth_signTypedData_v4', permitFor(me), me)).resolves.toBe('0xsigned');
    for (const bad of [
      permitFor(someone()), permitFor(me, { contractAddresses: [someone()] }), permitFor(me, { contractAddresses: [TOKEN, someone()] }), permitFor(me, { contractAddresses: [] }), permitFor(me, { durationDays: '30' }),
      permitFor(me, { durationDays: '2' }), permitFor(me, {}, { primaryType: 'DelegatedUserDecryptRequestVerification' }), permitFor(me, {}, { primaryType: 'Permit' }),
      permitFor(me, {}, { domain: { name: 'Decryption', chainId: 1 } }), permitFor(me, {}, { domain: { name: 'USD Coin', chainId: 97 } }), [me],
    ]) await refused('eth_signTypedData_v4', bad);
    await expect(ask(w, 'eth_signTypedData_v4', permitFor(me))).rejects.toMatchObject({ name: 'NotAllowedError' });
  });
  it('the transaction: only confidentialTransfer of this token, on chain 97, without tBNB, from this account', async () => {
    const w = new StandIn([me]);
    w.on1.eth_sendTransaction = () => newHash();
    await expect(ask(w, 'eth_sendTransaction', [good], me)).resolves.toMatch(/^0x/);
    const operator = encodeFunctionData({ abi: tokenAbi, functionName: 'setOperator', args: [someone(), 9] });
    const approve = encodeFunctionData({ abi: otherAbi, functionName: 'approve', args: [someone(), 1n] });
    const from = encodeFunctionData({ abi: otherAbi, functionName: 'confidentialTransferFrom', args: [me, someone(), newHash(), '0x01'] });
    for (const x of [{ to: someone() }, { from: someone() }, { value: '0x1' }, { value: undefined }, { chainId: '0x38' }, { chainId: undefined }, { data: operator }, { data: approve }, { data: from }, { data: '0x' }, { data: undefined }]) {
      await refused('eth_sendTransaction', [{ ...good, ...x }]);
    }
    await refused('eth_sendTransaction', [good, good]);
    await expect(ask(w, 'eth_sendTransaction', [good])).rejects.toMatchObject({ name: 'NotAllowedError' });
  });
  it('sendTransfer makes such a transaction, with gas and price', async () => {
    const w = new StandIn([me]);
    w.on1.eth_sendTransaction = () => newHash();
    await sendTransfer(w, me, data, 756_600n, 120_000_000n);
    expect(w.calls).toEqual([{ method: 'eth_sendTransaction', params: [{ ...good, gas: '0xb8b78', gasPrice: '0x7270e00' }] }]);
  });
  it('adding the network names chain 97 and only servers this site uses itself', async () => {
    const w = new StandIn([me]);
    await addChain(w);
    const [chain] = w.calls[0]!.params as { chainId: string; rpcUrls: string[]; nativeCurrency: object }[];
    expect(chain).toMatchObject({ chainId: '0x61', chainName: 'BNB Smart Chain Testnet', nativeCurrency: { symbol: 'tBNB', decimals: 18 }, blockExplorerUrls: ['https://testnet.bscscan.com'] });
    expect(chain!.rpcUrls).toEqual(['https://bsc-testnet-rpc.publicnode.com', 'https://data-seed-prebsc-1-s1.bnbchain.org:8545', 'https://bsc-testnet.drpc.org']);
  });
});

describe('what a wallet says', () => {
  it('its account and its chain', () => {
    const a = someone();
    expect([accountOf([a.toLowerCase(), someone()]), accountOf([]), accountOf(null), accountOf(['x'])]).toEqual([a, null, null, null]);
    expect(['0x61', '97', 97, '0x', 'x', null, 0].map(chainOf)).toEqual([97, 97, 97, null, null, null, null]);
  });
  it('a no, however deep it lies; an unknown chain; and what comes before any sending', () => {
    for (const e of [coded(4001), new Error('x', { cause: coded(4001) }), coded(-32603, 'MetaMask Tx Signature: User denied transaction signature.'), new Error('Internal', { cause: { data: { originalError: { code: 4001 } } } })]) expect(isDeclined(e)).toBe(true);
    for (const e of [coded(-32000, 'insufficient funds'), new Error('Failed to fetch'), null, 'user', coded(4100)]) expect(isDeclined(e)).toBe(false);
    expect([coded(4902), { code: -32603, data: { originalError: { code: 4902 } } }, coded(-32603, 'Unrecognized chain ID "0x61"'), coded(4001)].map(isUnknownChain)).toEqual([true, true, true, false]);
    expect([coded(4100), coded(4200), coded(-32002), coded(-32602), coded(-32000), coded(-32603), new Error('gone'), { code: -32603, data: { cause: { code: -32602 } } }].map(isBeforeSending)).toEqual([true, true, true, true, false, false, false, false]);
  });
});
