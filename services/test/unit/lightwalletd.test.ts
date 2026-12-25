// The gRPC reader against a local server that speaks the same protocol. T-W20 asks the real one.
import http2 from 'node:http2';
import net, { type AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { GrpcError, Lightwalletd } from '../../src/zcash/lightwalletd.ts';

const TXID = 'a8fb3c422e62826c8232554bef56f724a464a813798babaef3200e8eeaabb6f9';
const INTERNAL = 'f9b6abea8e0e20f3aeab8b7913a864a424f756ef4b5532826c82622e423cfba8'; // the same bytes, last one first
const varint = (n: bigint): number[] => (n < 0x80n ? [Number(n)] : [Number(n & 0x7fn) | 0x80, ...varint(n >> 7n)]);
const field = (n: number, v: bigint | Buffer) => (typeof v === 'bigint' ? Buffer.from([n << 3, ...varint(v)]) : Buffer.concat([Buffer.from([(n << 3) | 2, ...varint(BigInt(v.length))]), v]));

/** What the server answers next: a message, or a grpc status. */
let answer: (method: string, message: Buffer) => Buffer | number;
let asked: { method: string; message: string }[] = [];
let client: Lightwalletd;
const server = http2.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (c: Buffer) => chunks.push(c));
  req.on('end', () => {
    const method = req.url.split('/').at(-1)!;
    const message = Buffer.concat(chunks).subarray(5);
    asked.push({ method, message: message.toString('hex') });
    const a = answer(method, message);
    res.writeHead(200, { 'content-type': 'application/grpc' });
    if (typeof a !== 'number') {
      const head = Buffer.alloc(5);
      head.writeUInt32BE(a.length, 1);
      res.write(Buffer.concat([head, a]));
    }
    res.addTrailers({ 'grpc-status': String(typeof a === 'number' ? a : 0) });
    res.end();
  });
});
beforeAll(async () => {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  client = new Lightwalletd(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, { retryWaitsMs: [0, 0] });
});
beforeEach(() => void (asked = []));
afterAll(() => {
  client.close();
  server.close();
});

describe('direct server reads', () => {
  it('asks for a transaction by its id in internal byte order', async () => {
    answer = (_, m) => (m.toString('hex') === `1a20${INTERNAL}` ? field(2, 4_771_507n) : 5);
    expect(await client.txHeight(TXID)).toBe(4_771_507);
    expect(await client.txHeight(INTERNAL)).toBeNull();
    expect(asked).toEqual([{ method: 'GetTransaction', message: `1a20${INTERNAL}` }, { method: 'GetTransaction', message: `1a20${TXID}` }]);
    await expect(client.txHeight('ab')).rejects.toThrow('64 hex');
  });

  it.each([
    ['in the mempool', 0n, null], ['only on a fork', 0xffff_ffff_ffff_ffffn, null], ['just above any height', 0x1_0000_0000n, null], ['the highest height', 0xffff_ffffn, 0xffff_ffff],
  ] as const)('a transaction %s', async (_, height, result) => {
    answer = () => Buffer.concat([field(1, Buffer.from('raw')), field(2, height)]);
    expect(await client.txHeight(TXID)).toBe(result);
  });

  it('reads block hashes and the tip in display order, and refuses another block', async () => {
    const hash = Buffer.from(INTERNAL, 'hex');
    answer = () => Buffer.concat([field(2, 300n), field(3, hash)]);
    expect(await client.blockHash(300)).toBe(TXID);
    expect(asked[0]!.message).toBe('08ac02');
    await expect(client.blockHash(301)).rejects.toThrow('another block');
    answer = () => Buffer.concat([field(1, 300n), field(2, hash)]);
    expect(await client.latest()).toEqual({ height: 300, hash: TXID });
  });

  it('retries a server that is throttled or down, a few times, and nothing else', async () => {
    answer = () => (asked.length < 3 ? 8 : field(2, 7n));
    expect(await client.txHeight(TXID)).toBe(7);
    answer = () => 14;
    asked = [];
    await expect(client.txHeight(TXID)).rejects.toThrow(GrpcError);
    expect(asked).toHaveLength(3);
    answer = () => 13;
    asked = [];
    await expect(client.txHeight(TXID)).rejects.toThrow('status 13');
    expect(asked).toHaveLength(1);
  });

  it('leaves a connection that fell silent, and asks again over a new one', async () => {
    let made = 0;
    let silent = 0;
    const line = net.createServer((near) => {
      const number = ++made;
      const far = net.connect((server.address() as AddressInfo).port, '127.0.0.1');
      near.on('data', (d) => number > silent && far.write(d));
      far.on('data', (d) => number > silent && near.write(d));
      near.on('error', () => {}).on('close', () => far.destroy());
      far.on('error', () => {});
    });
    await new Promise<void>((r) => line.listen(0, '127.0.0.1', r));
    const over = new Lightwalletd(`http://127.0.0.1:${(line.address() as AddressInfo).port}`, { timeoutMs: 200, retryWaitsMs: [0] });
    answer = () => field(2, 7n);
    expect(await over.txHeight(TXID)).toBe(7);
    expect(await over.txHeight(TXID)).toBe(7);
    expect(made).toBe(1);
    silent = 1;
    expect(await over.txHeight(TXID)).toBe(7);
    expect(made).toBe(2);
    over.close();
    line.close();
  });
});
