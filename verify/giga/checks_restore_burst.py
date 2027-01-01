"""Public contract of a burst of warm-fork restores (perf/restore-burst).

Concurrent creates of one template restore from its memory image on the same
hosts at once. Each must answer running, run a command, and be on its own
address: a fork that kept the snapshot's baked IP, or that two forks share,
would answer for the wrong sandbox.
"""
from __future__ import annotations

import re
import threading

import gutil as g
from core import Fail, Skip, check

N = 6
# Every warm fork logs "[perf] <sbx> restoreClone TOTAL=<ms> ... (oldIp=<ip> newIp=<ip> tap=<tap>)"; newIp is the
# address the host routes to it.
TOTAL_LINE = re.compile(r"restoreClone TOTAL=\d+ms.*?newIp=([0-9.]+)")


def _routed_ip(ctx, sid):
    """newIp from sid's restoreClone TOTAL line on its host; None when the create was not a warm fork (a pool
    claim or a cold boot logs no such line)."""
    out = g.host_ssh("sudo -n journalctl -u platinum-host-agent --since '-15min' --no-pager -o cat | "
                     f"grep -F '{sid} restoreClone TOTAL=' || true", timeout=60, ctx=ctx, sid=sid)
    m = TOTAL_LINE.search(out or "")
    return m.group(1) if m else None


@check("sandbox.restore_burst_contract", "sandbox", kind="correctness", cost="light")
def restore_burst_contract(ctx):
    """Six creates at once: every one answers running, runs a command, and reports an IPv4
    address no other sandbox of the burst has. With host access, every one that was a warm fork
    holds on eth0 the address its host routes (warm_forks counts them; -1 without host access)."""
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
    # Where the target gives host access: each create was a warm fork, and its guest holds the address the host
    # routes to it (a guest left on another address answers exec over vsock but not over the network).
    warm = 0
    try:
        for ip, sid in ips.items():
            routed = _routed_ip(ctx, sid)
            if routed is None:
                continue
            warm += 1
            if routed != ip:
                raise Fail(f"{sid}: eth0 holds {ip} but the host routed {routed}")
        ctx.note(f"{warm} of {N} creates were warm forks, each on the address its host routes")
    except Skip:
        warm = -1
        ctx.note("no host access: warm-fork path and routed address not read")
    return {"creates": N, "warm_forks": warm}
