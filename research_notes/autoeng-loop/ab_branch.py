#!/usr/bin/env python3
"""A/B of a whole branch's host-agent against prod's: the suite's scenarios,
run in alternating blocks under each binary on the twin.

  A  /usr/local/bin/host-agent.orig — the bench code prod runs (9082a45)
  B  --binary (default /usr/local/bin/host-agent.bench) — bench/autoeng, i.e.
     main + every optimization PR the loop produced, with their flags on
     (PT_TEMPLATE_COMPACTION=1 for #1566, via a systemd drop-in, B only)

Every block starts from a pristine template (file + sidecars + .grown-*
variants removed) and one warm-up create, then waits for the one-time template
jobs (#1566 compaction, #1588 journal, #1589 variant) before measuring, so the
block measures steady state, as a hot prod template would see it. Blocks run
ABBA..., so drift lands on both arms. Per scenario: host total p50/p90 (bursts:
median of burst means), the phases, and MWU A vs B.

Restores host-agent.orig, removes the drop-in and re-materializes the template
at the end, so the 24/7 suite measures prod code again.

  python3 ab_branch.py --ledger /root/ab_branch.jsonl --blocks 4
"""
from __future__ import annotations

import argparse
import json
import os
import statistics
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "ascent"))
sys.path.insert(0, HERE)
from ascent.adapters.platinum_live import BenchTarget, one_task, wait_idle  # noqa: E402
from ab_analyze import mwu  # noqa: E402
import suite  # noqa: E402
import twin  # noqa: E402

TPL_FILE = "/var/platinum/data/templates/kortix-twin/rootfs.ext4"
DROPIN = "/etc/systemd/system/platinum-host-agent.service.d/bench-arm.conf"
SCENARIOS = ("solo", "burst4", "hotgate", "churn")


def sh(cmd, timeout=180):
    return twin.ssh("epyc", cmd, timeout=timeout)


def arm_on(t, arm, binary):
    if arm == "A":
        sh(f"sudo -n rm -f {DROPIN} && sudo -n systemctl daemon-reload && "
           "sudo -n install -m755 /usr/local/bin/host-agent.orig /usr/local/bin/host-agent")
    else:
        sh(f"sudo -n mkdir -p {os.path.dirname(DROPIN)} && printf '[Service]\\nEnvironment=PT_TEMPLATE_COMPACTION=1\\n' "
           f"| sudo -n tee {DROPIN} >/dev/null && sudo -n systemctl daemon-reload && "
           f"sudo -n install -m755 {binary} /usr/local/bin/host-agent")
    sh("sudo -n systemctl restart platinum-host-agent")
    time.sleep(12)
    wait_idle(t, timeout_s=120)
    return sh("md5sum /usr/local/bin/host-agent | cut -c1-12").strip()


def fresh_template(t, label):
    sh(f"sudo -n sh -c 'rm -f {TPL_FILE} {TPL_FILE}.manifest-etag {TPL_FILE}.manifest-sha256 "
       f"{TPL_FILE}.prepared.tmp {TPL_FILE}.grown-* {TPL_FILE}.compact*'")
    w = one_task(t, suite.TPL, *suite.SHAPE, f"abbr-{label}-warm", hold_s=1.0, ready_timeout=240.0, retries=8)
    time.sleep(25)  # the one-time template jobs (compaction ~5 s, journal ~1 s, variant ~1 s) land now
    w2 = one_task(t, suite.TPL, *suite.SHAPE, f"abbr-{label}-warm2", hold_s=1.0, ready_timeout=240.0, retries=8)
    time.sleep(5)
    return w.get("outcome"), w2.get("outcome")


def stat_of(res):
    if "stat" in res:
        return res["stat"]["value"]
    return res["phases"]["total"]["p50"]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--ledger", default="/root/ab_branch.jsonl")
    ap.add_argument("--binary", default="/usr/local/bin/host-agent.bench")
    ap.add_argument("--blocks", type=int, default=4)
    ap.add_argument("--scenarios", default=",".join(SCENARIOS))
    a = ap.parse_args()
    t = BenchTarget()
    led = open(a.ledger, "a")
    order = ["A", "B", "B", "A", "A", "B", "B", "A"][: a.blocks]
    scen = a.scenarios.split(",")
    try:
        for i, arm in enumerate(order):
            md5 = arm_on(t, arm, a.binary)
            warm = fresh_template(t, f"{arm}{i}")
            pf = suite.preflight(t)
            for name in scen:
                res = suite.scenario(t, name)
                row = {"block": i, "arm": arm, "md5": md5, "scenario": name, "warm": warm, "preflight": pf,
                       "stat": stat_of(res), **{k: res.get(k) for k in ("n", "verified", "samples", "phases", "invalid", "bg")}}
                led.write(json.dumps(row) + "\n")
                led.flush()
                print(f"block {i} arm {arm} {md5} {name:8s} {res.get('verified')}/{res.get('n')} stat {row['stat']} "
                      f"p90 {res['phases']['total']['p90']} | clone p50 {res['phases']['cloneRootfs']['p50']} "
                      f"| wgr p50 {res['phases']['waitGuestReady']['p50']} {('INVALID ' + res['invalid']) if res.get('invalid') else ''}",
                      flush=True)
    finally:
        arm_on(t, "A", a.binary)
        fresh_template(t, "restore")
        print("restored prod agent", sh("md5sum /usr/local/bin/host-agent | cut -c1-12").strip(), flush=True)
        led.close()
    rows = [json.loads(x) for x in open(a.ledger)]
    for name in scen:
        r = {arm: [x for x in rows if x["scenario"] == name and x["arm"] == arm and not x.get("invalid")] for arm in "AB"}
        sa = [v for x in r["A"] for v in x["samples"]]
        sb = [v for x in r["B"] for v in x["samples"]]
        if sa and sb:
            ma, mb = statistics.median(sa), statistics.median(sb)
            print(f"{name:8s} A p50 {ma:.0f} (n={len(sa)})  B p50 {mb:.0f} (n={len(sb)})  "
                  f"delta {100 * (mb - ma) / ma:+.1f}%  MWU p={mwu(sb, sa):.3g}  "
                  f"| stat A {[x['stat'] for x in r['A']]} B {[x['stat'] for x in r['B']]}", flush=True)


if __name__ == "__main__":
    main()
