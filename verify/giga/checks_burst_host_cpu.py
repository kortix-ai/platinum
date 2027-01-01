"""Deletes overlapping a burst of creates leave every new guest up and on the network (hosts/host-agent
teardown_idle.go PT_TEARDOWN_IDLE_WEIGHT, bridge_neigh.go PT_BRIDGE_NEIGH_RETRANS_MS).

With PT_TEARDOWN_IDLE_WEIGHT=1 a deleted VM's scope drops to cpu.weight 1 before its hypervisor is killed, so the
kernel's teardown yields to VMs still restoring; with PT_BRIDGE_NEIGH_RETRANS_MS the bridge re-asks an unresolved
guest address that often, which bounds how long a restore's network check waits after the guest moves. What a user
sees of either is a burst: BURST sandboxes are created, then deleted all at once while BURST more are created, and
every one of the second burst comes up and opens a TCP connection to the internet. On hosts without the knobs (the
load lane) the same overlap proves the same thing on the default path, so this check never skips; the knobs each
host's agent runs with are recorded as metrics where the host can be read.
"""
from __future__ import annotations

import gutil as g
from core import Fail, check
from checks_fair_attach_batch import REACH, reach_verdict

BURST = 4
HOST_OK = "__giga_burst_host_read__"


def host_cmd():
    """The two knobs as the running agent has them (its process environment) and the bridge's live ARP retry."""
    return ("PID=$(systemctl show -p MainPID --value platinum-host-agent) && sudo -n true && "
            f"echo {HOST_OK}; "
            "E=$(sudo -n cat /proc/$PID/environ 2>/dev/null | tr '\\0' '\\n'); "
            "echo \"$E\" | grep -qx 'PT_TEARDOWN_IDLE_WEIGHT=1' && echo IDLE_ON; "
            "echo RETRANS=$(cat /proc/sys/net/ipv4/neigh/pt-br0/retrans_time_ms 2>/dev/null)")


def host_state(out):
    """host_cmd's answer: {'idle': bool, 'retrans': int|None}, or None when the host was not read."""
    if HOST_OK not in out:
        return None
    retrans = None
    for line in out.splitlines():
        if line.startswith("RETRANS="):
            try:
                retrans = int(line.split("=", 1)[1].strip())
            except ValueError:
                retrans = None
    return {"idle": "IDLE_ON" in out.split(), "retrans": retrans}


@check("network.burst_teardown_overlap", "network", kind="correctness", cost="heavy", serial=True)
def burst_teardown_overlap(ctx):
    """BURST creates; then those BURST are deleted at once while BURST more are created. Every one of the second
    burst boots and reaches the internet (one retry each, noted). Records the second burst's create times and,
    where readable, each host's teardown and ARP-retry settings."""
    first = g.parallel(BURST, lambda i: ctx.create(metadata={"giga_overlap": f"a{i}"})[0])

    def second(i):
        if i < BURST:
            code, _, _ = ctx.req("DELETE", f"/v1/sandboxes/{first[i]}", timeout=120)
            return ("delete", first[i], code)
        try:
            return ("create", ctx.create(metadata={"giga_overlap": f"b{i - BURST}"})[0], None)
        except Fail as e:
            return ("create", None, str(e)[:200])

    res = g.parallel(2 * BURST, second)
    bad_del = [(sid, code) for kind, sid, code in res if kind == "delete" and code not in (200, 202, 204, 404)]
    if bad_del:
        raise Fail(f"{len(bad_del)} of {BURST} deletes during the burst failed: {bad_del[:2]}")
    made = [sid for kind, sid, _ in res if kind == "create" and sid]
    failed = [why for kind, sid, why in res if kind == "create" and not sid]
    if failed:
        raise Fail(f"{len(failed)} of {BURST} creates beside {BURST} deletes failed: {failed[:2]}")

    def reach(sid):
        v = reach_verdict(ctx.exec(sid, ["sh", "-c", REACH], timeout_ms=40000, check_rc=False)[0])
        if v == "none":
            ctx.note(f"{sid}: no public address answered on 443; once more")
            v = reach_verdict(ctx.exec(sid, ["sh", "-c", REACH], timeout_ms=40000, check_rc=False)[0])
        return sid, v

    verdicts = g.parallel(len(made), lambda i: reach(made[i]))
    dead = [sid for sid, v in verdicts if v == "none"]
    ctx.metric("overlap_burst_n", BURST)
    ctx.metric("overlap_reached", sum(1 for _, v in verdicts if v == "ok"))
    if dead:
        raise Fail(f"{len(dead)} of {BURST} guests created beside {BURST} deletes cannot reach the internet: {dead[:3]}")

    hosts = {}
    for sid in made:
        try:
            host = g.sandbox_host(ctx, sid)[0]
        except Exception:
            continue
        if host in hosts:
            continue
        try:
            hosts[host] = host_state(g.host_ssh(host_cmd(), timeout=60, ctx=ctx, sid=sid) or "")
        except Exception as e:  # no host access: the burst is still judged
            ctx.note(f"{sid}'s host not read: {str(e)[:120]}")
            hosts[host] = None
    read = [s for s in hosts.values() if s is not None]
    ctx.metric("overlap_hosts", len(hosts))
    ctx.metric("overlap_hosts_teardown_idle", sum(1 for s in read if s["idle"]) if read else "unread")
    ctx.metric("overlap_hosts_arp_retrans_ms", ",".join(str(s["retrans"]) for s in read) if read else "unread")
