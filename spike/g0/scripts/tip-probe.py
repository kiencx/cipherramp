#!/usr/bin/env python3
"""Polls a lightwalletd tip and prints when each new height first becomes visible, with latency and errors.

  python3 -I tip-probe.py [seconds]     read-only, one request every 2 s, needs curl with HTTP/2
"""
import json, os, struct, subprocess, sys, time

SVC = os.environ.get("LIGHTWALLETD", "https://testnet.zec.rocks:443").rstrip("/") + "/cash.z.wallet.sdk.rpc.CompactTxStreamer/"

def varint(n):
    out = b""
    while True:
        b, n = n & 0x7F, n >> 7
        out += bytes([b | (0x80 if n else 0)])
        if not n:
            return out

def read_varint(buf, i):
    r = s = 0
    while True:
        b = buf[i]; i += 1
        r |= (b & 0x7F) << s; s += 7
        if not b & 0x80:
            return r, i

def fields(buf):
    i, out = 0, {}
    while i < len(buf):
        key, i = read_varint(buf, i)
        if key & 7 == 0:
            v, i = read_varint(buf, i)
        elif key & 7 == 2:
            n, i = read_varint(buf, i); v = buf[i:i + n]; i += n
        else:
            raise ValueError("unexpected wire type")
        out[key >> 3] = v
    return out

def call(method, msg):
    body = b"\x00" + struct.pack(">I", len(msg)) + msg
    t = time.time()
    p = subprocess.run(["curl", "-s", "-m", "20", "--http2", "-X", "POST", SVC + method, "-H", "content-type: application/grpc",
                        "-H", "te: trailers", "--data-binary", "@-", "-D", "/dev/stderr"], input=body, capture_output=True)
    head = p.stderr.decode(errors="replace")
    if len(p.stdout) < 5:
        raise RuntimeError("curl %d: %s" % (p.returncode, " ".join(head.split())[:900]))
    n = struct.unpack(">I", p.stdout[1:5])[0]
    return fields(p.stdout[5:5 + n]), time.time() - t

if __name__ == "__main__":
    SECONDS = int(sys.argv[1]) if len(sys.argv) > 1 else 120
    end, last, lat, errors = time.time() + SECONDS, None, [], 0
    while time.time() < end:
        try:
            tip, dt = call("GetLatestBlock", b"")
            lat.append(dt)
            h = tip[1]
            if h != last:
                seen = time.time()
                blk, _ = call("GetBlock", b"\x08" + varint(h))
                print(json.dumps({"height": h, "header_time": blk[5], "seen": round(seen, 1), "lag_s": round(seen - blk[5], 1)}), flush=True)
                last = h
        except Exception as e:
            errors += 1
            print(json.dumps({"error": str(e), "t": round(time.time(), 1)}), flush=True)
        time.sleep(2)
    lat.sort()
    print(json.dumps({"requests": len(lat), "errors": errors, "median_s": round(lat[len(lat) // 2], 2), "max_s": round(lat[-1], 2)}))
