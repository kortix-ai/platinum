"""Summarize bench JSONL files: one row per (mode, site, prefer, stt/clip)."""
import json
import statistics as st
import sys
from collections import defaultdict

rows = defaultdict(list)
for path in sys.argv[1:]:
    for line in open(path):
        r = json.loads(line)
        model = r.get("stt") if r.get("prefer") == "audio" and r.get("stt") != "none" else ("clip" if r.get("clip") else "-")
        rows[(path.rsplit("/", 1)[-1], r["mode"], r["site"], r.get("prefer"), model)].append(r)
print("| file | mode | site | path | model | n | solved | rate-limited | median s (solved) | median rounds (solved) | solver CPU s (median) | solver peak RSS MB (max) | browser peak RSS MB (max) |")
print("|---|---|---|---|---|---|---|---|---|---|---|---|---|")
for k, rs in sorted(rows.items()):
    ok = [r for r in rs if r.get("solved")]
    med = lambda xs: round(st.median(xs), 1) if xs else "-"
    print("| " + " | ".join(map(str, [*k, len(rs), len(ok), sum(r.get("how") == "rate-limited" for r in rs),
          med([r["seconds"] for r in ok]), med([r["rounds"] for r in ok]),
          med([r["solver_cpu_s"] for r in rs if "solver_cpu_s" in r]),
          max([r.get("solver_peak_rss_mb", 0) for r in rs]), max([r.get("browser_peak_rss_mb", 0) for r in rs])])) + " |")
