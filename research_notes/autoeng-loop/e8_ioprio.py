#!/usr/bin/env python3
"""E8 — does PR #1565 stop host-agent threads from accumulating in the IDLE I/O class?

For each binary (prod A, prod + fix IO): restart the agent (fresh threads), run a
workload, and count the agent's threads by I/O class with ioprio_get. Prod
accumulates IDLE threads; the fix should keep them at zero.

Two triggers:
  stopstart  one prod-shaped sandbox cycled stop → start. NEGATIVE CONTROL: on prod
             code the stop-snapshot upload does not pass ioprioSetIdleSelf, so both
             arms should stay at 0% (measured 2026-10-14: they do).
  build      a template build from an image. Its chunk upload (templates.go) passes
             LowerIOPriority: ioprioSetIdleSelf — the same helper the background
             snapshot materialize uses on prod — so this is the path that leaks.
"""
from __future__ import annotations

import argparse
import os
import shlex
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "ascent"))
sys.path.insert(0, HERE)
from ascent.adapters.platinum_live import BenchTarget  # noqa: E402
import ab_defrag  # noqa: E402
import ab_upload  # noqa: E402
import twin  # noqa: E402

CP = "root@78.232.61.137"


def classes():
    return twin.ssh("epyc", "P=$(systemctl show -p MainPID --value platinum-host-agent); sudo -n python3 /tmp/ioprio2.py $P").strip()


def cp_admin(method, path, body=""):
    """Admin call made ON the CP so the admin token never leaves it (no local argv)."""
    data = f"-H 'content-type: application/json' -d {shlex.quote(body)}" if body else ""
    cmd = (f"set -a; . /etc/platinum/control-plane.env; set +a; curl -s -X {method} "
           f"http://127.0.0.1:3000{path} -H \"Authorization: Bearer $ADMIN_TOKEN\" {data}")
    twin.HOSTS.setdefault("cp", CP)
    return twin.ssh("cp", cmd)


def journal_since(since, pattern):
    return twin.ssh("epyc", f"sudo -n journalctl -u platinum-host-agent --since '{since}' --no-pager | "
                            f"grep -E {shlex.quote(pattern)} | tail -3").strip()


def trigger_stopstart(t, arm, cycles):
    c, b, _ = t.req("POST", "/v1/sandboxes", {"template": "kortix-twin", "cpu": 4, "ram_mb": 8192, "disk_gb": 20,
                                              "metadata": {"bench_run": f"e8-{arm}"}}, timeout=90)
    sid = (b or {}).get("id")
    if not sid:  # the agent can still be settling right after a restart: retry once
        time.sleep(15)
        c, b, _ = t.req("POST", "/v1/sandboxes", {"template": "kortix-twin", "cpu": 4, "ram_mb": 8192, "disk_gb": 20,
                                                  "metadata": {"bench_run": f"e8-{arm}"}}, timeout=90)
        sid = (b or {}).get("id")
    ab_upload.wait_state(t, sid, {"running"})
    uploads = 0
    for _ in range(cycles):
        since = twin.ssh("epyc", "date '+%Y-%m-%d %H:%M:%S'").strip()
        t.req("POST", f"/v1/sandboxes/{sid}/stop", {}, timeout=120)
        ab_upload.wait_state(t, sid, {"stopped", "archived"})
        uploads += len(ab_upload.uploads_since(since, want=1))
        t.req("POST", f"/v1/sandboxes/{sid}/start", {}, timeout=120)
        ab_upload.wait_state(t, sid, {"running"})
    t.req("DELETE", f"/v1/sandboxes/{sid}", timeout=60)
    return f"{cycles} stop/start cycles ({uploads} snapshot uploads)"


def trigger_build(arm, image, size_mb, timeout=1200):
    name = f"e8-{arm.lower()}-{int(time.time())}"
    since = twin.ssh("epyc", "date '+%Y-%m-%d %H:%M:%S'").strip()
    body = (f'{{"global":true,"name":"{name}","image":"{image}","version":"1.0.0",'
            f'"default_cpu":2,"default_ram_mb":2048,"default_disk_gb":{size_mb // 1024},"size_mb":{size_mb}}}')
    print(f"    build {name}: {cp_admin('POST', '/v1/templates/from-image', body)[:160]}", flush=True)
    end, line = time.time() + timeout, ""
    while time.time() < end:
        line = journal_since(since, r"chunk-upload (done|failed|skipped)")
        if line:
            break
        time.sleep(10)
    return f"template build {name} → {line.splitlines()[-1][-160:] if line else 'NO chunk-upload line (timeout)'}"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--trigger", choices=("stopstart", "build"), default="build")
    ap.add_argument("--cycles", type=int, default=3)
    ap.add_argument("--image", default="python:3.12-slim")
    ap.add_argument("--size-mb", type=int, default=4096)
    a = ap.parse_args()
    t = BenchTarget()
    try:
        for arm in ("A", "IO"):
            ab_defrag.install(arm)
            before = classes()
            if a.trigger == "build":
                what = trigger_build(arm, a.image, a.size_mb)
            else:
                what = trigger_stopstart(t, arm, a.cycles)
            time.sleep(5)
            after = classes()
            print(f"{arm:2s}: fresh agent → {before}\n    after {what}\n    → {after}", flush=True)
    finally:
        ab_defrag.install("A")
        print("restored prod binary A", flush=True)


if __name__ == "__main__":
    main()
