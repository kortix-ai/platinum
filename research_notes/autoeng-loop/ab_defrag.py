#!/usr/bin/env python3
"""E5 — end-to-end A/B of the H-DEFRAG host-agent patch (written by the proposer).

Unlike E4 (a manual swap of byte-identical files), this exercises the real code
path: each run installs the arm's binary, deletes the twin template locally so
the next create re-materializes it by CAS clone-assembly, lets the patched agent
compact it in the background (we wait for its `[cas] compact … outcome=` line,
and the same wall time on the prod arm), then measures 8 solo creates and one
16-wide burst. Counterbalanced ABBA blocks; A = prod 9082a45, D = prod + patch.

  BENCH_API=.. BENCH_API_KEY=.. BENCH_ADMIN_TOKEN=.. python3 ab_defrag.py --blocks 2
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "ascent"))
sys.path.insert(0, HERE)
from ascent.adapters.platinum_live import BenchTarget, Ledger, storm  # noqa: E402
import twin  # noqa: E402

TPL_DIR = "/var/platinum/data/templates/kortix-twin"


def install(arm):
    twin.ssh("epyc", f"sudo -n install -m 0755 /usr/local/bin/host-agent.{arm} /usr/local/bin/host-agent && "
                     "sudo -n systemctl restart platinum-host-agent")
    for _ in range(60):
        if "self-test passed" in twin.ssh("epyc", "sudo -n journalctl -u platinum-host-agent --since -60s --no-pager | tail -60"):
            return True
        time.sleep(3)
    return False


def rematerialize(t, arm):
    """Drop the local template, trigger one create (cold: re-materialize), then
    wait for the background compaction to report (D) — the same wait on A."""
    twin.ssh("epyc", f"sudo -n rm -rf {TPL_DIR}")
    since = twin.ssh("epyc", "date '+%Y-%m-%d %H:%M:%S'").strip()
    storm(t, 1, 1, "kortix-twin", 4, 8192, 20, label=f"defrag-warm-{arm}", retries=8)
    t0, line = time.time(), ""
    while time.time() - t0 < 180:
        out = twin.ssh("epyc", f"sudo -n journalctl -u platinum-host-agent --since '{since}' --no-pager | grep '\\[cas\\] compact ' | tail -1")
        if out.strip():
            line = out.strip()
            break
        if arm == "A" and time.time() - t0 > 45:
            break
        time.sleep(3)
    frag = twin.ssh("epyc", f"sudo -n filefrag {TPL_DIR}/rootfs.ext4").strip()
    return line, frag, round(time.time() - t0, 1)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--blocks", type=int, default=2)
    ap.add_argument("--out", default=os.environ.get("AB_OUT", "ab_defrag.jsonl"))
    a = ap.parse_args()
    t = BenchTarget()
    led = Ledger()
    order = []
    for _ in range(a.blocks):
        order += ["A", "D", "D", "A"]
    try:
        for i, arm in enumerate(order):
            ok = install(arm)
            compact, frag, waited = rematerialize(t, arm)
            m = re.search(r"outcome=(\w+) extents_before=(-?\d+) extents_after=(-?\d+).*elapsed_ms=(\d+)", compact)
            print(f"[{i}] {arm} agent ready={ok} | compaction: {m.groups() if m else 'none'} after {waited}s | {frag.split(':')[-1].strip()}", flush=True)
            for label, n, conc in (("k1", 8, 1), ("k16", 16, 16)):
                since = twin.ssh("epyc", "date '+%Y-%m-%d %H:%M:%S'").strip()
                s = storm(t, n, conc, "kortix-twin", 4, 8192, 20, label=f"defrag-{arm}-{label}", ledger=led,
                          retries=8, extra={"arm": arm, "k": label, "i": i})
                time.sleep(2)
                perf = twin.host_perf("epyc", since)
                with open(a.out, "a") as f:
                    f.write(json.dumps({"arm": arm, "i": i, "k": label, "compaction": compact, "template": frag,
                                        "perf": perf, "summary": {k: s[k] for k in ("n", "verified", "srv_p50", "srv_p95", "leaks")}}) + "\n")
                cp = sorted(d.get("cp.work", 0) for d in perf.values())
                tot = sorted(d.get("total", 0) for d in perf.values())
                print(f"    {label}: {s['verified']}/{s['n']} srv p50 {s['srv_p50']} p95 {s['srv_p95']} | cp.work p50 "
                      f"{cp[len(cp)//2] if cp else None} total p50 {tot[len(tot)//2] if tot else None}", flush=True)
    finally:
        install("A")
        print("restored prod binary A", flush=True)


if __name__ == "__main__":
    main()
