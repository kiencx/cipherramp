'use client';
// Only in the build that e2e/fhe.check.ts makes. Encrypts a transfer in the browser with Zama's real relayer and lets
// chain 97 estimate it from the address of the recorded run. Signs and sends nothing; the only key is made here.
import { useState } from 'react';
import type { Address } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { ONWARD, TOKEN } from '../../lib/config';
import { encryptWith, transferCall, wallet } from '../../lib/fhe';
import { errorText } from '../../lib/format';
import { recorded } from '../../lib/recorded-run';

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
export default function Page() {
  const [out, set] = useState('');
  const go = () => void check().then((r) => set(JSON.stringify(r)), (e: unknown) => set(`error: ${errorText(e)} ${String((e as Error).cause ?? '')}`));
  return (
    <div className="column page">
      <button type="button" className="btn" onClick={go}>Encrypt and estimate</button>
      <pre data-out>{out}</pre>
    </div>
  );
}
