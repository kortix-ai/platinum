#!/usr/bin/env python3
"""A control-plane change's effect on PROD, read-only: before vs after on matched hours.

prod_effect.py measures host-agent changes as a difference-in-differences against
untouched control hosts. A control-plane deploy changes every request at once, so
there is no control group; the next best design compares the same hours of day
before and after the deploy (daily load cycles cancel), with a bootstrap over hours.

Metrics:
  start503       share of POST /v1/sandboxes/<id>/start answered 503 (CP journal)   #1596
  create_pickup  host_commands picked_at - created_at for op=sandbox.create (DB)    #1598

  python3 prod_cp_metric.py --metric start503 --at "2026-10-16 01:10" --hours 6
  python3 prod_cp_metric.py --metric create_pickup --at "..." --hours 24
"""
from __future__ import annotations

import argparse
import datetime as dt
import os
import random
import statistics
import subprocess

KEY = os.path.expanduser("~/.ssh/platinum_prod_ed25519")
CP = "ubuntu@51.158.243.127"


def ssh(cmd, stdin=None, timeout=900):
    return subprocess.run(["ssh", "-i", KEY, "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", CP, cmd],
                          input=stdin, capture_output=True, text=True, timeout=timeout).stdout


def start503(since, until):
    """{hour: (n503, n)} from the CP journal's [req] lines."""
    cmd = (f"sudo -n nice -n 19 journalctl -u 'platinum-control-plane@*' --since '{since}' --until '{until}' "
           f"--no-pager -o short-iso | grep -oE '^[0-9T:-]{{13}}|\\[req\\] POST /v1/sandboxes/[^/ ]+/start [0-9]{{3}}' | paste - - "
           f"| grep -F '/start '")
    hours = {}
    for line in ssh(cmd).splitlines():
        parts = line.split()
        if len(parts) < 5 or not parts[-1].isdigit():
            continue
        h, code = parts[0], int(parts[-1])
        a, n = hours.get(h, (0, 0))
        hours[h] = (a + (code == 503), n + 1)
    return {h: v for h, v in hours.items() if v[1] >= 20}


def create_pickup(since, until):
    """{hour: [pickup seconds]} from host_commands, read-only."""
    q = (f"SET default_transaction_read_only=on; BEGIN READ ONLY; "
         f"SELECT to_char(date_trunc('hour', created_at), 'YYYY-MM-DD\"T\"HH24'), "
         f"extract(epoch from picked_at - created_at) FROM host_commands "
         f"WHERE op = 'sandbox.create' AND picked_at IS NOT NULL "
         f"AND created_at >= '{since}' AND created_at < '{until}'; COMMIT;")
    out = ssh("sudo -n bash -c 'set -a; . /etc/platinum.env; set +a; psql \"$DATABASE_URL\" -X -A -t -q -F \" \"'", stdin=q)
    hours = {}
    for line in out.splitlines():
        p = line.split()
        if len(p) == 2:
            try:
                hours.setdefault(p[0], []).append(float(p[1]))
            except ValueError:
                pass
    return {h: v for h, v in hours.items() if len(v) >= 5}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--metric", choices=["start503", "create_pickup"], required=True)
    ap.add_argument("--at", required=True, help="UTC deploy time 'YYYY-MM-DD HH:MM'")
    ap.add_argument("--hours", type=int, default=24, help="window on each side (whole days compare like hours)")
    ap.add_argument("--q", type=float, default=0.9, help="pickup quantile")
    ap.add_argument("--placebos", type=int, default=3, help="no-op cuts 1..N days earlier, to calibrate the change")
    a = ap.parse_args()
    t = dt.datetime.strptime(a.at, "%Y-%m-%d %H:%M")
    fmt = "%Y-%m-%d %H:%M:%S"
    win = dt.timedelta(hours=a.hours)
    before = (t - win).strftime(fmt), t.strftime(fmt)
    after = t.strftime(fmt), (t + win).strftime(fmt)
    if a.metric == "start503":
        hb, ha = start503(*before), start503(*after)
        stat = lambda hs: sum(x for x, _ in hs) / max(1, sum(n for _, n in hs))
        vb, va = list(hb.values()), list(ha.values())
        unit = "share of /start answered 503"
        fmtv = lambda v: f"{100 * v:.1f}%"
    else:
        hb, ha = create_pickup(*before), create_pickup(*after)
        stat = lambda hs: statistics.quantiles([x for h in hs for x in h], n=100)[int(100 * a.q) - 1] if sum(map(len, hs)) > 10 else float("nan")
        vb, va = list(hb.values()), list(ha.values())
        unit = f"create pickup p{int(100 * a.q)} (s)"
        fmtv = lambda v: f"{v:.2f} s"
    if not vb or not va:
        raise SystemExit(f"not enough data: {len(vb)} hours before, {len(va)} after")
    est = stat(va) - stat(vb)
    rnd = random.Random(16)
    draws = sorted(stat(rnd.choices(va, k=len(va))) - stat(rnd.choices(vb, k=len(vb))) for _ in range(1000))
    lo, hi = draws[25], draws[974]
    print(f"{a.metric}: before {fmtv(stat(vb))} ({len(vb)} h) -> after {fmtv(stat(va))} ({len(va)} h); "
          f"change {est:+.4g} (95% hour-bootstrap CI {lo:+.4g} .. {hi:+.4g}) [{unit}]")
    # Placebo calibration: the same cut, d days earlier, where nothing was deployed.
    # An hour bootstrap ignores day-to-day swings (an incident, a customer's batch);
    # the placebo spread is what a no-op deploy looks like on this metric.
    fn = start503 if a.metric == "start503" else create_pickup
    plac = []
    for d in range(1, a.placebos + 1):
        tp = t - dt.timedelta(days=d)
        pb, pa = fn((tp - win).strftime(fmt), tp.strftime(fmt)), fn(tp.strftime(fmt), (tp + win).strftime(fmt))
        if pb and pa:
            plac.append(stat(list(pa.values())) - stat(list(pb.values())))
    if plac:
        m = max(abs(x) for x in plac)
        verdict = "REAL (outside every placebo)" if abs(est) > m and (lo > 0 or hi < 0) else "NOT DISTINGUISHABLE from a no-op deploy"
        print(f"placebos (same cut, 1..{len(plac)} days earlier): {', '.join(f'{x:+.4g}' for x in plac)} -> {verdict}")
    else:
        print("no placebo windows had data: treat the CI as optimistic")


if __name__ == "__main__":
    main()
