"""Burst boots on a fair-shared host (hosts/host-agent vm_fairshare.go, PT_NET_FAIR_BATCH).

With fair sharing on a host (PT_NET_FAIR_LINK_MBPS) every boot's TAP is attached to the host's tc classes
before it joins the bridge, and a failed attach fails that boot. With PT_NET_FAIR_BATCH=1 the attaches that
reach the host together share one tc run (a group commit), and a run that fails part way sends each of its
attaches back through tc on its own. What a user sees of all that is a burst: every create comes up, and every
guest's network works. Without fair sharing (the load lane) the same burst proves the same thing on the plain
path, so this check never skips there.
"""
from __future__ import annotations

import time

import gutil as g
from core import Fail, check

BURST = 8

# A TCP connect to port 443 of three public resolvers, the first that answers wins: no DNS, so a resolver
# hiccup (the lane's EAI_AGAIN flakes) cannot fail it, and three independent anycast addresses all refusing
# at once is the guest's network, not theirs.
REACH = ("for ip in 1.1.1.1 8.8.8.8 9.9.9.9; do "
         "if command -v bash >/dev/null 2>&1; then "
         "timeout 5 bash -c \"exec 3<>/dev/tcp/$ip/443\" 2>/dev/null && { echo REACH $ip; exit 0; }; "
         "elif command -v python3 >/dev/null 2>&1; then "
         "python3 -c 'import socket,sys; socket.create_connection((sys.argv[1], 443), 5)' $ip 2>/dev/null "
         "&& { echo REACH $ip; exit 0; }; "
         "else echo NOTOOL; exit 0; fi; done; echo NONE")

HOST_OK = "__giga_fair_host_read__"
# The line vm_fairshare.go logs when a shared tc run fails and its attaches go back one by one.
FALLBACK_LINE = "fair-share: a batch of"


def host_cmd(since):
    """What the host says about fair sharing: its RX root on pt-br0 (fair sharing installed), the agent process's
    own environment (PT_NET_FAIR_BATCH as the running agent has it, not as a file says), and how many shared tc runs
    fell back since `since` (epoch s)."""
    return ("PID=$(systemctl show -p MainPID --value platinum-host-agent) && sudo -n true && "
            f"echo {HOST_OK}; "
            "sudo -n tc qdisc show dev pt-br0 root 2>/dev/null | grep -q 'htb 2:' && echo FAIR_ON; "
            "sudo -n cat /proc/$PID/environ 2>/dev/null | tr '\\0' '\\n' | grep -qx 'PT_NET_FAIR_BATCH=1' && echo BATCH_ON; "
            f"echo FALLBACKS=$(sudo -n journalctl -u platinum-host-agent --since @{int(since)} --no-pager -o cat "
            f"| grep -cF '{FALLBACK_LINE}')")


def reach_verdict(out):
    """'ok', 'untested' (no bash or python3 in the guest) or 'none' from REACH's output."""
    if "REACH " in out:
        return "ok"
    if "NOTOOL" in out:
        return "untested"
    return "none"


def fair_state(out):
    """host_cmd's answer: fair sharing on, batching on, and the number of fallbacks; None when it was not read."""
    if HOST_OK not in out:
        return None
    fallbacks = 0
    for line in out.splitlines():
        if line.startswith("FALLBACKS="):
            try:
                fallbacks = int(line.split("=", 1)[1].strip() or 0)
            except ValueError:
                fallbacks = 0
    return {"on": "FAIR_ON" in out.split(), "batch": "BATCH_ON" in out.split(), "fallbacks": fallbacks}


def _host_fair(ctx, sid, since):
    """fair_state of sid's host, or None when it could not be read (no host access: a metric only)."""
    try:
        out = g.host_ssh(host_cmd(since), timeout=60, ctx=ctx, sid=sid) or ""
    except Exception as e:  # Skip (no host access) or ssh trouble: the burst is still judged
        ctx.note(f"{sid}'s host not read: {str(e)[:120]}")
        return None
    st = fair_state(out)
    if st is None:
        ctx.note(f"{sid}'s host not read: {out.strip()[:120]!r}")
    return st


@check("network.fair_share_burst_boots", "network", kind="correctness", cost="heavy", serial=True)
def fair_share_burst_boots(ctx):
    """BURST sandboxes created at once all boot, and each guest opens a TCP connection to the internet (one
    retry each, noted). On a host with fair sharing every one of those boots went through a fair-share attach,
    batched with PT_NET_FAIR_BATCH=1. Records the burst's create times and, where the host journal can be read,
    whether its hosts share fairly, whether their agents batch, and how many shared tc runs fell back one by
    one."""
    # The host's journal is read from here on, by the host's clock: a minute's margin for skew (a fallback a
    # sibling check's burst caused in that minute is counted too; this is a metric only).
    since = time.time() - 60

    def one(i):
        t0 = time.monotonic()
        try:
            sid = ctx.create(metadata={"giga_fair_burst": str(i)})[0]
        except Fail as e:
            return None, str(e)[:200], 0
        return sid, None, round((time.monotonic() - t0) * 1000)

    res = g.parallel(BURST, one)
    failed = [why for sid, why, _ in res if sid is None]
    if failed:
        raise Fail(f"{len(failed)} of {BURST} creates at once failed: {failed[:2]}")
    ms = sorted(m for _, _, m in res)
    ctx.metric("fair_burst_n", BURST)
    ctx.metric("fair_burst_create_p50_ms", ms[len(ms) // 2])
    ctx.metric("fair_burst_create_max_ms", ms[-1])

    sids = [sid for sid, _, _ in res]

    def reach(sid):
        v = reach_verdict(ctx.exec(sid, ["sh", "-c", REACH], timeout_ms=40000, check_rc=False)[0])
        if v == "none":
            ctx.note(f"{sid}: no public address answered on 443; once more")
            v = reach_verdict(ctx.exec(sid, ["sh", "-c", REACH], timeout_ms=40000, check_rc=False)[0])
        return sid, v

    verdicts = g.parallel(BURST, lambda i: reach(sids[i]))
    dead = [sid for sid, v in verdicts if v == "none"]
    untested = [sid for sid, v in verdicts if v == "untested"]
    ctx.metric("fair_burst_reached", BURST - len(dead) - len(untested))
    if untested:
        ctx.note(f"{len(untested)} guests have neither bash nor python3: their network was not tried")
    if dead:
        raise Fail(f"{len(dead)} of {BURST} guests booted in one burst cannot reach the internet: {dead[:3]}")

    hosts = {}
    for sid in sids:
        try:
            host = g.sandbox_host(ctx, sid)[0]
        except Exception:
            continue
        if host not in hosts:
            hosts[host] = _host_fair(ctx, sid, since)
    read = [s for s in hosts.values() if s is not None]
    ctx.metric("fair_burst_hosts", len(hosts))
    ctx.metric("fair_burst_hosts_fair_on", sum(1 for s in read if s["on"]) if read else "unread")
    ctx.metric("fair_burst_hosts_batch_on", sum(1 for s in read if s["on"] and s["batch"]) if read else "unread")
    ctx.metric("fair_batch_fallbacks", sum(s["fallbacks"] for s in read) if read else "unread")
