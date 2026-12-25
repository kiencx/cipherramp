#!/usr/bin/env python3
"""Reads each payment straight from lightwalletd and compares it with the wallet's own height and block hash.

  python3 -I direct-read.py <sent.json> <wallet-snapshot.json> <out.json>
"""
import importlib.util, json, pathlib, re, sys, time

spec = importlib.util.spec_from_file_location("probe", pathlib.Path(__file__).with_name("tip-probe.py"))
probe = importlib.util.module_from_spec(spec); spec.loader.exec_module(probe)
stats = {"requests": 0, "throttled": 0, "other_errors": 0, "latency_s": []}

def call(method, msg):
    for wait in (0, 2, 5, 15):
        time.sleep(wait)
        stats["requests"] += 1
        try:
            got, dt = probe.call(method, msg)
            stats["latency_s"].append(dt)
            return got, None
        except RuntimeError as e:
            text = str(e).lower()
            code = re.search(r"grpc-status: (\d+)(?: grpc-message: (.{0,80}))?", text)
            if (code and code[1] == "8") or " 429" in text:
                stats["throttled"] += 1; continue
            if code:
                return None, "grpc-status %s: %s" % (code[1], code[2])   # an answer: the server does not have it
            stats["other_errors"] += 1
    return None, "gave up"

tx_filter = lambda raw: b"\x1a" + probe.varint(len(raw)) + raw      # TxFilter.hash is field 3
wallet = {t["txid"]: t for t in json.load(open(sys.argv[2]))["transactions"]}
rows = []
for p in json.load(open(sys.argv[1]))["payments"]:
    shown = bytes.fromhex(p["txid"])
    tx, err = call("GetTransaction", tx_filter(shown[::-1]))
    _, as_shown = call("GetTransaction", tx_filter(shown))
    row = {"txid": p["txid"], "reversed_order_found": tx is not None, "display_order_answer": as_shown or "FOUND", "error": err}
    if tx:
        h = tx[2]
        blk, _ = call("GetBlock", b"\x08" + probe.varint(h))
        w = wallet[p["txid"]]
        row.update(server_height=h, wallet_height=w["height"], block_hash=blk[3][::-1].hex(), wallet_block_hash=w["block_hash"], header_time=blk[5])
        row["height_equal"] = h == w["height"]
        row["hash_equal"] = None if w["block_hash"] is None else row["block_hash"] == w["block_hash"]
    rows.append(row)
lat = sorted(stats.pop("latency_s"))
out = {"rows": rows, **stats, "median_latency_s": round(lat[len(lat) // 2], 2), "max_latency_s": round(lat[-1], 2),
       "all_equal": all(r.get("height_equal") and r.get("hash_equal") for r in rows)}
json.dump(out, open(sys.argv[3], "w"), indent=2)
print(json.dumps({k: v for k, v in out.items() if k != "rows"}), "\n" + "\n".join(json.dumps(r) for r in rows[:2]))
