// A local gRPC proxy in front of the real lightwalletd that can lose replies (review item R3).
// While `losing` is true, SendTransaction reaches the server, but the client gets a cut connection instead of the
// answer. GetTransaction answers "not found", because zingolib uses it to check whether a payment arrived after all.
// Between `down` and `up` nobody listens: connections are refused, as in an outage of the server.
import http2 from 'node:http2';
import type { AddressInfo } from 'node:net';

export interface LossyProxy {
  url: string;
  losing: boolean;
  /** Server answers to SendTransaction that the client never saw: gRPC status and the raw SendResponse in hex. */
  readonly lost: { status: string; body: string }[];
  down(): void;
  up(): Promise<void>;
  close(): void;
}

export async function lossyProxy(upstreamUrl: string): Promise<LossyProxy> {
  let upstream: http2.ClientHttp2Session | null = null;
  const connect = () => {
    if (!upstream || upstream.closed || upstream.destroyed) {
      upstream = http2.connect(upstreamUrl);
      upstream.on('error', () => {});
    }
    return upstream;
  };
  const sessions = new Set<http2.ServerHttp2Session>();
  const server = http2.createServer();
  server.on('session', (s) => {
    sessions.add(s);
    s.on('close', () => sessions.delete(s));
    s.on('error', () => {});
  });
  const proxy: LossyProxy = {
    url: '', losing: false, lost: [],
    down() {
      server.close();
      for (const s of sessions) s.destroy();
    },
    up: () => new Promise((r) => server.listen(Number(new URL(proxy.url).port), '127.0.0.1', r)),
    close() {
      proxy.down();
      upstream?.destroy();
    },
  };
  server.on('stream', (down, headers) => {
    down.on('error', () => {});
    const path = String(headers[':path']);
    const lose = proxy.losing && path.endsWith('/SendTransaction');
    if (proxy.losing && path.endsWith('/GetTransaction')) {
      down.respond({ ':status': 200, 'content-type': 'application/grpc', 'grpc-status': '5', 'grpc-message': 'not found' }, { endStream: true });
      return;
    }
    const up = connect().request({ ...headers, ':authority': new URL(upstreamUrl).host, ':scheme': 'https' });
    down.pipe(up);
    let trailers: http2.IncomingHttpHeaders = {};
    up.on('trailers', (t) => (trailers = t));
    up.on('error', () => down.destroy());
    if (lose) {
      const chunks: Buffer[] = [];
      up.on('data', (c: Buffer) => chunks.push(c));
      up.on('close', () => {
        proxy.lost.push({ status: String(trailers['grpc-status'] ?? '?'), body: Buffer.concat(chunks).subarray(5).toString('hex') });
        down.close(http2.constants.NGHTTP2_INTERNAL_ERROR);
      });
      return;
    }
    let answered = false;
    up.on('response', (h) => {
      answered = true;
      if (!down.destroyed) down.respond(h, { waitForTrailers: true });
    });
    down.on('wantTrailers', () => {
      try {
        down.sendTrailers(Object.fromEntries(Object.entries(trailers).filter(([k]) => !k.startsWith(':'))));
      } catch {
        // the client went away
      }
    });
    up.on('close', () => !answered && down.destroy());
    down.on('close', () => up.destroy());
    up.pipe(down);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  proxy.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return proxy;
}
