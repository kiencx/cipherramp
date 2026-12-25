// Local gRPC proxy in front of the real lightwalletd, for the failure study. Plain HTTP/2 on 127.0.0.1.
//   node fault-proxy.mjs [port]      then LIGHTWALLETD=http://127.0.0.1:<port>
// stdin commands:  ok | throttle (every call answers RESOURCE_EXHAUSTED) | drop (cut connections, refuse new ones)
import http2 from 'node:http2';
import { createInterface } from 'node:readline';

const port = Number(process.argv[2] ?? 9067);
const UPSTREAM = process.env.UPSTREAM ?? 'https://testnet.zec.rocks:443';
let mode = 'ok';
let upstream;
const sessions = new Set();
const counts = { forwarded: 0, throttled: 0 };

function connect() {
  if (!upstream || upstream.closed || upstream.destroyed) {
    upstream = http2.connect(UPSTREAM);
    upstream.on('error', () => {});
  }
  return upstream;
}

const server = http2.createServer();
server.on('session', (s) => {
  if (mode === 'drop') return s.destroy();
  sessions.add(s);
  s.on('close', () => sessions.delete(s));
  s.on('error', () => {});
});
server.on('stream', (down, headers) => {
  down.on('error', () => {});
  if (mode === 'throttle') {
    counts.throttled++;
    // A trailers-only gRPC answer: status 8 is RESOURCE_EXHAUSTED.
    down.respond({ ':status': 200, 'content-type': 'application/grpc', 'grpc-status': '8', 'grpc-message': 'throttled by test' }, { endStream: true });
    return;
  }
  counts.forwarded++;
  const out = { ...headers, ':authority': new URL(UPSTREAM).host, ':scheme': 'https' };
  const up = connect().request(out);
  down.pipe(up);
  let head;
  up.on('response', (h) => {
    head = h;
    if (!down.destroyed) down.respond(h, { waitForTrailers: true });
  });
  let trailers = {};
  up.on('trailers', (t) => (trailers = t));
  down.on('wantTrailers', () => {
    const clean = Object.fromEntries(Object.entries(trailers).filter(([k]) => !k.startsWith(':')));
    try { down.sendTrailers(clean); } catch { /* the client went away */ }
  });
  up.on('error', () => down.destroy());
  up.on('close', () => { if (!head) down.destroy(); });
  down.on('close', () => up.destroy());
  up.pipe(down);
});
server.listen(port, '127.0.0.1', () => console.log(`listening on ${port}`));
createInterface({ input: process.stdin }).on('line', (line) => {
  mode = line.trim();
  if (mode === 'drop') for (const s of sessions) s.destroy();
  console.log(JSON.stringify({ t: Date.now(), mode, counts }));
});
