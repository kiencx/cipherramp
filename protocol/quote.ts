// EIP-712 quote: docs/DESIGN.md section 6.
import { type Address, bytesToHex, type Hex, hashTypedData, isAddressEqual, type LocalAccount, recoverTypedDataAddress } from 'viem';
import { CHAIN_ID } from './constants.ts';

export interface Quote {
  orderId: Hex;
  recipient: Address;
  checker: Address;
  token: Address;
  payout: bigint;
  zatoshi: bigint;
  payTo: string;
  memo: string;
  payByHeight: number;
  minConf: number;
  expiry: number;
  drip: bigint;
  salt: Hex;
}
export interface SignedQuote {
  desk: Address;
  quote: Quote;
  signature: Hex;
}

const types = {
  Quote: [
    { name: 'orderId', type: 'bytes32' },
    { name: 'recipient', type: 'address' },
    { name: 'checker', type: 'address' },
    { name: 'token', type: 'address' },
    { name: 'payout', type: 'uint64' },
    { name: 'zatoshi', type: 'uint64' },
    { name: 'payTo', type: 'string' },
    { name: 'memo', type: 'string' },
    { name: 'payByHeight', type: 'uint32' },
    { name: 'minConf', type: 'uint16' },
    { name: 'expiry', type: 'uint48' },
    { name: 'drip', type: 'uint96' },
    { name: 'salt', type: 'bytes32' },
  ],
} as const;

/** The names of a quote's fields, all of them signed. */
export const QUOTE_FIELDS: readonly string[] = types.Quote.map((f) => f.name);

export const typedQuote = (desk: Address, quote: Quote) =>
  ({
    domain: { name: 'CipherRamp Desk', version: '1', chainId: CHAIN_ID, verifyingContract: desk },
    types,
    primaryType: 'Quote',
    message: quote,
  }) as const;

/** The `quoteHash` the order carries on chain. Always computed locally: an eth_call would show the amounts to the RPC. */
export const quoteDigest = (desk: Address, quote: Quote): Hex => hashTypedData(typedQuote(desk, quote));

export const signQuote = async (signer: LocalAccount, desk: Address, quote: Quote): Promise<SignedQuote> => ({
  desk,
  quote,
  signature: await signer.signTypedData(typedQuote(desk, quote)),
});

export async function isSignedBy(signed: SignedQuote, signer: Address): Promise<boolean> {
  try {
    const by = await recoverTypedDataAddress({ ...typedQuote(signed.desk, signed.quote), signature: signed.signature });
    return isAddressEqual(by, signer);
  } catch {
    return false; // not a signature at all
  }
}

export const random32 = (): Hex => bytesToHex(crypto.getRandomValues(new Uint8Array(32)));
export const memoFor = (orderId: Hex): string => `CR1:${orderId.slice(2).toLowerCase()}`;

/** The order a memo names, or null. Trailing NUL bytes and whitespace are ignored, hex case too (R-W2). */
export function orderIdInMemo(memo: string | null | undefined): Hex | null {
  const m = /^CR1:([0-9a-f]{64})$/i.exec((memo ?? '').replace(/[\0\s]+$/, ''));
  return m ? (`0x${m[1]!.toLowerCase()}` as Hex) : null;
}

export const payoutFor = (zatoshi: bigint, usdMicrosPerZec: bigint): bigint => (zatoshi * usdMicrosPerZec) / 100_000_000n;

const BIGINTS = ['payout', 'zatoshi', 'drip'] as const;
/** A quote as JSON carries it: amounts as decimal text. */
export type QuoteJson = { [K in keyof Quote]: Quote[K] extends bigint ? string : Quote[K] };
export interface SignedQuoteJson {
  desk: Address;
  quote: QuoteJson;
  signature: Hex;
}
export function quoteToJson(q: Quote): QuoteJson {
  return { ...q, payout: q.payout.toString(), zatoshi: q.zatoshi.toString(), drip: q.drip.toString() };
}
/** Checks only that every field is there. Use it for files and databases, not for answers of a server: see DESIGN-G2 6.5. */
export function quoteFromJson(j: object): Quote {
  const from = j as Record<string, unknown>;
  const q: Record<string, unknown> = {};
  for (const { name } of types.Quote) {
    if (from[name] === undefined) throw new Error(`quote has no ${name}`);
    q[name] = (BIGINTS as readonly string[]).includes(name) ? BigInt(from[name] as string) : from[name];
  }
  return q as unknown as Quote;
}
