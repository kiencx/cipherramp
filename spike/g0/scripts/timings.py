#!/usr/bin/env python3
"""Timing tables from the recorded runs.  python3 -I timings.py <results-dir>"""
import json, pathlib, statistics as st, sys

R = pathlib.Path(sys.argv[1])
load = lambda n: json.load(open(R / n))

def table(rows):
    out = {}
    for k in rows[0]:
        v = [r[k] for r in rows if isinstance(r[k], (int, float)) and k not in ("height", "retries", "sent_utc_ms")]
        if v:
            out[k] = {"n": len(v), "median_s": round(st.median(v), 1), "worst_s": round(max(v), 1), "best_s": round(min(v), 1)}
    return out

def rows_for(sent, seen, header):
    """`seen` maps txid to {mempool_ms, conf1_ms, conf3_ms, height}."""
    rows = []
    for p in sent:
        w = seen[p["txid"]]
        s = lambda ms: None if ms is None else round((ms - p["sent_ms"]) / 1000, 1)
        rows.append({
            "txid": p["txid"], "height": w["height"], "retries": len(p["failures"]),
            "sent_utc_ms": p["sent_ms"],
            "queue_wait": round((p["sent_ms"] - p["requested_ms"]) / 1000, 1),
            "build_and_broadcast": round(p["total_ms"] / 1000, 1),
            "sent_to_mempool_seen": s(w.get("mempool_ms")),
            "sent_to_block_header_time": round(header[p["txid"]] - p["sent_ms"] / 1000, 1) if p["txid"] in header else None,
            "sent_to_1_conf": s(w["conf1_ms"]), "sent_to_3_conf": s(w["conf3_ms"]),
        })
    return rows

out = {}
header = {r["txid"]: r["header_time"] for r in load("direct-read.json")["rows"]}
watch = {p["txid"]: p for p in load("runA-watch.json")["payments"]}
rows = rows_for(load("runA-sent.json")["payments"], watch, header)
out["runA_one_note"] = {"summary": table(rows), "rows": rows}

# Run B: the watcher was killed twice on purpose; take the earliest report from any of its three processes.
seen = {}
for n in (1, 2, 3):
    for line in open(R / f"runB-watch-raw-{n}.jsonl"):
        e = json.loads(line)
        if e["ev"] == "tx" and any(x["scope"] == "external" for x in e["tx"]["received"]):
            w = seen.setdefault(e["tx"]["txid"], {})
            if e["tx"]["status"] == "mempool": w.setdefault("mempool_ms", e["t"])
            if e["tx"]["status"] == "confirmed": w["height"] = e["tx"]["height"]; w.setdefault("conf1_ms", e["t"])
        if e["ev"] == "height":
            for w in seen.values():
                if "height" in w and e["height"] >= w["height"] + 2: w.setdefault("conf3_ms", e["t"])
b = load("runB-sent.json")
rows = rows_for(b["payments"], seen, {})
out["runB_split_notes"] = {"note": "mempool and 1-confirmation times include 45 s of deliberate watcher downtime",
    "burst_s": round((b["payments"][-1]["sent_ms"] - b["payments"][0]["requested_ms"]) / 1000, 1),
    "split_sent_to_confirmed_s": round((b["split"]["confirmed_ms"] - b["split"]["sent_ms"]) / 1000, 1), "summary": table(rows), "rows": rows}
json.dump(out, open(R / "timings.json", "w"), indent=2)
for k, v in out.items():
    print(k, {a: c for a, c in v.items() if a not in ("rows", "summary")})
    for m, x in v["summary"].items(): print("  ", m, x)
