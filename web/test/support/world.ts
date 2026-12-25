// A desk, a chain and Zama's network in memory, all honest until a test makes one lie. Keys are made per test.
import { type Address, type Hex, isAddressEqual } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import type { OnchainOrder } from '../../lib/chain';
import { DESK, LIMITS, PAY_TO, RATE, TOKEN } from '../../lib/config';
import { memoFor, payoutFor, type Quote, quoteDigest, quoteToJson, random32, type SignedQuoteJson, typedQuote } from '@cipherramp/protocol/quote';
import type { Asked, TakerDeps } from '../../lib/taker';

export const TIP = 4_772_000;
export const NOW = 1_797_900_000;
export const someAddress = (): Address => privateKeyToAccount(generatePrivateKey()).address;

export async function world(change: { quote?: Partial<Quote>; signer?: Hex; onchain?: Partial<OnchainOrder>; locked?: bigint; json?: Record<string, unknown> } = {}) {
  const signerKey = generatePrivateKey();
  const checkerKey = generatePrivateKey();
  const recipientKey = generatePrivateKey();
  const asked: Asked = { recipient: privateKeyToAccount(recipientKey).address, checker: privateKeyToAccount(checkerKey).address, zatoshi: 43_700n, wantsGas: true };
  const orderId = random32();
  const quote: Quote = {
    orderId, recipient: asked.recipient, checker: asked.checker, token: TOKEN, payout: payoutFor(asked.zatoshi, RATE), zatoshi: asked.zatoshi, payTo: PAY_TO,
    memo: memoFor(orderId), payByHeight: TIP + 36, minConf: 3, expiry: NOW + 1800, drip: LIMITS.gasDrip, salt: random32(), ...change.quote,
  };
  const signature = await privateKeyToAccount(change.signer ?? signerKey).signTypedData(typedQuote(DESK, quote));
  const json = { desk: DESK, quote: { ...quoteToJson(quote), ...change.json }, signature } as SignedQuoteJson;
  const lock = random32();
  // The chain agrees with the desk: a lie that is consistent in itself is the hard case.
  const order: OnchainOrder = {
    status: 'Reserved', recipient: quote.recipient, checker: quote.checker, expiry: quote.expiry, drip: quote.drip, quoteHash: quoteDigest(DESK, quote), locked: lock, paid: random32(), ...change.onchain,
  };
  const calls = { chain: 0, decrypt: 0 };
  const deps: TakerDeps = {
    chain: {
      info: async () => (calls.chain++, { token: TOKEN, quoteSigner: privateKeyToAccount(signerKey).address, maxOrder: LIMITS.maxOrder, gasDrip: LIMITS.gasDrip }),
      order: async () => (calls.chain++, order),
      receipt: async () => (calls.chain++, { ok: true, block: 1n, final: true, reserved: null, settled: null, dripFailed: false, cost: 0n, transfers: [] }),
      now: async () => (calls.chain++, NOW),
    },
    zcashTip: async () => TIP,
    decrypt: async (h, c) => {
      calls.decrypt++;
      if (h !== lock || !isAddressEqual(c, DESK)) throw new Error('not that handle');
      return change.locked ?? quote.payout;
    },
  };
  return { asked, quote, json, order, deps, calls, lock, recipientKey, checkerKey, reserveTx: random32() };
}
