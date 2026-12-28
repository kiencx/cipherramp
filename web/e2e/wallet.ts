// A stand-in for a browser wallet, put into the page before its own code runs. It is no real wallet: it shows nothing, holds no key,
// and answers as the test says. Against the mock its transactions go to mock/ledger.ts; it can send nothing to a real chain.
import type { Page } from '@playwright/test';

export interface StandInWallet {
  name?: string;
  account: string;
  /** false: only window.ethereum, as before EIP-6963. */
  announces?: boolean;
  chain?: string;
  knows?: string[];
  connect?: 'declines';
  sign?: 'declines' | 'waits';
  send?: 'declines' | 'waits' | 'breaks';
}
export async function putWallet(page: Page, how: StandInWallet): Promise<void> {
  await page.addInitScript((how) => {
    const w = window as unknown as { walletCalls: unknown[]; wallets: Record<string, unknown>; ethereum?: unknown };
    w.walletCalls ??= [];
    w.wallets ??= {};
    const name = how.name ?? 'Stand-in';
    const heard: Record<string, ((v: unknown) => void)[]> = {};
    const tell = (e: string, v: unknown) => (heard[e] ?? []).slice().forEach((f) => f(v));
    const no = (code: number, message: string) => Object.assign(new Error(message), { code });
    const declined = () => no(4001, 'User rejected the request.');
    let accounts = [how.account];
    let chain = how.chain ?? '0x61';
    const knows = how.knows ?? ['0x61', '0x1'];
    const move = (to: string) => { chain = to; tell('chainChanged', to); };
    const provider = {
      isStandIn: true,
      on: (e: string, f: (v: unknown) => void) => void (heard[e] ??= []).push(f),
      removeListener: (e: string, f: (v: unknown) => void) => void (heard[e] = (heard[e] ?? []).filter((x) => x !== f)),
      async request({ method, params }: { method: string; params?: any[] }) {
        w.walletCalls.push({ wallet: name, method, params });
        if (method === 'eth_requestAccounts') { if (how.connect) throw declined(); return accounts; }
        if (method === 'eth_accounts') return accounts;
        if (method === 'eth_chainId') return chain;
        if (method === 'wallet_switchEthereumChain') { if (!knows.includes(params![0].chainId)) throw no(4902, 'Unrecognized chain ID'); move(params![0].chainId); return null; }
        if (method === 'wallet_addEthereumChain') { knows.push(params![0].chainId); move(params![0].chainId); return null; }
        if (method === 'eth_signTypedData_v4') { if (how.sign === 'declines') throw declined(); if (how.sign === 'waits') return new Promise(() => {}); return '0x5167ed'; }
        if (method === 'eth_sendTransaction') {
          if (how.send === 'declines') throw declined();
          if (how.send === 'breaks') throw no(-32603, 'Internal error');
          if (how.send === 'waits') return new Promise(() => {});
          return (await (await fetch('/api/mock/hold-send', { method: 'POST', body: JSON.stringify(params![0]) })).json()).tx;
        }
        throw no(4200, 'method not supported');
      },
    };
    w.wallets[name] = { select: (a: string) => { accounts = a ? [a] : []; tell('accountsChanged', accounts); }, move };
    if (how.announces === false) w.ethereum = provider;
    else {
      const detail = Object.freeze({ info: { uuid: `uuid-${name}`, name, rdns: 'invalid.stand-in', icon: 'data:,' }, provider });
      const announce = () => window.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail }));
      window.addEventListener('eip6963:requestProvider', announce);
      announce();
    }
  }, how);
}
export type Call = { wallet: string; method: string; params?: any[] };
export const walletCalls = (page: Page, method?: string): Promise<Call[]> =>
  page.evaluate((m) => (window as unknown as { walletCalls: Call[] }).walletCalls.filter((c) => !m || c.method === m), method);
export const walletDoes = (page: Page, what: 'select' | 'move', value: string, name = 'Stand-in'): Promise<void> =>
  page.evaluate(([what, value, name]) => (window as unknown as { wallets: Record<string, Record<string, (v: string) => void>> }).wallets[name!]![what!]!(value!), [what, value, name]);
