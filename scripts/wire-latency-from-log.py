#!/usr/bin/env python3
"""Derive per-model WIRE latency from the proxy debug log.

Pairs `WS send` (clientCorrelationId, timestamp) with `WS recv` frames carrying the
same `requestId`, so the governor's queue wait is excluded: wire = first_recv - send.
Attribution is by the block windows printed by scripts/proxy-wire-latency.mjs.

Usage:
  python3 scripts/wire-latency-from-log.py <logfile> <startISO> <endISO> [label] ...
  (repeat start/end/label triplets for several blocks)
"""
import json
import re
import sys
from datetime import datetime, timezone

SEND_RE = re.compile(r'^\[([0-9T:.\-]+)Z\].*WS send:.*"clientCorrelationId":"([0-9a-f\-]+)"')
RECV_RE = re.compile(r'^\[([0-9T:.\-]+)Z\].*WS recv:.*"requestId":"([0-9a-f\-]+)"')


def ts(s):
    s = s.replace("Z", "+00:00")
    if "+" not in s[10:]:
        s += "+00:00"
    return datetime.fromisoformat(s)


def parse(path):
    sends, recvs = [], []
    with open(path, "r", errors="ignore") as f:
        for line in f:
            m = SEND_RE.match(line)
            if m:
                sends.append((ts(m.group(1)), m.group(2)))
                continue
            m = RECV_RE.match(line)
            if m:
                recvs.append((ts(m.group(1)), m.group(2)))
    return sends, recvs


def main():
    if len(sys.argv) < 5:
        print(__doc__)
        sys.exit(2)
    logfile = sys.argv[1]
    specs = []
    rest = sys.argv[2:]
    for i in range(0, len(rest) - 2, 3):
        specs.append((rest[i], rest[i + 1], rest[i + 2]))
    if not specs:
        specs.append((rest[0], rest[1], "all"))

    sends, recvs = parse(logfile)
    by_id = {}
    for t, rid in recvs:
        d = by_id.setdefault(rid, {"first": None, "last": None, "n": 0})
        if d["first"] is None or t < d["first"]:
            d["first"] = t
        if d["last"] is None or t > d["last"]:
            d["last"] = t
        d["n"] += 1

    report = {}
    for start, end, label in specs:
        s, e = ts(start), ts(end)
        rows = []
        for t, cid in sends:
            if not (s <= t <= e):
                continue
            d = by_id.get(cid)
            if not d or d["first"] is None:
                continue
            rows.append({
                "cid": cid,
                "wireFirstMs": int((d["first"] - t).total_seconds() * 1000),
                "wireLastMs": int((d["last"] - t).total_seconds() * 1000),
                "frames": d["n"],
            })
        report[label] = rows

    out = {}
    for label, rows in report.items():
        wf = sorted(r["wireFirstMs"] for r in rows)
        wl = sorted(r["wireLastMs"] for r in rows)
        def q(xs, p):
            return xs[min(len(xs) - 1, int(len(xs) * p))] if xs else None
        out[label] = {
            "turns": len(rows),
            "first_token_ms": {"min": wf[0] if wf else None, "median": q(wf, 0.5), "p95": q(wf, 0.95), "max": wf[-1] if wf else None},
            "complete_ms": {"min": wl[0] if wl else None, "median": q(wl, 0.5), "p95": q(wl, 0.95), "max": wl[-1] if wl else None},
            "rows": rows,
        }
    print(json.dumps(out, indent=2))


if __name__ == "__main__":
    main()
