"""Deletes beside a burst of creates: every delete is gone at once for the API, every new sandbox comes up on its own
address and reaches the internet, and every teardown a host held back finishes within its bound
(hosts/host-agent teardown_yield.go, PT_TEARDOWN_YIELD=1).

With the flag, a delete that lands while VMs are coming up on its host kills the VM and answers "deleted" at once, and
holds its TAP's teardown (RTNL, nft, the two host-wide network locks) and its address's return to the pool until the
host is quiet, for at most PT_TEARDOWN_YIELD_MAX_MS (default 5000). What a user must see does not change: the deleted
sandbox is gone (404) as soon as the delete answers, the sandboxes created beside the deletes come up with addresses
no other holds and working networking, and sandboxes created right after, while teardowns may still be held, do too.
Where the hosts can be read, each deleted sandbox's teardown line is read: one that was deferred must have finished
(its `teardown-deferred` line) within the bound plus a margin, and the per-host flag is recorded. On a host without
the flag (the load lane) the same sequence runs on the default path, so the check never skips.
"""
from __future__ import annotations

import re
import shlex
import time

import gutil as g
from checks_fair_attach_batch import REACH, reach_verdict
from core import Fail, check

N_OLD = 6
N_NEW = 6
N_AFTER = 4
# A deleted sandbox must read gone (404) within this of its delete's answer.
GONE_MAX_S = 30
# A held teardown's bound (PT_TEARDOWN_YIELD_MAX_MS, at most 60 s) plus the journal's own lag.
DEFERRED_MARGIN_S = 15
HOST_OK = "__giga_teardown_yield_read__"
TEARDOWN = re.compile(r"\[perf\] (sbx_[0-9A-Za-z]+) teardown total=(\d+)ms kill=(\d+)ms net=(\d+)ms\((inline|deferred)\)")
DEFERRED = re.compile(r"\[perf\] (sbx_[0-9A-Za-z]+) teardown-deferred waited=(\d+)ms net=(\d+)ms why=([a-z-]+)")


def host_cmd(sids):
    """The agent's PT_TEARDOWN_YIELD / _MAX_MS (its process environment) and the teardown lines of sids."""
    pick = "|".join(sids)
    read = ("journalctl -u platinum-host-agent --since '-20min' --no-pager -o cat | "
            f"grep -E '({pick}) teardown' || true")
    return ("PID=$(systemctl show -p MainPID --value platinum-host-agent) && sudo -n true && "
            f"echo {HOST_OK}; "
            "E=$(sudo -n cat /proc/$PID/environ 2>/dev/null | tr '\\0' '\\n'); "
            "echo \"$E\" | grep -qx 'PT_TEARDOWN_YIELD=1' && echo YIELD_ON; "
            "echo MAXMS=$(echo \"$E\" | sed -n 's/^PT_TEARDOWN_YIELD_MAX_MS=//p'); "
            f"sudo -n sh -c {shlex.quote(read)}")


def parse_host(out):
    """host_cmd's answer: {'yield': bool, 'max_ms': int, 'teardowns': {sid: {...}}}, or None when unread. Each
    teardown: total/kill/net ms and mode (inline|deferred) from the delete's perf line, and waited/net/why from its
    deferred line when one was logged."""
    if HOST_OK not in (out or ""):
        return None
    max_ms = 5000
    tds = {}
    for line in out.splitlines():
        if line.startswith("MAXMS="):
            v = line.split("=", 1)[1].strip()
            if v.isdigit() and int(v) > 0:  # teardownYieldMaxDelay: <= 0 or unparsable is the default
                max_ms = min(max(int(v), 250), 60000)
            continue
        m = TEARDOWN.search(line)
        if m:
            tds.setdefault(m.group(1), {}).update(total=int(m.group(2)), kill=int(m.group(3)), net=int(m.group(4)),
                                                  mode=m.group(5))
            continue
        m = DEFERRED.search(line)
        if m:
            tds.setdefault(m.group(1), {}).update(waited=int(m.group(2)), deferred_net=int(m.group(3)), why=m.group(4))
    return {"yield": "YIELD_ON" in out.split(), "max_ms": max_ms, "teardowns": tds}


def judge_host(state, old):
    """Metrics for one read host, or Fail when a deferred teardown of `old` never finished or waited past its bound."""
    tds = {sid: v for sid, v in state["teardowns"].items() if sid in old}
    deferred = {sid: v for sid, v in tds.items() if v.get("mode") == "deferred"}
    open_ = sorted(sid for sid, v in deferred.items() if "waited" not in v)
    if open_:
        raise Fail(f"{len(open_)} held-back teardowns never finished: {open_[:3]}")
    late = sorted((v["waited"], sid) for sid, v in deferred.items() if v["waited"] > state["max_ms"] + 1000)
    if late:
        raise Fail(f"a held-back teardown waited {late[-1][0]} ms ({late[-1][1]}), past its {state['max_ms']} ms bound")
    out = {"teardowns_read": len(tds), "teardowns_deferred": len(deferred)}
    if deferred:
        out["deferred_waited_max_ms"] = max(v["waited"] for v in deferred.values())
    if tds:
        out["delete_kill_max_ms"] = max(v.get("kill", 0) for v in tds.values())
    return out


def _host(ctx, sid):
    code, b, _ = ctx.req("GET", f"/v1/sandboxes/{sid}", timeout=20)
    return b.get("hostId") if code == 200 and isinstance(b, dict) else None


def _ip(ctx, sid):
    out, _, _ = ctx.exec(sid, ["sh", "-c", "ip -4 -o addr show dev eth0 | awk '{print $4}' | cut -d/ -f1 | head -1"])
    return out.strip()


@check("sandbox.delete_beside_restores_frees", "sandbox", kind="correctness", cost="heavy", serial=True)
def delete_beside_restores_frees(ctx):
    """Six sandboxes are deleted at once while six more are created, then four more are created at once. Every
    delete answers and its sandbox reads 404 within 30 s; every new sandbox runs a command, holds its own address
    (never one a deleted sandbox held) and reaches the internet. Where hosts can be read, each deleted sandbox's teardown is read: a held-back one finished
    within PT_TEARDOWN_YIELD_MAX_MS (plus 1 s)."""
    old = g.parallel(N_OLD, lambda i: ctx.create(metadata={"giga_yield": f"old{i}"})[0])
    # Every host's pool is the same /16, so an address is only a deleted sandbox's on the host that held it.
    old_ips = {(_host(ctx, sid), ip): sid for sid, ip in zip(old, g.parallel(N_OLD, lambda i: _ip(ctx, old[i])))}

    def wave(i):
        if i < N_OLD:
            t0 = time.monotonic()
            code = ctx.delete(old[i])
            return ("delete", old[i], code, time.monotonic() - t0)
        try:
            return ("create", ctx.create(metadata={"giga_yield": f"new{i - N_OLD}"})[0], None, 0)
        except Fail as e:
            return ("create", None, str(e)[:200], 0)

    res = g.parallel(N_OLD + N_NEW, wave)
    deleted_at = time.monotonic()
    bad = [(sid, code) for kind, sid, code, _ in res if kind == "delete" and code not in (200, 202, 204, 404)]
    if bad:
        raise Fail(f"{len(bad)} of {N_OLD} deletes beside the creates failed: {bad[:2]}")
    failed = [why for kind, sid, why, _ in res if kind == "create" and not sid]
    if failed:
        raise Fail(f"{len(failed)} of {N_NEW} creates beside {N_OLD} deletes failed: {failed[:2]}")
    new = [sid for kind, sid, _, _ in res if kind == "create"]
    ctx.metric("delete_answer_max_ms", round(max(d for kind, _, _, d in res if kind == "delete") * 1000))

    # Created while the deletes' teardowns may still be held back on their hosts.
    after = g.parallel(N_AFTER, lambda i: ctx.create(metadata={"giga_yield": f"after{i}"})[0])

    def gone(sid):
        end = time.monotonic() + GONE_MAX_S
        while time.monotonic() < end:
            code, b, _ = ctx.req("GET", f"/v1/sandboxes/{sid}", timeout=20)
            if code == 404 or (code == 200 and isinstance(b, dict) and b.get("state") in ("deleted", "destroyed")):
                return True
            time.sleep(0.5)
        return False

    lingering = [sid for sid, ok in zip(old, g.parallel(N_OLD, lambda i: gone(old[i]))) if not ok]
    if lingering:
        raise Fail(f"{len(lingering)} deleted sandboxes still read live {GONE_MAX_S}s after the delete: {lingering[:3]}")

    up = new + after
    ips = {}

    def probe(sid):
        out = _ip(ctx, sid)
        v = reach_verdict(ctx.exec(sid, ["sh", "-c", REACH], timeout_ms=40000, check_rc=False)[0])
        if v == "none":
            ctx.note(f"{sid}: no public address answered on 443; once more")
            v = reach_verdict(ctx.exec(sid, ["sh", "-c", REACH], timeout_ms=40000, check_rc=False)[0])
        return sid, out, v

    for sid, ip, v in g.parallel(len(up), lambda i: probe(up[i])):
        if not ip:
            raise Fail(f"{sid}: no IPv4 address on eth0")
        if ip in ips:
            raise Fail(f"{sid} and {ips[ip]} both hold {ip}")
        # A deleted sandbox's address goes back to its host's pool only after its TAP is torn down; one handed out
        # within seconds of the delete would meet that TAP's peer elements and egress rules.
        host = _host(ctx, sid)
        gone_sid = old_ips.get((host, ip)) if host else None
        if gone_sid:
            raise Fail(f"{sid}, created beside or right after the deletes, holds {ip}, deleted {gone_sid}'s address on its host")
        ips[ip] = sid
        if v == "none":
            raise Fail(f"{sid}, created beside or right after deletes, cannot reach the internet")
    ctx.metric("yield_new_up", len(up))

    hosts = g.target_hosts(ctx)
    if not hosts:
        ctx.note("no host access: the teardown lines and PT_TEARDOWN_YIELD not read")
        ctx.metric("yield_hosts_read", 0)
        return {"deleted": N_OLD, "created": len(up)}
    # A held teardown finishes within its bound: give it the bound plus the margin from the deletes, then judge.
    read, totals = 0, {}
    for host, key in hosts:
        while True:
            r = g._ssh(host, key, host_cmd(old), 60)
            state = parse_host(r.stdout)
            if state is None:
                ctx.note(f"{host}: not read ({(r.stderr or '').strip()[:120]})")
                break
            pending = [s for s, v in state["teardowns"].items() if v.get("mode") == "deferred" and "waited" not in v]
            if not pending or time.monotonic() > deleted_at + state["max_ms"] / 1000 + DEFERRED_MARGIN_S:
                break
            time.sleep(2)
        if state is None:
            continue
        read += 1
        out = judge_host(state, set(old))
        ctx.metric(f"yield_on_{host.split('@')[-1]}", int(state["yield"]))
        for k, v in out.items():
            totals[k] = max(totals.get(k, 0), v) if k.endswith("_ms") else totals.get(k, 0) + v
    ctx.metric("yield_hosts_read", read)
    for k, v in totals.items():
        ctx.metric(k, v)
    if read and not totals.get("teardowns_deferred"):
        # Placement and timing decide whether a delete met a restore on its own host; the run still judged
        # every delete, address and network above.
        ctx.note("no teardown was held back on the read hosts (flag off, or the deletes met no restore on their host)")
    return {"deleted": N_OLD, "created": len(up), **totals}
