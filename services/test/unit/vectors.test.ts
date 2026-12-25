import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type Abi, toEventSelector, toFunctionSelector } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it } from 'vitest';
import { deskAbi } from '../../src/bsc/abi.ts';
import { TOKEN } from '../../src/core/constants.ts';
import { nullifierOf, paymentId, paymentKey } from '../../src/core/nullifier.ts';
import { isSignedBy, memoFor, orderIdInMemo, payoutFor, type Quote, quoteDigest, quoteFromJson, quoteToJson, signQuote } from '../../src/core/quote.ts';
import { account, DESK, DESK_KEY } from '../support/fakes.ts';

// DESIGN appendix A.
const NOTE = { txid: 'e7d31f0d00000000000000000000000000000000000000000000000000564f34', pool: 'ironwood', index: 1 } as const;
const ORDER_ID = `0x${'ab'.repeat(32)}` as const;
const QUOTE: Quote = {
  orderId: ORDER_ID, recipient: '0x1111111111111111111111111111111111111111', checker: '0x2222222222222222222222222222222222222222',
  token: TOKEN, payout: 124_200n, zatoshi: 20_000n, payTo: 'utest1exampleaddressnotreal', memo: `CR1:${'ab'.repeat(32)}`,
  payByHeight: 4_771_500, minConf: 3, expiry: 1_797_913_447, drip: 500_000_000_000_000n, salt: `0x${'cd'.repeat(32)}`,
};
const DIGEST = '0xdcf9d94b3900c0556f87fcb1ee954cda203f9142afdaa7288c9b0ed722e1b9fb';
const SIGNATURE = '0x248e3e81db1e8c58bb611b0ec6c8bf75020450be2685cfe1ed90a4c7f86ef9c06238d6e4acef50c7dbec6bae126750986d031897debb6fc1293785e635b138731c';
const SIGNER = '0x1a642f0E3c3aF545E7AcBD38b07251B3990914F1';

describe('T-W18 payment commitment', () => {
  it('matches appendix A', () => {
    expect(paymentId(NOTE)).toBe('0xe7d31f0d00000000000000000000000000000000000000000000000000564f340300000001');
    const payKey = paymentKey(DESK_KEY, NOTE);
    expect(payKey).toBe('0x7bac6ac5c08bfd08a98157a2ac6fd54dc35b4da4d95554937501c7f258d78d6b');
    expect(nullifierOf(DESK, { ...NOTE, payKey })).toBe('0x5568824f4ecb0fcfb616b09a79b903697a9c627cbe609d5bca90f1adde68cb3a');
  });
  it('differs for another index, pool, desk or key', () => {
    const n = (note: typeof NOTE | object, desk = DESK, key = DESK_KEY) => {
      const id = { ...NOTE, ...note };
      return nullifierOf(desk, { ...id, payKey: paymentKey(key, id) });
    };
    const all = [n({}), n({ index: 2 }), n({ pool: 'orchard' }), n({}, TOKEN), n({}, DESK, new Uint8Array(32).fill(0x12))];
    expect(new Set(all).size).toBe(5);
  });
});

describe('T-W19 quote', () => {
  it('digest and signature match appendix A', async () => {
    expect(quoteDigest(DESK, QUOTE)).toBe(DIGEST);
    const signer = privateKeyToAccount(`0x${'01'.repeat(32)}`); // the public test key of appendix A
    expect(signer.address).toBe(SIGNER);
    const signed = await signQuote(signer, DESK, QUOTE);
    expect(signed.signature).toBe(SIGNATURE);
    expect(await isSignedBy(signed, SIGNER)).toBe(true);
  });
  it('every changed field changes the digest and breaks the signature', async () => {
    const changed: Quote = {
      orderId: `0x${'ac'.repeat(32)}`, recipient: QUOTE.checker, checker: QUOTE.recipient, token: DESK, payout: 1n, zatoshi: 1n, payTo: 'x',
      memo: 'x', payByHeight: 1, minConf: 1, expiry: 1, drip: 0n, salt: `0x${'ce'.repeat(32)}`,
    };
    for (const k of Object.keys(QUOTE) as (keyof Quote)[]) {
      const quote = { ...QUOTE, [k]: changed[k] };
      expect(quoteDigest(DESK, quote), k).not.toBe(DIGEST);
      expect(await isSignedBy({ desk: DESK, quote, signature: SIGNATURE }, SIGNER), k).toBe(false);
    }
    expect(quoteDigest(TOKEN, QUOTE)).not.toBe(DIGEST);
  });
  it('is not accepted from another signer, nor with a broken signature', async () => {
    const other = await signQuote(account(7), DESK, QUOTE);
    expect(await isSignedBy(other, SIGNER)).toBe(false);
    expect(await isSignedBy({ ...other, signature: '0x1234' }, SIGNER)).toBe(false);
  });
  it('survives JSON, and computes payouts and memos as section 6 says', () => {
    expect(quoteFromJson(JSON.parse(JSON.stringify(quoteToJson(QUOTE))))).toEqual(QUOTE);
    expect(() => quoteFromJson({ ...quoteToJson(QUOTE), salt: undefined })).toThrow('no salt');
    expect(payoutFor(20_000n, 621_000_000n)).toBe(124_200n);
    expect(payoutFor(1n, 621_000_000n)).toBe(6n);
    expect(memoFor(ORDER_ID)).toBe(QUOTE.memo);
    expect(orderIdInMemo(QUOTE.memo)).toBe(ORDER_ID);
    for (const bad of [null, '', 'CR1:', `CR2:${'ab'.repeat(32)}`, `CR1:${'ab'.repeat(33)}`, ` ${QUOTE.memo}`]) expect(orderIdInMemo(bad)).toBeNull();
  });
});

describe('ABI', () => {
  it('equals the compiled contract', () => {
    const path = join(import.meta.dirname, '../../../contracts/abi/ConfidentialDesk.json');
    expect(existsSync(path)).toBe(true);
    const compiled = JSON.parse(readFileSync(path, 'utf8')) as Abi;
    const describeAbi = (abi: Abi) => {
      const out: string[] = [];
      for (const x of abi) {
        if (x.type === 'function') out.push(`${toFunctionSelector(x)} ${x.name} ${x.stateMutability} ${x.outputs.map((o) => o.type + ('components' in o ? JSON.stringify((o.components as { name: string; type: string }[]).map((c) => [c.name, c.type])) : '')).join()}`);
        if (x.type === 'event') out.push(`${toEventSelector(x)} ${x.name} ${x.inputs.map((i) => i.indexed === true).join()}`);
      }
      return out.sort();
    };
    const [ours, theirs] = [describeAbi(deskAbi as Abi), describeAbi(compiled)];
    expect(theirs).toEqual(expect.arrayContaining(ours));
    // Inherited from Zama's configuration contract; the services do not call it.
    expect(theirs.filter((x) => !ours.includes(x)).map((x) => x.split(' ')[1])).toEqual(['confidentialProtocolId']);
  });
  it('knows every error of the desk', () => {
    const compiled = JSON.parse(readFileSync(join(import.meta.dirname, '../../../contracts/abi/ConfidentialDesk.json'), 'utf8')) as Abi;
    const names = (abi: Abi) => abi.filter((x) => x.type === 'error').map((x) => (x as { name: string }).name).sort();
    expect(names(compiled)).toEqual(expect.arrayContaining(names(deskAbi as Abi)));
  });
});
