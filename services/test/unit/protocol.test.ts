// The code shared with the browser: no Node in it, the same results as Node's own functions, the contract's own ABI.
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type Hex, hexToBytes, toFunctionSelector, toHex } from 'viem';
import { describe, expect, it } from 'vitest';
import { deskAbi } from '../../../protocol/abi.ts';
import * as shared from '../../../protocol/index.ts';
import { AUTH_MAX_SKEW, type Forwarded, isForwarded, signForwarded } from '../../../protocol/forwarder.ts';
import { compareNotes, type NoteId, paymentId, paymentKey, type Pool } from '../../../protocol/nullifier.ts';
import { quoteFromJson, quoteToJson, random32 } from '../../../protocol/quote.ts';
import { REPO } from '../../src/core/config.ts';
import * as constants from '../../src/core/constants.ts';
import * as nullifier from '../../src/core/nullifier.ts';
import * as quote from '../../src/core/quote.ts';

const PROTOCOL = join(REPO, 'protocol');
/** Every module that `entry` loads, from this folder or from outside. */
function reachable(entry: string, seen = new Set<string>()): Set<string> {
  const text = readFileSync(join(PROTOCOL, entry), 'utf8');
  for (const [, from] of text.matchAll(/(?:from|import)\s*\(?\s*'([^']+)'/g)) {
    if (seen.has(from!)) continue;
    seen.add(from!);
    if (from!.startsWith('./')) reachable(from!.slice(2), seen);
  }
  return seen;
}

describe('protocol/', () => {
  it('loads nothing but viem and the hash library', () => {
    const all = [...reachable('index.ts')];
    expect(all.filter((m) => !m.startsWith('./')).sort()).toEqual(['@noble/hashes/hmac.js', '@noble/hashes/sha2.js', 'viem']);
    expect(all).not.toContain('./lightwalletd.ts');
    expect(all.length).toBeGreaterThan(8);
    for (const m of all.filter((x) => x.startsWith('./'))) expect(readFileSync(join(PROTOCOL, m), 'utf8'), m).not.toMatch(/\b(Buffer|process|require|__dirname)\b/);
  });

  it('is what the old paths give', () => {
    for (const old of [constants, nullifier, quote]) for (const [name, value] of Object.entries(old)) expect((shared as Record<string, unknown>)[name], name).toBe(value);
  });

  it('makes the same payment keys as Node, and sorts notes by their bytes', () => {
    const note = (): NoteId => ({ txid: randomBytes(32).toString('hex'), pool: (['sapling', 'orchard', 'ironwood'] as Pool[])[randomBytes(1)[0]! % 3]!, index: randomBytes(4).readUInt32BE() });
    for (let i = 0; i < 50; i++) {
      const [key, a, b] = [randomBytes(32), note(), note()];
      expect(paymentKey(key, a)).toBe(toHex(createHmac('sha256', key).update('cipherramp/pay/v1').update(hexToBytes(paymentId(a))).digest()));
      expect(compareNotes(a, b)).toBe(Buffer.compare(hexToBytes(paymentId(a)), hexToBytes(paymentId(b))));
      expect(compareNotes(a, { ...a })).toBe(0);
    }
    expect(new Set(Array.from({ length: 20 }, random32)).size).toBe(20);
    expect(random32()).toMatch(/^0x[0-9a-f]{64}$/);
  });

  it('a quote survives JSON', () => {
    const q = { orderId: random32(), recipient: constants.TOKEN, checker: constants.TOKEN, token: constants.TOKEN, payout: 2n ** 63n, zatoshi: 1n, payTo: 'u', memo: 'm', payByHeight: 1, minConf: 3, expiry: 5, drip: 7n, salt: random32() };
    expect(quoteFromJson(JSON.parse(JSON.stringify(quoteToJson(q))))).toEqual(q);
  });

  it('the ABI is the one of the compiled contract', () => {
    const built = join(REPO, 'contracts/out/ConfidentialDesk.sol/ConfidentialDesk.json');
    if (!existsSync(built)) return; // `forge build` was not run here; the simulated chain tests use the same ABI on the real code
    type Item = { type: string; name?: string; stateMutability?: string; inputs?: { type: string; indexed?: boolean; components?: unknown }[]; outputs?: { type: string }[] };
    const text = (a: readonly Item[]) => a.filter((i) => ['function', 'event', 'error'].includes(i.type))
      .map((i) => `${i.type} ${i.name}(${i.inputs!.map((x) => x.type + (x.indexed ? ' indexed' : '')).join(',')}) ${i.stateMutability ?? ''} ${(i.outputs ?? []).map((o) => o.type).join(',')}`);
    const real = new Set(text(JSON.parse(readFileSync(built, 'utf8')).abi));
    for (const line of text(deskAbi as unknown as Item[])) expect([...real], line).toContain(line);
    expect(toFunctionSelector('settle(bytes32,bytes32)')).toMatch(/^0x/);
  });
});

describe('the header of the forwarder (DESIGN-G2 5.3)', () => {
  const key = randomBytes(32);
  const now = 1_800_000_000;
  const f: Forwarded = { method: 'POST', path: '/api/runs/0123?after=4', body: '{"a":"\u00e9\\n"}', clientIp: '2001:db8::1' };
  const header = signForwarded(key, f, now);

  it('is HMAC-SHA256 over the five parts', () => {
    const body = createHash('sha256').update(f.body).digest('hex');
    const mac = createHmac('sha256', key).update(`POST\n${f.path}\n${now}\n${body}\n${f.clientIp}`).digest('hex');
    expect(header).toBe(`t=${now},mac=${mac}`);
    expect(isForwarded(key, f, header, now)).toBe(true);
  });
  it('covers every part, and one minute on either side', () => {
    for (const other of [{ method: 'GET' }, { path: '/api/runs/0123?after=5' }, { body: '' }, { clientIp: '2001:db8::2' }]) expect(isForwarded(key, { ...f, ...other }, header, now)).toBe(false);
    for (const [at, ok] of [[now + AUTH_MAX_SKEW, true], [now + AUTH_MAX_SKEW + 1, false], [now - AUTH_MAX_SKEW, true], [now - AUTH_MAX_SKEW - 1, false]] as const) {
      expect(isForwarded(key, f, header, at)).toBe(ok);
    }
    expect(isForwarded(randomBytes(32), f, header, now)).toBe(false);
    for (const bad of [undefined, '', 'mac=1', header.replace('t=', 't=1'), `${header}0`, header.toUpperCase(), `${header},t=${now}`]) expect(isForwarded(key, f, bad, now)).toBe(false);
  });
  it('refuses a short key and a line break that would move the borders', () => {
    expect(() => signForwarded(new Uint8Array(31), f, now)).toThrow('32 bytes');
    expect(isForwarded(new Uint8Array(0), f, header, now)).toBe(false);
    expect(() => signForwarded(key, { ...f, path: '/a\n1' }, now)).toThrow('line break');
    expect(isForwarded(key, { ...f, clientIp: '1\n2' }, header, now)).toBe(false);
  });
  it.each(['0x00' as Hex])('takes a key as bytes (%s)', (h) => expect(() => signForwarded(hexToBytes(h), f, now)).toThrow());
});
