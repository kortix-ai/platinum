#!/usr/bin/env python3
"""Pause/resume latency as a client sees it, in the shape of the public pause/resume benchmark:
pause, then resume at once.

  PT_API_URL=https://api-dev.platinum.dev PT_KEY_FILE=~/.config/pt-climb/dev.key \\
    python3 verify/pause-resume-bench.py 12 [template]

One 1 vCPU / 1 GiB sandbox; n cycles of POST /pause?wait_for_state=stopped then
POST /resume?wait_for_state=running, each timed on this client, and an exec after each resume to prove
it answers. Prints one JSON line per cycle (with memory_saved, hot_pause_until, restore and hot_resume
when the API answers them: an org granted limits.org_overrides[org].hotPause pauses in place,
apps/api/src/hotPause.ts) and p50/p90 per call. The key is read from PT_KEY_FILE and never printed. The
sandbox is deleted at the end.
"""
import json
import os
import statistics
import sys
import time
import urllib.error
import urllib.request

API = os.environ.get("PT_API_URL", "https://api-dev.platinum.dev").rstrip("/")
KEY = open(os.path.expanduser(os.environ.get("PT_KEY_FILE", "~/.config/pt-climb/dev.key"))).read().strip()


def req(method, path, body=None, timeout=120):
    data = json.dumps(body).encode() if body is not None else None
    r = urllib.request.Request(API + path, data=data, method=method, headers={
        "Authorization": "Bearer " + KEY, "content-type": "application/json", "user-agent": "pt-pause-resume-bench/1"})
    t0 = time.monotonic()
    try:
        with urllib.request.urlopen(r, timeout=timeout) as resp:
            out, code = resp.read(), resp.status
    except urllib.error.HTTPError as e:
        out, code = e.read(), e.code
    ms = (time.monotonic() - t0) * 1000
    try:
        return code, json.loads(out or b"null"), ms
    except ValueError:
        return code, out[:200], ms


def pct(xs, p):
    xs = sorted(xs)
    return xs[min(len(xs) - 1, int(round(p / 100 * (len(xs) - 1))))]


def main():
    n = int(sys.argv[1]) if len(sys.argv) > 1 else 12
    body = {"cpu": 1, "ram_mb": 1024, "disk_gb": 4, "wait": True, "metadata": {"purpose": "pause-resume-bench"}}
    if len(sys.argv) > 2:
        body["template"] = sys.argv[2]
    code, b, ms = req("POST", "/v1/sandboxes", body, timeout=240)
    if code not in (200, 201) or not isinstance(b, dict):
        sys.exit(f"create -> {code}: {str(b)[:200]}")
    sid = b["id"]
    print(f"sandbox {sid} create {ms:.0f} ms", flush=True)
    pauses, resumes = [], []
    try:
        for i in range(n):
            code, pb, pms = req("POST", f"/v1/sandboxes/{sid}/pause?wait_for_state=stopped&wait_timeout_ms=30000", {})
            if code != 200 or (pb or {}).get("state") != "stopped":
                sys.exit(f"pause {i} -> {code}: {str(pb)[:200]}")
            code, rb, rms = req("POST", f"/v1/sandboxes/{sid}/resume?wait_for_state=running&wait_timeout_ms=30000", {})
            if code != 200 or (rb or {}).get("state") != "running":
                sys.exit(f"resume {i} -> {code}: {str(rb)[:200]}")
            code, eb, _ = req("POST", f"/v1/sandboxes/{sid}/exec", {"cmd": "echo ok"})
            pauses.append(pms)
            resumes.append(rms)
            print(json.dumps({"i": i, "pause_ms": round(pms), "resume_ms": round(rms), "memory_saved": pb.get("memory_saved"),
                              "hot_pause_until": pb.get("hot_pause_until"), "restore": rb.get("restore"),
                              "hot_resume": rb.get("hot_resume"), "exec_ok": code == 200 and "ok" in json.dumps(eb)}), flush=True)
    finally:
        code, _, _ = req("DELETE", f"/v1/sandboxes/{sid}")
        print(f"delete {sid} -> {code}", flush=True)
    for name, xs in (("pause", pauses), ("resume", resumes)):
        print(f"{name}: n={len(xs)} p50={statistics.median(xs):.0f} ms p90={pct(xs, 90):.0f} min={min(xs):.0f} max={max(xs):.0f}")


if __name__ == "__main__":
    main()
