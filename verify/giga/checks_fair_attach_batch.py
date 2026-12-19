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

JOURNAL_OK = "__giga_fair_journal_read__"


def reach_verdict(out):
    """'ok', 'untested' (no bash or python3 in the guest) or 'none' from REACH's output."""
    if "REACH " in out:
        return "ok"
    if "NOTOOL" in out:
        return "untested"
    return "none"


def fair_state(journal):
    """From the host-agent journal since the agent's start: whether fair sharing is on, and how many shared tc
    runs failed and went back one by one."""
    on = "fair-share ON:" in journal
    return {"on": on, "fallbacks": journal.count("fair-share: a batch of")}


def _host_fair(ctx, sid):
    """fair_state of sid's host, or None when its journal could not be read (no host access: a metric only)."""
    try:
        out = g.host_ssh("S=$(systemctl show -p ActiveEnterTimestamp --value platinum-host-agent) && "
                         "J=$(sudo -n journalctl -u platinum-host-agent --since \"$S\" --no-pager -o cat) && "
                         f"echo {JOURNAL_OK} && printf '%s\\n' \"$J\" | grep -E 'fair-share (ON:|: a batch of)' || true",
                         timeout=60, ctx=ctx, sid=sid) or ""
    except Exception as e:  # Skip (no host access) or ssh trouble: the burst is still judged
        ctx.note(f"{sid}'s host journal not read: {str(e)[:120]}")
        return None
    if JOURNAL_OK not in out:
        ctx.note(f"{sid}'s host journal not read: {out.strip()[:120]!r}")
        return None
    return fair_state(out)


@check("network.fair_share_burst_boots", "network", kind="correctness", cost="heavy", serial=True)
def fair_share_burst_boots(ctx):
    """BURST sandboxes created at once all boot, and each guest opens a TCP connection to the internet (one
    retry each, noted). On a host with fair sharing every one of those boots went through a fair-share attach,
    batched with PT_NET_FAIR_BATCH=1. Records the burst's create times and, where the host journal can be read,
    whether its hosts share fairly and how many shared tc runs fell back one by one."""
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
            hosts[host] = _host_fair(ctx, sid)
    read = [s for s in hosts.values() if s is not None]
    ctx.metric("fair_burst_hosts", len(hosts))
    ctx.metric("fair_burst_hosts_fair_on", sum(1 for s in read if s["on"]) if read else "unread")
    ctx.metric("fair_batch_fallbacks", sum(s["fallbacks"] for s in read) if read else "unread")
