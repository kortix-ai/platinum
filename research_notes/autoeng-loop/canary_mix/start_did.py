#!/usr/bin/env python3
"""DiD on what a user waits for when a stopped sandbox starts: host_commands sandbox.start, picked->finished
(host work incl. any fetch) and created->finished (incl. queueing), from starts48.txt
(ip|created_epoch|host_ms|user_ms|resumedFrom). Same estimator as prod_effect.py: host-hour cell
medians of log(ms), cluster bootstrap over host-days. Also the local/fetched mix and per-kind medians."""
import math
import random
import statistics
import sys
from datetime import datetime, timezone

TREATED = {"51.158.248.122"}
rows = []
for line in open(sys.argv[1]):
    p = line.strip().split("|")
    if len(p) != 5:
        continue
    rows.append((p[0], int(p[1]), int(p[2]), int(p[3]), p[4]))


def ts(s):
    return datetime.strptime(s, "%Y-%m-%d %H:%M").replace(tzinfo=timezone.utc).timestamp()


def did(cells):
    def arm(tr, after):
        v = [m for (ip, _, _, a), m in cells.items() if (ip in TREATED) == tr and a == after]
        return statistics.median(v) if v else None
    p = [arm(True, True), arm(True, False), arm(False, True), arm(False, False)]
    return None if None in p else (p[0] - p[1]) - (p[2] - p[3])


def run(label, b0, b1, a0, a1, col, kind=None):
    cells = {}
    for ip, t, hms, ums, k in rows:
        if kind and k != kind:
            continue
        v = hms if col == "host" else ums
        if v <= 0:
            continue
        if b0 <= t < b1:
            after = False
        elif a0 <= t < a1:
            after = True
        else:
            continue
        d = datetime.fromtimestamp(t, timezone.utc)
        cells.setdefault((ip, d.date().isoformat(), d.hour, after), []).append(math.log(v))
    meds = {k: statistics.median(v) for k, v in cells.items() if len(v) >= 3}
    est = did(meds)
    groups = {}
    for k, m in meds.items():
        groups.setdefault((k[0], k[1]), []).append((k, m))
    keys = list(groups)
    rnd = random.Random(15)
    draws = []
    for _ in range(2000):
        s = {}
        for i, g in enumerate(rnd.choice(keys) for _ in keys):
            for (ip, day, hour, after), m in groups[g]:
                s[(ip, f"{day}#{i}", hour, after)] = m
        x = did(s)
        if x is not None:
            draws.append(x)
    draws.sort()
    pct = lambda x: 100 * (math.exp(x) - 1)
    lo, hi = draws[int(.025 * len(draws))], draws[int(.975 * len(draws)) - 1]
    print(f"  {label:<44} {col:<4} {kind or 'all':<8} DiD {pct(est):+6.1f}%  CI {pct(lo):+6.1f} .. {pct(hi):+6.1f}  cells {len(meds)}")


def mix(b0, b1, a0, a1):
    for w, (s, e) in (("before", (b0, b1)), ("after", (a0, a1))):
        out = []
        for host in sorted({r[0] for r in rows}):
            v = [r for r in rows if r[0] == host and s <= r[1] < e]
            loc = [r for r in v if r[4] == "local"]
            fet = [r for r in v if r[4] == "fetched"]
            med = lambda x: int(statistics.median(r[2] for r in x)) if x else None
            out.append(f"{host[-3:]}: n={len(v)} local={len(loc) / max(1, len(v)):.0%} p50 all/local/fetched="
                       f"{med(v)}/{med(loc)}/{med(fet)}")
        print(f"  {w}: " + " | ".join(out))


for name, (b0, b1) in (("train 3 vs train 1+2", ("2026-10-16 00:17", "2026-10-17 00:17")),
                       ("e4ebc8cd8 vs fleet build", ("2026-10-15 02:54", "2026-10-16 02:54"))):
    B0, B1, A0, A1 = ts(b0), ts(b1), ts("2026-10-17 00:17"), ts("2026-10-18 00:17")
    print(f"== {name}: before {b0} .. {b1}, after 2026-10-17 00:17 .. 2026-10-18 00:17")
    for col in ("host", "user"):
        for kind in (None, "local", "fetched"):
            run(name, B0, B1, A0, A1, col, kind)
    mix(B0, B1, A0, A1)
