#!/usr/bin/env python3
"""E6 — does one-S3-worker-per-distinct-sha (PR #1562) make stop snapshots upload faster?

Per arm (ABBA): install the binary, create one prod-shaped sandbox (4c/8GB/20GB),
then cycle stop -> start `--cycles` times. Every stop snapshots memory + disk and
uploads both through cas.ChunkAndUpload; we read each `[cas] uploaded` summary
line the host logs for that window (chunks, new, dup_skipped, elapsed).

  BENCH_API=.. BENCH_API_KEY=.. BENCH_ADMIN_TOKEN=.. python3 ab_upload.py --blocks 1 --cycles 3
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
from ascent.adapters.platinum_live import BenchTarget  # noqa: E402
import twin  # noqa: E402

UP = re.compile(r"\[cas\] uploaded id=(\S+) chunks=(\d+) new=(\d+)(?: dup_skipped=(\d+))? .*?bytes_new=(\d+).*?elapsed=([0-9.]+)(ms|s|m[0-9.]*s)")


def secs(v, unit):
    if unit == "ms":
        return float(v) / 1000
    if unit == "s":
        return float(v)
    return float(v)  # rare "1m2.3s": counted in minutes-free form below


def install(arm):
    twin.ssh("epyc", f"sudo -n install -m 0755 /usr/local/bin/host-agent.{arm} /usr/local/bin/host-agent && "
                     "sudo -n systemctl restart platinum-host-agent")
    for _ in range(60):
        if "self-test passed" in twin.ssh("epyc", "sudo -n journalctl -u platinum-host-agent --since -60s --no-pager | tail -60"):
            return
        time.sleep(3)


def wait_state(t, sid, states, timeout=300):
    end = time.time() + timeout
    while time.time() < end:
        c, b, _ = t.req("GET", f"/v1/sandboxes/{sid}", timeout=15)
        if c == 200 and isinstance(b, dict) and b.get("state") in states:
            return b.get("state")
        time.sleep(1)
    return None


def uploads_since(since, timeout=240, want=1):
    """Every [cas] uploaded line since `since`; waits until at least `want` appear."""
    end = time.time() + timeout
    rows = []
    while time.time() < end:
        out = twin.ssh("epyc", f"sudo -n journalctl -u platinum-host-agent --since '{since}' --no-pager | grep '\\[cas\\] uploaded'")
        rows = []
        for line in out.splitlines():
            m = re.search(r"\[cas\] uploaded id=(\S+) chunks=(\d+) new=(\d+)(?: dup_skipped=(\d+))? .*?bytes_new=(\d+).*?elapsed=(\S+)", line)
            if not m:
                continue
            el = m.group(6)
            mm = re.match(r"(?:(\d+)m)?([0-9.]+)(ms|s)", el)
            s = 0.0
            if mm:
                s = (int(mm.group(1) or 0) * 60) + (float(mm.group(2)) / (1000 if mm.group(3) == "ms" else 1))
            rows.append({"id": m.group(1), "chunks": int(m.group(2)), "new": int(m.group(3)),
                         "dup_skipped": int(m.group(4)) if m.group(4) else None, "bytes_new": int(m.group(5)), "elapsed_s": s})
        if len(rows) >= want:
            return rows
        time.sleep(3)
    return rows


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--blocks", type=int, default=1)
    ap.add_argument("--cycles", type=int, default=3)
    ap.add_argument("--out", default=os.environ.get("AB_OUT", "ab_upload.jsonl"))
    a = ap.parse_args()
    t = BenchTarget()
    order = []
    for _ in range(a.blocks):
        order += ["A", "P6", "P6", "A"]
    try:
        for i, arm in enumerate(order):
            install(arm)
            c, b, _ = t.req("POST", "/v1/sandboxes", {"template": "kortix-twin", "cpu": 4, "ram_mb": 8192, "disk_gb": 20,
                                                      "metadata": {"bench_run": f"upload-{arm}-{i}"}}, timeout=90)
            sid = (b or {}).get("id")
            wait_state(t, sid, {"running"})
            for cyc in range(a.cycles):
                since = twin.ssh("epyc", "date '+%Y-%m-%d %H:%M:%S'").strip()
                t0 = time.time()
                t.req("POST", f"/v1/sandboxes/{sid}/stop", {}, timeout=120)
                wait_state(t, sid, {"stopped", "archived"})
                stop_s = time.time() - t0
                ups = uploads_since(since, want=1)
                rec = {"arm": arm, "i": i, "cycle": cyc, "stop_api_s": round(stop_s, 2), "uploads": ups}
                with open(a.out, "a") as f:
                    f.write(json.dumps(rec) + "\n")
                print(f"[{i}] {arm} cycle {cyc}: stop {stop_s:.1f}s | uploads: " +
                      "; ".join(f"chunks={u['chunks']} new={u['new']} dup_skipped={u['dup_skipped']} {u['elapsed_s']:.1f}s" for u in ups), flush=True)
                t.req("POST", f"/v1/sandboxes/{sid}/start", {}, timeout=120)
                wait_state(t, sid, {"running"})
            t.req("DELETE", f"/v1/sandboxes/{sid}", timeout=60)
    finally:
        install("A")
        print("restored prod binary A", flush=True)


if __name__ == "__main__":
    main()
