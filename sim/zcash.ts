// A made-up Zcash network for `pnpm local --chain sim`: blocks at a fixed pace, shielded payments as plain records.
// It answers the four calls of lightwalletd that this project uses (protocol/lightwalletd.ts), and on a second port
// serves the stand-in wallets (sim/zwallet.ts) and whoever plays the visitor's own Zcash wallet (`POST /pay`).
// Nothing here is cryptography, and nothing here is evidence about Zcash.
import { createHash, randomBytes } from 'node:crypto';
import { createServer as http1, type IncomingMessage } from 'node:http';
import http2 from 'node:http2';
import type { AddressInfo, Server } from 'node:net';
import { fields, reversed } from '../protocol/lightwalletd.ts';
import type { WalletTx } from '../services/src/zcash/types.ts';

const FEE = 2_000;
const EXPIRES_AFTER = 40;
interface Output {
  to: string;
  zat: number;
  memo: string | null;
  spentBy: string | null;
}
interface Tx {
  txid: string;
  /** Null: a wallet that is none of ours. */
  from: string | null;
  outputs: Output[];
  /** `calculated`: signed and not sent. */
  state: 'calculated' | 'mempool' | 'confirmed';
  height: number;
  expiry: number;
}
export class Refused extends Error {}

export class FakeZcashNetwork {
  tip = 4_800_000;
  readonly #seed = randomBytes(16).toString('hex');
  readonly #txs = new Map<string, Tx>();

  hash = (height: number): string => createHash('sha256').update(`${this.#seed}/${height}`).digest('hex');
  /** A new block with everything that was sent. */
  mine(): void {
    this.tip++;
    for (const t of this.#txs.values()) if (t.state === 'mempool') Object.assign(t, { state: 'confirmed', height: this.tip });
  }
  minedAt = (txid: string): number | null => {
    const t = this.#txs.get(txid);
    return t?.state === 'confirmed' ? t.height : null;
  };
  #add(from: string | null, state: Tx['state'], outputs: Omit<Output, 'spentBy'>[]): Tx {
    const t: Tx = { txid: randomBytes(32).toString('hex'), from, state, height: this.tip, expiry: this.tip + EXPIRES_AFTER, outputs: outputs.map((o) => ({ ...o, spentBy: null })) };
    this.#txs.set(t.txid, t);
    return t;
  }
  /** Notes a wallet has from the start. */
  fund(to: string, notes: readonly number[]): void {
    this.#add(null, 'confirmed', notes.map((zat) => ({ to, zat, memo: null })));
  }
  /** A payment from a wallet that is none of ours, sent at once. */
  pay(to: string, zat: number, memo: string): string {
    return this.#add(null, 'mempool', [{ to, zat, memo }]).txid;
  }

  #free(o: Output): boolean {
    const by = o.spentBy === null ? undefined : this.#txs.get(o.spentBy);
    return !by || (by.state === 'calculated' && this.tip > by.expiry);
  }
  #notes = (owner: string) => [...this.#txs.values()].filter((t) => t.state === 'confirmed').flatMap((t) => t.outputs).filter((o) => o.to === owner && this.#free(o));
  spendable = (owner: string): number => this.#notes(owner).reduce((n, o) => n + o.zat, 0);
  /** Signs: from the smallest note that is enough, or from all of them. */
  build(from: string, outputs: { to: string; zat: number; memo?: string | null }[]): { txid: string; expiry_height: number } {
    const want = outputs.reduce((n, o) => n + o.zat, FEE);
    const notes = this.#notes(from).sort((a, b) => a.zat - b.zat);
    const one = notes.find((o) => o.zat >= want);
    const used = one ? [one] : notes;
    const have = used.reduce((n, o) => n + o.zat, 0);
    if (have < want) throw new Refused('Insufficient balance');
    const change = have > want ? [{ to: from, zat: have - want, memo: null }] : [];
    const t = this.#add(from, 'calculated', [...outputs.map((o) => ({ to: o.to, zat: o.zat, memo: o.memo ?? null })), ...change]);
    for (const o of used) o.spentBy = t.txid;
    return { txid: t.txid, expiry_height: t.expiry };
  }
  broadcast(txid: string): void {
    const t = this.#txs.get(txid);
    if (t?.state !== 'calculated' || this.tip >= t.expiry) throw new Refused('this transaction cannot be sent');
    t.state = 'mempool';
  }

  /** What the wallet of one address knows, in the form `zwallet` prints it. */
  seenBy(address: string): WalletTx[] {
    return [...this.#txs.values()].filter((t) => t.from === address || (t.state !== 'calculated' && t.outputs.some((o) => o.to === address))).map((t) => {
      const mined = t.state === 'confirmed';
      const all = t.outputs.map((o, index) => ({ ...o, index }));
      return {
        txid: t.txid, status: t.state, height: mined ? t.height : this.tip + 1, block_hash: mined ? this.hash(t.height) : null, expiry_height: t.expiry,
        kind: t.from === address ? 'sent' : 'received', fee: t.from === address ? FEE : null,
        received: all.filter((o) => o.to === address).map((o) => ({
          pool: 'ironwood', index: o.index, zat: o.zat, memo: o.memo, spend: this.#free(o) ? 'unspent' : 'spent', scope: t.from === address ? 'internal' : 'external',
        })),
        sent: t.from === address ? all.filter((o) => o.to !== address).map(({ index, zat, memo, to }) => ({ pool: 'ironwood', index, zat, memo, to })) : [],
      };
    });
  }
}

const varint = (value: number): Buffer => {
  const out: number[] = [];
  for (let n = value; ; n = Math.floor(n / 128)) {
    out.push((n % 128) | (n > 127 ? 128 : 0));
    if (n <= 127) return Buffer.from(out);
  }
};
const number = (field: number, v: number) => Buffer.concat([varint(field * 8), varint(v)]);
const bytes = (field: number, v: Buffer | string) => Buffer.concat([varint(field * 8 + 2), varint(Buffer.byteLength(v)), Buffer.from(v)]);
/** The answer to one call, or null for "not found". */
function lightwalletd(z: FakeZcashNetwork, method: string, message: Buffer): Buffer | null {
  const m = fields(message);
  if (method === 'GetLatestBlock') return Buffer.concat([number(1, z.tip), bytes(2, reversed(z.hash(z.tip)))]);
  if (method === 'GetLightdInfo') return Buffer.concat([bytes(4, 'test'), bytes(6, 'simulated'), number(7, z.tip)]);
  if (method === 'GetBlock') {
    const h = Number(m.get(1));
    return h > z.tip ? null : Buffer.concat([number(2, h), bytes(3, reversed(z.hash(h)))]);
  }
  if (method === 'GetTransaction') {
    const at = z.minedAt(reversed(m.get(3) as Buffer).toString('hex'));
    return at === null ? null : number(2, at);
  }
  return null;
}

const read = async (req: IncomingMessage) => {
  const parts: Buffer[] = [];
  for await (const c of req) parts.push(c as Buffer);
  return JSON.parse(Buffer.concat(parts).toString() || '{}') as Record<string, unknown>;
};
const listen = async (s: Server) => {
  await new Promise<void>((resolve, reject) => s.once('error', reject).listen(0, '127.0.0.1', () => resolve()));
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
};

export interface ZcashStandIn {
  network: FakeZcashNetwork;
  /** In the place of https://testnet.zec.rocks:443. */
  lightwalletd: string;
  /** For the stand-in wallets, and `POST /pay {"zat", "memo"}` for a payment to the desk. */
  control: string;
  stop(): void;
}
export async function startZcashStandIn(desk: string, blockMs: number): Promise<ZcashStandIn> {
  const network = new FakeZcashNetwork();
  const grpc = http2.createServer();
  const sessions = new Set<http2.ServerHttp2Session>();
  grpc.on('session', (s) => {
    sessions.add(s);
    s.once('close', () => sessions.delete(s));
  });
  grpc.on('stream', (stream, headers) => {
    const parts: Buffer[] = [];
    stream.on('error', () => {});
    stream.on('data', (c: Buffer) => parts.push(c));
    stream.on('end', () => {
      if (stream.destroyed) return; // whoever asked was killed meanwhile
      const answer = lightwalletd(network, String(headers[':path']).split('/').at(-1)!, Buffer.concat(parts).subarray(5));
      const type = { ':status': 200, 'content-type': 'application/grpc' };
      if (!answer) return stream.respond({ ...type, 'grpc-status': '5', 'grpc-message': 'not found' }, { endStream: true });
      stream.respond(type, { waitForTrailers: true });
      stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
      const head = Buffer.alloc(5);
      head.writeUInt32BE(answer.length, 1);
      stream.end(Buffer.concat([head, answer]));
    });
  });
  const control = http1((req, res) => {
    const answer = (status: number, body: unknown) => void res.writeHead(status, { 'content-type': 'application/json' }).end(`${JSON.stringify(body)}\n`);
    void (async () => {
      const url = new URL(req.url!, 'http://x');
      const b = req.method === 'POST' ? await read(req) : {};
      const at = `${req.method} ${url.pathname}`;
      if (at === 'GET /wallet') return answer(200, { height: network.tip, transactions: network.seenBy(url.searchParams.get('address')!), spendable: network.spendable(url.searchParams.get('address')!) });
      if (at === 'POST /build') return answer(200, network.build(b.from as string, b.outputs as never));
      if (at === 'POST /broadcast') return answer(200, (network.broadcast(b.txid as string), {}));
      if (at === 'POST /pay') {
        if (!Number.isSafeInteger(b.zat) || (b.zat as number) <= 0 || typeof b.memo !== 'string') return answer(400, { error: 'zat must be a whole number and memo a text' });
        return answer(200, { txid: network.pay(desk, b.zat as number, b.memo) });
      }
      return answer(404, { error: 'not found' });
    })().catch((e: Error) => answer(e instanceof Refused ? 409 : 400, { error: e.message }));
  });
  const urls = [await listen(grpc), await listen(control)] as const;
  const blocks = setInterval(() => network.mine(), blockMs);
  return {
    network, lightwalletd: urls[0], control: urls[1],
    stop() {
      clearInterval(blocks);
      for (const s of sessions) s.destroy();
      grpc.close();
      control.closeAllConnections();
      control.close();
    },
  };
}
