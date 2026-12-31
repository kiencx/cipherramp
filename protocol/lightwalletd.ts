// Direct reads from lightwalletd over gRPC, independent of the wallet library: path B of DESIGN 9.1.
// Only four small messages are needed, so they are encoded here instead of pulling in a gRPC stack.
// Node only: a browser cannot speak to lightwalletd (DESIGN-G2 6.1). It is an entry of its own, not part of index.ts.
import http2 from 'node:http2';

/** Path B of DESIGN 9.1. */
export interface ZcashServer {
  latest(): Promise<{ height: number; hash: string }>;
  /** Height the transaction is mined at in the best chain, or null: unknown, in the mempool, or on a fork. */
  txHeight(txid: string): Promise<number | null>;
  blockHash(height: number): Promise<string>;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const SERVICE = '/cash.z.wallet.sdk.rpc.CompactTxStreamer/';
const NOT_FOUND = 5;
const RESOURCE_EXHAUSTED = 8;
const UNAVAILABLE = 14;
/** Heights above any real one: lightwalletd uses 2^64-1 for a transaction that is only on a fork. */
const MAX_HEIGHT = 0xffff_ffffn;

export class GrpcError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(`grpc status ${code}: ${message}`);
    this.code = code;
  }
}

const varint = (value: number | bigint): Buffer => {
  const out: number[] = [];
  let n = BigInt(value);
  do {
    out.push(Number(n & 0x7fn) | (n > 0x7fn ? 0x80 : 0));
    n >>= 7n;
  } while (n > 0n);
  return Buffer.from(out);
};

/** Top-level fields of a protobuf message: varints as bigint, length-delimited ones as bytes. The last one wins. */
export function fields(buf: Buffer): Map<number, bigint | Buffer> {
  const out = new Map<number, bigint | Buffer>();
  let at = 0;
  const read = (): bigint => {
    let v = 0n;
    for (let shift = 0n; ; shift += 7n) {
      const b = buf[at++];
      if (b === undefined) throw new Error('truncated protobuf message');
      v |= BigInt(b & 0x7f) << shift;
      if (b < 0x80) return v;
    }
  };
  while (at < buf.length) {
    const tag = Number(read());
    const wire = tag & 7;
    if (wire === 0) out.set(tag >> 3, read());
    else if (wire === 2) {
      const len = Number(read());
      if (at + len > buf.length) throw new Error('truncated protobuf message');
      out.set(tag >> 3, buf.subarray(at, at + len));
      at += len;
    } else if (wire === 1) at += 8;
    else if (wire === 5) at += 4;
    else throw new Error(`unexpected protobuf wire type ${wire}`);
  }
  return out;
}

/** The protocol carries ids in internal byte order, the reverse of what explorers and the wallet print. */
export const reversed = (hexOrBytes: string | Buffer): Buffer => Buffer.from(typeof hexOrBytes === 'string' ? Buffer.from(hexOrBytes, 'hex') : hexOrBytes).reverse();
export const txFilter = (txid: string): Buffer => Buffer.concat([Buffer.from([0x1a, 32]), reversed(txid)]); // TxFilter.hash = 3

const uint = (m: Map<number, bigint | Buffer>, n: number): bigint => (typeof m.get(n) === 'bigint' ? (m.get(n) as bigint) : 0n);
const bytes = (m: Map<number, bigint | Buffer>, n: number): Buffer => (Buffer.isBuffer(m.get(n)) ? (m.get(n) as Buffer) : Buffer.alloc(0));

export interface LightdInfo {
  chain: string;
  branch: string;
  height: number;
}

export class Lightwalletd implements ZcashServer {
  readonly #url: string;
  readonly #timeoutMs: number;
  readonly #waits: number[];
  #session: http2.ClientHttp2Session | null = null;

  constructor(url: string, { timeoutMs = 10_000, retryWaitsMs = [1000, 3000, 8000] } = {}) {
    this.#url = url;
    this.#timeoutMs = timeoutMs;
    this.#waits = retryWaitsMs;
  }

  async latest(): Promise<{ height: number; hash: string }> {
    const m = await this.#call('GetLatestBlock', Buffer.alloc(0));
    return { height: Number(uint(m, 1)), hash: reversed(bytes(m, 2)).toString('hex') };
  }
  async txHeight(txid: string): Promise<number | null> {
    if (!/^[0-9a-f]{64}$/i.test(txid)) throw new Error('txid must be 64 hex characters');
    try {
      const h = uint(await this.#call('GetTransaction', txFilter(txid)), 2);
      return h === 0n || h > MAX_HEIGHT ? null : Number(h);
    } catch (e) {
      if (e instanceof GrpcError && e.code === NOT_FOUND) return null;
      throw e;
    }
  }
  /** The transaction itself, in hex. */
  async rawTx(txid: string): Promise<string> {
    if (!/^[0-9a-f]{64}$/i.test(txid)) throw new Error('txid must be 64 hex characters');
    return bytes(await this.#call('GetTransaction', txFilter(txid)), 1).toString('hex');
  }
  async blockHash(height: number): Promise<string> {
    const m = await this.#call('GetBlock', Buffer.concat([Buffer.from([0x08]), varint(height)]));
    if (Number(uint(m, 2)) !== height) throw new Error('the server answered with another block');
    return reversed(bytes(m, 3)).toString('hex');
  }
  async info(): Promise<LightdInfo> {
    const m = await this.#call('GetLightdInfo', Buffer.alloc(0));
    return { chain: bytes(m, 4).toString(), branch: bytes(m, 6).toString(), height: Number(uint(m, 7)) };
  }
  close(): void {
    this.#session?.destroy();
    this.#session = null;
  }

  async #call(method: string, message: Buffer): Promise<Map<number, bigint | Buffer>> {
    for (let attempt = 0; ; attempt++) {
      try {
        return fields(await this.#once(method, message));
      } catch (e) {
        const transient = !(e instanceof GrpcError) || e.code === RESOURCE_EXHAUSTED || e.code === UNAVAILABLE;
        const wait = this.#waits[attempt];
        if (!transient || wait === undefined) throw e;
        await sleep(wait);
      }
    }
  }

  #connect(): http2.ClientHttp2Session {
    if (this.#session && !this.#session.closed && !this.#session.destroyed) return this.#session;
    const s = http2.connect(this.#url);
    s.on('error', () => {}); // surfaces on the request
    s.on('goaway', () => this.#session === s && (this.#session = null));
    s.unref();
    return (this.#session = s);
  }

  #once(method: string, message: Buffer): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const session = this.#connect();
      const drop = (e: Error) => {
        if (this.#session === session) this.close();
        reject(e);
      };
      const req = session.request({ ':method': 'POST', ':path': SERVICE + method, 'content-type': 'application/grpc', te: 'trailers' });
      const timer = setTimeout(() => {
        req.close(http2.constants.NGHTTP2_CANCEL);
        drop(new Error(`${method}: no answer within ${this.#timeoutMs} ms`));
      }, this.#timeoutMs);
      const chunks: Buffer[] = [];
      let status: string | undefined;
      let note = '';
      const seen = (h: http2.IncomingHttpHeaders) => {
        if (h['grpc-status'] !== undefined) {
          status = String(h['grpc-status']);
          note = String(h['grpc-message'] ?? '');
          try {
            note = decodeURIComponent(note);
          } catch {
            // a server or proxy that does not encode it: take it as it is
          }
        }
      };
      req.on('response', (h) => {
        if (h[':status'] !== 200) status = String(h[':status'] === 429 ? RESOURCE_EXHAUSTED : UNAVAILABLE);
        seen(h);
      });
      req.on('trailers', seen);
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('error', (e) => {
        clearTimeout(timer);
        drop(e);
      });
      req.on('close', () => {
        clearTimeout(timer);
        const body = Buffer.concat(chunks);
        if (status === undefined) drop(new Error(`${method}: the connection ended without an answer`));
        else if (status !== '0') reject(new GrpcError(Number(status), note.slice(0, 200)));
        else if (body.length < 5 || body[0] !== 0 || body.readUInt32BE(1) !== body.length - 5) reject(new Error(`${method}: malformed answer`));
        else resolve(body.subarray(5));
      });
      req.end(Buffer.concat([Buffer.from([0]), Buffer.from(Uint32Array.of(message.length).buffer).swap32(), message]));
    });
  }
}
