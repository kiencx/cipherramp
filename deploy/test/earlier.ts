// On the laptop: what send-zec.ts does about an earlier payment to the same address. No network, no wallet.
//   node --no-warnings deploy/test/earlier.ts
import assert from 'node:assert/strict';
import type { WalletTx } from '../../services/src/zcash/types.ts';
import { earlier, unclear } from '../cutover/send-zec.ts';

const NOW = 5000;
const tx = (status: string, more: object = {}, to = 'utest1payer') => ({ txid: 'a'.repeat(64), status, height: NOW - 2, expiry_height: NOW + 20, sent: [{ to, zat: 1 }], received: [], ...more }) as unknown as WalletTx;
let asked = 0;
const ask = (list: WalletTx[], mined: number | null = null) => {
  asked = 0;
  return earlier(list, 'utest1payer', NOW, { txHeight: async () => (asked++, mined) }).then((e) => e && `${e.is} ${e.until}`);
};
assert.equal(await ask([]), null);
assert.equal(await ask([tx('confirmed', {}, 'utest1other'), tx('confirmed', { sent: undefined })]), null, 'to somebody else, or received');
for (const s of ['mempool', 'transmitted']) assert.equal(await ask([tx(s)]), 'on its way 5020');
// Signed, or called failed: both can still be mined until their last block. Not waited for, and not paid a second time.
for (const s of ['calculated', 'failed']) {
  assert.equal(await ask([tx(s)]), 'unclear 5020', s);
  assert.equal(await ask([tx(s, { expiry_height: 0 })]), 'unclear Infinity', `${s}, never expires`);
  assert.equal(await ask([tx(s, { expiry_height: null })]), `unclear ${NOW - 2 + 120}`, `${s}, last block unknown`);
  for (const h of [0, undefined]) assert.equal(await ask([tx(s, { expiry_height: null, height: h })]), `unclear ${NOW + 120}`, `${s}, no height at all`);
  assert.equal(await ask([tx(s, { expiry_height: NOW - 2 })]), `unclear ${NOW - 2}`, `${s}, its last blocks are too fresh`);
  assert.equal(await ask([tx(s, { expiry_height: NOW - 3 })]), null, `${s}, over`);
  assert.equal(asked, 1, 'the server was asked before it was called over');
  assert.equal(await ask([tx(s, { expiry_height: NOW - 3 })], NOW - 4), `mined ${NOW - 3}`, `${s}, but the server has it in a block`);
}
assert.equal(await ask([tx('confirmed')]), 'mined 5020');
assert.equal(await ask([tx('confirmed', { height: NOW - 200 })]), null, 'long ago');
assert.equal(await ask([tx('confirmed'), tx('failed'), tx('mempool')]), 'on its way 5020');
// Without any height its last block moves on with the chain: nobody may be told to wait for it.
const lost = { txid: 'b'.repeat(64), is: 'unclear', until: NOW + 120 } as const;
assert.match(unclear({ ...lost, undated: true }, NOW), /does not say when.*--again 1/s);
assert.match(unclear(lost, NOW), /until block 5120.*call this again after that/s);
for (const [more, want] of [[{ expiry_height: null, height: 0 }, true], [{ expiry_height: null }, false], [{ height: 0 }, false]] as const) assert.equal((await earlier([tx('failed', more)], 'utest1payer', NOW, { txHeight: async () => null }))?.undated, want);
console.log('ok');
