"""Public contract of a burst of warm-fork restores (perf/restore-burst).

Concurrent creates of one template restore from its memory image on the same
hosts at once. Each must answer running, run a command, and be on its own
address: a fork that kept the snapshot's baked IP, or that two forks share,
would answer for the wrong sandbox.
"""
from __future__ import annotations

import threading

from core import Fail, check

N = 6


@check("sandbox.restore_burst_contract", "sandbox", kind="correctness", cost="light")
def restore_burst_contract(ctx):
    """Six creates at once: every one answers running, runs a command, and reports an IPv4
    address no other sandbox of the burst has."""
    ctx.reserve(N)
    ids: list = [None] * N
    errs: list = []

    def one(i):
        try:
            code, b, _ = ctx.req("POST", "/v1/sandboxes", ctx.create_body(None, None, None, True), timeout=180)
            if code not in (200, 201, 202) or not isinstance(b, dict) or not b.get("id"):
                errs.append(f"create {i}: HTTP {code} {str(b)[:120]}"); return
            ctx.adopt(b["id"]); ids[i] = b["id"]
        except Exception as e:  # noqa: BLE001 - reported below as the check's failure
            errs.append(f"create {i}: {e}")

    ts = [threading.Thread(target=one, args=(i,)) for i in range(N)]
    for t in ts: t.start()
    for t in ts: t.join()
    if errs:
        raise Fail("; ".join(errs[:3]))
    ips = {}
    for sid in ids:
        ctx.wait_state(sid, {"running"}, timeout=180)
        out, _, _ = ctx.exec(sid, ["sh", "-c", "ip -4 -o addr show dev eth0 | awk '{print $4}' | cut -d/ -f1 | head -1"])
        ip = out.strip()
        if not ip:
            raise Fail(f"{sid}: no IPv4 address on eth0 (exec answered {out[:80]!r})")
        if ip in ips:
            raise Fail(f"{sid} and {ips[ip]} both report {ip}")
        ips[ip] = sid
