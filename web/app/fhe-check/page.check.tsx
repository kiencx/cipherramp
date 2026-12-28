'use client';
// Only in the build that e2e/fhe.check.ts makes. Encrypts a transfer in the browser with Zama's real relayer and lets
// chain 97 estimate it from the address of the recorded run. The second button does the same the way /balance does, and reads one
// real value of the token. Sends nothing. One key is made here; the other is the checker key that the recorded run published on purpose.
import { useState } from 'react';
import type { Address, Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { holderChain } from '../../lib/chain';
import { ONWARD, TOKEN } from '../../lib/config';
import { encryptWith, openHolder, transferCall, wallet } from '../../lib/fhe';
import { errorText } from '../../lib/format';
import { recorded } from '../../lib/recorded-run';
import { HoldingSession } from '../../lib/holding';
import type { Provider } from '../../lib/wallet';

async function check() {
  const key = generatePrivateKey();
  const { sdk, client } = await wallet(key);
  const holder = recorded.quote.recipient as Address;
  const someone = privateKeyToAccount(key).address;
  const t = performance.now();
  const data = await transferCall(encryptWith(sdk), holder, someone, ONWARD);
  const encryptMs = Math.round(performance.now() - t);
  const estimate = (account: Address) => client.estimateGas({ account, to: TOKEN, data }).then(String, (e: unknown) => `refused: ${errorText(e)}`);
  // The proof is bound to the sender: from any other address the same call must fail.
  return { encryptMs, bytes: (data.length - 2) / 2, fromHolder: await estimate(holder), fromSomeoneElse: await estimate(someone) };
}
/** What /balance does, with a stand-in for the browser wallet: it signs with a key that is public, and refuses to send. */
async function likeBalance() {
  const signer = privateKeyToAccount(recorded.publicOnPurpose.demoCheckerKey as Hex);
  const asked: { method: string; params: any }[] = [];
  const standIn: Provider = {
    async request({ method, params }) {
      asked.push({ method, params });
      if (method === 'eth_requestAccounts' || method === 'eth_accounts') return [signer.address.toLowerCase()];
      if (method === 'eth_chainId') return '0x61';
      if (method !== 'eth_signTypedData_v4') throw new Error(`the stand-in does not do ${method}`);
      return signer.signTypedData(JSON.parse((params as [string, string])[1]));
    },
  };
  // The page's own session with Zama's real code. Only the balance's handle is put in: what the token moved in the recorded run, which the
  // desk let this checker read. (The checker itself never held the token.)
  let handle = recorded.paid.handle as Hex;
  const session = new HoldingSession({ chain: { receipt: async () => null }, holder: { holding: async () => ({ handle, wei: 0n }), cost: async () => 'refused' }, open: openHolder, storage: null, storageKey: 'check' });
  await session.connect({ id: 'check', name: 'stand-in', provider: standIn });
  const show = async () => {
    await session.read();
    const { read } = session.snapshot();
    return read.state === 'ok' ? String(read.value) : read.state === 'failed' ? read.why : read.state;
  };
  const paid = await show();
  // The balance of another address is not this signer's to read.
  handle = (await holderChain().holding(recorded.quote.recipient as Address)).handle;
  const other = await show();
  // A wallet's error comes back through Zama's code as the same one: the page tells a refusal, and a right that has ended, by it.
  const own = new Error('not now');
  let back: unknown = await (await openHolder(signer.address, () => Promise.reject(own))).decrypt([recorded.paid.handle as Hex]).catch((e: unknown) => e);
  while ((back as Error).cause) back = (back as Error).cause;
  const recipient = recorded.quote.recipient as Address;
  const { client } = await wallet(generatePrivateKey());
  const data = await transferCall((await openHolder(recipient, () => Promise.reject(new Error('not asked')))).encrypt, recipient, signer.address, ONWARD);
  const gas = String(await client.estimateGas({ account: recipient, to: TOKEN, data }));
  const signed = asked.filter((a) => a.method === 'eth_signTypedData_v4');
  const typed = JSON.parse(signed[0]!.params[1]);
  return { paid, other, gas, signatures: signed.length, others: [...new Set(asked.map((a) => a.method))].filter((m) => m !== 'eth_signTypedData_v4').sort(), sameError: back === own, permit: { type: typed.primaryType, contracts: typed.message.contractAddresses, days: String(typed.message.durationDays) } };
}
export default function Page() {
  const [out, set] = useState('');
  const go = (what: () => Promise<object>) => void what().then((r) => set(JSON.stringify(r)), (e: unknown) => set(`error: ${errorText(e)} ${String((e as Error).cause ?? '')}`));
  return (
    <div className="column page">
      <button type="button" className="btn" onClick={() => go(check)}>Encrypt and estimate</button>
      <button type="button" className="btn" onClick={() => go(likeBalance)}>Read and encrypt like /balance</button>
      <pre data-out>{out}</pre>
    </div>
  );
}
