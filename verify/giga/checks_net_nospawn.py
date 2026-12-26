"""Burst restores' network setup without helper processes (hosts/host-agent net_nospawn.go, PT_NET_NOSPAWN).

With PT_NET_NOSPAWN=1 on a host the agent makes each restore's TAP, brings it up, joins it to the bridge, reads the
IP verify's neighbour entry and deletes the TAP with netlink requests of its own, where it ran `ip` for each, and it
stops networkd-dispatcher (whose only hook is chrony's), which ran networkctl and chronyc for every TAP. A native
step that fails runs the command instead and logs it. What a user sees of all that: a burst of creates comes up,
every guest's network works, and the deletes go. Without the flag (the lane's default) the same burst proves the
same thing on the command path, so this check never skips there; where the host can be read it also records
whether the agent runs with the flag, how many native steps fell back, the helper processes the agent counted,
and networkd-dispatcher's state.
"""
from __future__ import annotations

import re
import time

import gutil as g
from core import Fail, check

BURST = 8

# A TCP connect to port 443 of three public resolvers, the first that answers wins: no DNS, so a resolver hiccup
# cannot fail it, and three independent anycast addresses all refusing at once is the guest's network, not theirs.
REACH = ("for ip in 1.1.1.1 8.8.8.8 9.9.9.9; do "
         "if command -v bash >/dev/null 2>&1; then "
         "timeout 5 bash -c \"exec 3<>/dev/tcp/$ip/443\" 2>/dev/null && { echo REACH $ip; exit 0; }; "
         "elif command -v python3 >/dev/null 2>&1; then "
         "python3 -c 'import socket,sys; socket.create_connection((sys.argv[1], 443), 5)' $ip 2>/dev/null "
         "&& { echo REACH $ip; exit 0; }; "
         "else echo NOTOOL; exit 0; fi; done; echo NONE")

HOST_OK = "__giga_nospawn_host_read__"
# The lines net_nospawn.go (at most once a minute per step) and restore_attach_fast.go log when a native step fails
# and its command runs instead, and the minute's count of helper processes.
FALLBACK_LINES = ("PT_NET_NOSPAWN=1: native", "native bridge join failed")
HELPERS_LINE = "[perf] net-helpers 60s"
# The steps a restore and a delete take; fairtc is the fair-share-off IFB scan's minute tick, not theirs.
BURST_STEPS = ("tap", "join", "del", "neigh")


def host_cmd(since):
    """What the host says: the agent process's own environment (PT_NET_NOSPAWN as the running agent has it), the
    fallback lines and the helper-count lines since `since` (epoch s), and networkd-dispatcher's state."""
    j = f"sudo -n journalctl -u platinum-host-agent --since @{int(since)} --no-pager -o cat"
    return ("PID=$(systemctl show -p MainPID --value platinum-host-agent) && sudo -n true && "
            f"echo {HOST_OK}; "
            "sudo -n cat /proc/$PID/environ 2>/dev/null | tr '\\0' '\\n' | grep -qx 'PT_NET_NOSPAWN=1' && echo NOSPAWN_ON; "
            f"echo FALLBACKS=$({j} | grep -cF {' '.join(f'-e {chr(39)}{x}{chr(39)}' for x in FALLBACK_LINES)}); "
            f"{j} | grep -F '{HELPERS_LINE}' | tail -n 20; "
            "echo DISPATCHER=$(systemctl is-active networkd-dispatcher 2>/dev/null)")


_STEP = re.compile(r"\b(tap|join|del|neigh|fairtc)=(\d+)/(\d+)/(\d+)")


def parse_host(out):
    """host_cmd's answer: {"on", "fallbacks", "spawned", "native", "dispatcher"}; spawned and native are summed
    over the helper-count lines, per step. None when the host was not read."""
    if HOST_OK not in out:
        return None
    st = {"on": "NOSPAWN_ON" in out.split(), "fallbacks": 0, "spawned": {}, "native": {}, "dispatcher": ""}
    for line in out.splitlines():
        if line.startswith("FALLBACKS="):
            try:
                st["fallbacks"] = int(line.split("=", 1)[1].strip() or 0)
            except ValueError:
                st["fallbacks"] = 0
        elif line.startswith("DISPATCHER="):
            st["dispatcher"] = line.split("=", 1)[1].strip()
        elif HELPERS_LINE in line:
            for step, spawned, native, _ in _STEP.findall(line):
                st["spawned"][step] = st["spawned"].get(step, 0) + int(spawned)
                st["native"][step] = st["native"].get(step, 0) + int(native)
    return st


def judge_host(st):
    """Metrics from one read host. With the flag on it Fails when a native step fell back, when a restore's or a
    delete's step still started a process, or when no step ran natively at all (the burst's steps were not
    counted): the guests work either way, but the host then spawns what the flag exists to stop."""
    spawned = sum(st["spawned"].get(k, 0) for k in BURST_STEPS)
    native = sum(st["native"].get(k, 0) for k in BURST_STEPS)
    m = {"nospawn_on": st["on"], "native_fallbacks": st["fallbacks"], "helper_spawned": spawned,
         "helper_native": native, "networkd_dispatcher": st["dispatcher"] or "unknown"}
    if st["on"]:
        if st["fallbacks"]:
            raise Fail(f"PT_NET_NOSPAWN=1 but {st['fallbacks']} native network step(s) fell back to their command")
        if spawned:
            raise Fail(f"PT_NET_NOSPAWN=1 but the burst's network steps started {spawned} ip process(es): {st['spawned']}")
        if not native:
            raise Fail("PT_NET_NOSPAWN=1 but no native network step was counted for the burst")
    return m


def reach_verdict(out):
    """'ok', 'untested' (no bash or python3 in the guest) or 'none' from REACH's output."""
    if "REACH " in out:
        return "ok"
    if "NOTOOL" in out:
        return "untested"
    return "none"


@check("network.restore_burst_nospawn", "network", kind="correctness", cost="heavy", serial=True)
def restore_burst_nospawn(ctx):
    """BURST sandboxes created at once all boot, each guest opens a TCP connection to the internet (one retry each,
    noted), and every delete is accepted. Where the hosts can be read: whether their agents run with
    PT_NET_NOSPAWN=1, how many native network steps fell back (a Fail with the flag on), the helper processes and
    native requests the agents counted, and networkd-dispatcher's state."""
    since = time.time() - 60  # the host's clock: a minute's margin for skew

    def one(i):
        t0 = time.monotonic()
        try:
            sid = ctx.create(metadata={"giga_nospawn_burst": str(i)})[0]
        except Fail as e:
            return None, str(e)[:200], 0
        return sid, None, round((time.monotonic() - t0) * 1000)

    res = g.parallel(BURST, one)
    failed = [why for sid, why, _ in res if sid is None]
    if failed:
        raise Fail(f"{len(failed)} of {BURST} creates at once failed: {failed[:2]}")
    ms = sorted(m for _, _, m in res)
    ctx.metric("nospawn_burst_n", BURST)
    ctx.metric("nospawn_burst_create_p50_ms", ms[len(ms) // 2])
    ctx.metric("nospawn_burst_create_max_ms", ms[-1])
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
    ctx.metric("nospawn_burst_reached", BURST - len(dead) - len(untested))
    if untested:
        ctx.note(f"{len(untested)} guests have neither bash nor python3: their network was not tried")
    if dead:
        raise Fail(f"{len(dead)} of {BURST} guests restored in one burst cannot reach the internet: {dead[:3]}")

    # The hosts, read while the sandboxes still exist (sandbox_host finds a sandbox by its VM directory).
    hosts = {}
    for sid in sids:
        try:
            host = g.sandbox_host(ctx, sid)[0]
        except Exception:
            continue
        hosts.setdefault(host, sid)

    codes = g.parallel(BURST, lambda i: ctx.delete(sids[i]))
    refused = [c for c in codes if c not in (200, 202, 204, 404)]
    if refused:
        raise Fail(f"{len(refused)} of {BURST} deletes refused: {refused[:3]}")

    ctx.metric("nospawn_burst_hosts", len(hosts))
    if not hosts:  # no host access: the burst is the whole check
        ctx.metric("nospawn_hosts_on", "unread")
        return
    # The minute's helper-count line needs its minute.
    time.sleep(65)
    read = []
    for host, sid in hosts.items():
        try:
            out = g.host_ssh(host_cmd(since), timeout=60, ctx=ctx, sid=sid) or ""
        except Exception as e:  # Skip (no host access) or ssh trouble: the burst is still judged
            ctx.note(f"{host} not read: {str(e)[:120]}")
            continue
        st = parse_host(out)
        if st is None:
            ctx.note(f"{host} not read: {out.strip()[:120]!r}")
            continue
        read.append(judge_host(st))
    if not read:
        ctx.metric("nospawn_hosts_on", "unread")
        return
    ctx.metric("nospawn_hosts_on", sum(1 for m in read if m["nospawn_on"]))
    ctx.metric("nospawn_native_fallbacks", sum(m["native_fallbacks"] for m in read))
    ctx.metric("nospawn_helper_spawned", sum(m["helper_spawned"] for m in read))
    ctx.metric("nospawn_helper_native", sum(m["helper_native"] for m in read))
    ctx.metric("nospawn_networkd_dispatcher", ",".join(sorted({m["networkd_dispatcher"] for m in read})))
