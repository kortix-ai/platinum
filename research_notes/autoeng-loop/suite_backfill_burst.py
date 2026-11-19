#!/usr/bin/env python3
"""One-off: give every past burst4 run in the suite ledger the burst_mean_p50
statistic suite.py now uses, rebuilt from the twin's own [perf] lines.

Burst membership is recovered from when each create's materialize line was
logged (a burst's four creates start within a second; bursts are 30 s apart).
A run is only rewritten if the rebuilt totals equal the ledger's recorded
samples exactly — otherwise it is left alone and reported.

  python3 suite_backfill_burst.py /var/lib/bench-suite/suite.jsonl [--write]
"""
import datetime
import json
import os
import re
import statistics
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import twin  # noqa: E402


def utc(ts):
    return datetime.datetime.fromtimestamp(ts, datetime.timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")


def rebuild(run):
    s = run["scenarios"]["burst4"]
    t0 = run["ts"] + run["scenarios"]["solo"]["wall_s"] - 5
    t1 = t0 + s["wall_s"] + 15
    out = twin.ssh("epyc", f"sudo -n journalctl -u platinum-host-agent --since '{utc(t0)}' --until '{utc(t1)}' "
                           "--no-pager -o short-unix | grep -F '[perf]' | grep -E 'materialize=|total='")
    start, total = {}, {}
    for line in out.splitlines():
        m = re.search(r"\[perf\] (sbx_\w+) ", line)
        if not m:
            continue
        sid, ts = m.group(1), float(line.split()[0])
        if "materialize=" in line:
            start.setdefault(sid, ts)
        mt = re.search(r" total=(\d+)ms", line)
        if mt:
            total[sid] = int(mt.group(1))  # a retried boot logs again; the last one counts
    clusters, last = [], None
    for sid, ts in sorted(start.items(), key=lambda kv: kv[1]):
        if last is None or ts - last > 10:
            clusters.append([])
        clusters[-1].append(sid)
        last = ts
    bursts = [c for c in clusters if len(c) == 4][:3]
    got = sorted(total[sid] for c in bursts for sid in c if sid in total)
    if got != sorted(s.get("samples", [])):
        return None, f"mismatch: rebuilt {got} vs ledger {sorted(s.get('samples', []))}"
    means = [statistics.mean(total[sid] for sid in c) for c in bursts]
    return round(statistics.median(means), 1), [round(x) for x in means]


def main():
    path, write = sys.argv[1], "--write" in sys.argv
    rows = [json.loads(line) for line in open(path)]
    changed = 0
    for r in rows:
        s = r.get("scenarios", {}).get("burst4")
        if not s or "stat" in s or "error" in s or "solo" not in r.get("scenarios", {}):
            continue
        val, detail = rebuild(r)
        print(utc(r["ts"]), "burst_mean_p50", val, detail)
        if val is not None:
            s["stat"] = {"name": "burst_mean_p50", "value": val, "backfilled": True}
            changed += 1
    if write and changed:
        tmp = path + ".tmp"
        with open(tmp, "w") as f:
            f.writelines(json.dumps(r) + "\n" for r in rows)
        os.replace(tmp, path)
    print(f"{changed} run(s) {'rewritten' if write else 'would be rewritten'}")


if __name__ == "__main__":
    main()
