#!/usr/bin/env python3
"""Paired A/B of two host-agent binaries on the bench host.

Counterbalanced ABBA blocks on the SAME host; before every run the chosen binary
is installed and host-agent restarted (so both arms pay the same cold start),
then one spawn storm runs at the current knob config. Per run it records the
client summary and the host's own per-phase [perf] timings for that window.

  BENCH_API=.. BENCH_API_KEY=.. BENCH_ADMIN_TOKEN=.. python3 ab_hostagent.py --blocks 2 --burst 32
Binaries must already be on the host at /usr/local/bin/host-agent.{A,B}.
"""
from __future__ import annotations

import argparse
import json
import os
import random
import re
import subprocess
import sys
import time

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "ascent"))
from ascent.adapters.platinum_live import BenchTarget, Ledger, storm  # noqa: E402

HOSTS = {"xeon": "ubuntu@62.210.91.135", "epyc": "ubuntu@62.210.216.167"}
HOST = HOSTS["xeon"]
KEY = os.path.expanduser("~/.ssh/pt_bench_ed25519")


def ssh(cmd, timeout=120):
    r = subprocess.run(["ssh", "-i", KEY, "-o", "ConnectTimeout=10", "-o", "BatchMode=yes", HOST, cmd],
                       capture_output=True, text=True, timeout=timeout)
    return r.stdout


def install(arm, t: BenchTarget):
    ssh(f"sudo -n install -m 0755 /usr/local/bin/host-agent.{arm} /usr/local/bin/host-agent && "
        "sudo -n systemctl restart platinum-host-agent")
    deadline = time.time() + 120
    while time.time() < deadline:  # ready again, as the CP sees it
        code, b, _ = t.req("GET", "/v1/admin/hosts", admin=True, timeout=15)
        rows = b if isinstance(b, list) else (b or {}).get("hosts", []) if isinstance(b, dict) else []
        if code == 200 and rows and all(h.get("state") == "ready" for h in rows):
            if "self-test passed" in ssh("sudo -n journalctl -u platinum-host-agent --since -90s --no-pager | tail -40"):
                return True
        time.sleep(3)
    return False


def host_perf(since):
    out = ssh(f"sudo -n journalctl -u platinum-host-agent --since '{since}' --no-pager | grep '\\[perf\\]'")
    per = {}
    for line in out.splitlines():
        m = re.search(r"\[perf\] (sbx_\w+) (.*)", line)
        if not m:
            continue
        d = per.setdefault(m.group(1), {})
        rest = m.group(2)
        for k, v in re.findall(r"(\w[\w+]*)=(\d+)ms", rest.split("(")[0]):
            d[k] = int(v)
        inner = re.search(r"\((.*)\)", rest)
        if inner:
            for k, v in re.findall(r"([\w+]+)=(\d+)ms", inner.group(1)):
                d["cp." + k if k in ("queue", "work") else k] = int(v)
    return per


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--blocks", type=int, default=2, help="ABBA blocks (4 runs each)")
    ap.add_argument("--burst", type=int, default=32)
    ap.add_argument("--retries", type=int, default=8)
    ap.add_argument("--out", default=os.environ.get("AB_OUT", "ab_results.jsonl"))
    ap.add_argument("--host", default="xeon", choices=sorted(HOSTS))
    ap.add_argument("--template", default="pt-base")
    ap.add_argument("--shape", default="1,512,2")
    a = ap.parse_args()
    global HOST
    HOST = HOSTS[a.host]
    cpu, ram, disk = (int(x) for x in a.shape.split(","))
    t = BenchTarget()
    led = Ledger(os.environ.get("BENCH_LEDGER", "ab-ledger.jsonl"))
    order = []
    for _ in range(a.blocks):
        order += ["A", "B", "B", "A"]
    for i, arm in enumerate(order):
        ok = install(arm, t)
        since = ssh("date '+%Y-%m-%d %H:%M:%S'").strip()
        s = storm(t, a.burst, a.burst, a.template, cpu, ram, disk, label=f"ab-{arm}", ledger=led, retries=a.retries,
                  extra={"arm": arm, "ab_index": i, "host": a.host})
        time.sleep(2)
        perf = host_perf(since)
        rec = {"run": s["run"], "arm": arm, "i": i, "ready_after_install": ok, "summary": {k: s[k] for k in (
            "n", "verified", "outcomes", "ready_p50", "ready_p95", "srv_p50", "srv_p95", "wall_s",
            "cost_per_ktask", "retried_tasks", "leaks", "cp_ok")}, "perf": perf}
        with open(a.out, "a") as f:
            f.write(json.dumps(rec) + "\n")
        cp = sorted(v.get("cp", 0) for v in perf.values())
        print(f"[{i}] {arm} verified {s['verified']}/{s['n']} client p50={s['ready_p50']} p95={s['ready_p95']} "
              f"srv p50={s['srv_p50']} p95={s['srv_p95']} | host cp p50={cp[len(cp)//2] if cp else None} "
              f"n_perf={len(perf)}", flush=True)
    install("A", t)  # leave the host on the prod binary
    print("done; host restored to A", flush=True)


if __name__ == "__main__":
    random.seed(0)
    main()
