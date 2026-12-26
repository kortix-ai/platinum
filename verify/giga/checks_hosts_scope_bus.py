"""A burst of creates is admitted into its VM scopes without waiting on the agent's PID 1 connection setup
(PT_SCOPE_BUS_PREWARM).

Every native scope admission (a create's CH gate, and a restore's under PT_RESTORE_PRELAUNCH) goes through one
/run/systemd/private connection per agent, one job at a time, each bounded by 5 s (hosts/host-agent chscope_native.go).
A new agent has no connection; the first admission sets it up while the rest queue behind it. On the prod us-east OVH
host, 2026-12-26 06:24:31Z and 06:30:15Z, the first bench burst after an agent restart set it up inside the burst,
the setup was not answered within the 5 s, and all 25 (then 24) restores fell back to systemd-run at 5.0 s:
5771 ms p50 per sandbox on that host against 703 ms on the other. With PT_SCOPE_BUS_PREWARM=1 in a host's host.env
the agent opens the connection before it reports ready and a keeper holds it open (chscope_native_warm.go).

The check sends BURST creates at once and waits for each to run. With host access it reads, for each host, the
current agent's own journal (this boot, _PID of the unit's main process, so only lines since its start; its first
50 scope bus lines and its last 400): on a host whose agent
runs with the flag in effect (PT_SCOPE_BUS_PREWARM=1 and not PT_CH_PRELAUNCH=0) the agent must have logged
"native scope bus: opened before ready" ahead of its first native admission, and none of the burst's sandboxes may
have fallen back ("native ... scope unavailable"). A host without the flag reports its counts as the baseline. The
lane's deploy restarts every agent before the gate runs, so on the lane this burst is close to the first one after a
restart. The flag is read when the agent starts; the check reads it and never restarts an agent.
"""
from __future__ import annotations

import re
import shlex
from concurrent.futures import ThreadPoolExecutor

import gutil as g
from core import Fail, Skip, check

BURST = 8
HOST_READ = ("pid=$(systemctl show -p MainPID --value platinum-host-agent); env=$(tr '\\0' '\\n' < /proc/$pid/environ); "
             "if echo \"$env\" | grep -qx 'PT_SCOPE_BUS_PREWARM=1' && ! echo \"$env\" | grep -qx 'PT_CH_PRELAUNCH=0'; "
             "then echo on; else echo off; fi; "
             "lines() { journalctl -b -u platinum-host-agent _PID=$pid --no-pager -o cat "
             "| grep -E 'native scope bus: |native [A-Z]+ scope (admitted|unavailable)'; }; "
             "{ lines | head -50; lines | tail -400; } || true")
OPENED = "native scope bus: opened before ready"
NOT_NATIVE = "native scope bus: not opened at start (PT_SCOPE_BUS_PREWARM=1, but no native admission here"
ADMITTED = re.compile(r"(sbx_[0-9A-Za-z]+) native [A-Z]+ scope admitted")
FELL_BACK = re.compile(r"(sbx_[0-9A-Za-z]+) native [A-Z]+ scope unavailable, using systemd-run: (.*)$")


def parse_host(out):
    """{flag, opened_first, opened, admitted: [sid], fell_back: {sid: reason}} for one host's HOST_READ output: the
    agent's first 50 lines (opened_first: the start's open came before its first admission or fallback), then its
    last 400 (the burst's), which may repeat some of them."""
    lines = (out or "").splitlines()
    if not lines or lines[0].strip() not in ("on", "off"):
        raise Fail(f"host read answered {(out or '')[:80]!r}: want on/off, then the agent's scope bus lines")
    opened, opened_first, admitted, fell_back = False, False, [], {}
    flag = lines[0].strip() == "on"
    for line in lines[1:]:
        if NOT_NATIVE in line:  # the flag is set, but this host admits nothing natively (no pt-vms.slice)
            flag = False
            continue
        if OPENED in line:
            opened_first = opened_first or not (admitted or fell_back)
            opened = True
            continue
        m = ADMITTED.search(line)
        if m:
            if m.group(1) not in admitted:
                admitted.append(m.group(1))
            continue
        m = FELL_BACK.search(line)
        if m:
            fell_back[m.group(1)] = m.group(2).strip()
    return {"flag": flag, "opened": opened, "opened_first": opened_first,
            "admitted": admitted, "fell_back": fell_back}


def judge(per_host, sids):
    """Metrics for {host: parse_host(...)} and the burst's sandbox ids, or Fail when a flagged host did not open its
    connection before its first admission or one of the burst's sandboxes fell back to systemd-run there."""
    out = {"flag_on_hosts": 0, "flag_off_hosts": 0, "burst_admitted": 0, "burst_fell_back": 0,
           "fell_back_since_agent_start": 0}
    for host, h in sorted(per_host.items()):
        out["flag_on_hosts" if h["flag"] else "flag_off_hosts"] += 1
        out["burst_admitted"] += len([s for s in h["admitted"] if s in sids])
        burst_fb = {s: r for s, r in h["fell_back"].items() if s in sids}
        out["burst_fell_back"] += len(burst_fb)
        out["fell_back_since_agent_start"] += len(h["fell_back"])
        if not h["flag"]:
            continue
        if not h["opened"]:
            raise Fail(f"{host}: PT_SCOPE_BUS_PREWARM=1 but the agent never logged {OPENED!r}")
        if not h["opened_first"]:
            raise Fail(f"{host}: the agent admitted a scope before it opened its PID 1 connection at start")
        if burst_fb:
            sid, why = next(iter(sorted(burst_fb.items())))
            raise Fail(f"{host}: {len(burst_fb)} of the burst's admissions fell back to systemd-run with the connection "
                       f"opened at start (first: {sid}: {why[:120]})")
    return out


@check("hosts.scope_bus_open_at_start", "hosts", kind="correctness", cost="heavy", serial=True)
def hosts_scope_bus_open_at_start(ctx):
    """8 creates at once all run. With host access, on a host whose agent runs with PT_SCOPE_BUS_PREWARM=1 the agent
    opened its PID 1 connection before its first admission and none of the burst fell back to systemd-run; a host
    without it reports its fallbacks since its agent started as the baseline."""
    ctx.reserve(BURST)
    try:
        body = ctx.create_body(shape=(1, 512, ctx.t.shape[2]), wait=True)

        def one(_):
            c, b, _ = ctx.req("POST", "/v1/sandboxes", body, timeout=180, retry_503=False)
            if isinstance(b, dict) and b.get("id"):
                ctx.adopt(b["id"])
            return c, (b if isinstance(b, dict) else {})

        with ThreadPoolExecutor(max_workers=BURST) as pool:
            made = list(pool.map(one, range(BURST)))
        bad = [(c, str(b)[:120]) for c, b in made if c not in (200, 201, 202) or not b.get("id")]
        if bad:
            raise Fail(f"{len(bad)} of {BURST} creates failed: {bad[:2]}")
        sids = {b["id"] for _, b in made}
        for _, b in made:
            if b.get("state") != "running":
                ctx.wait_state(b["id"], {"running"}, timeout=180)
        hosts = g.target_hosts(ctx)
        if not hosts:
            ctx.note("no host access: the agents' scope bus lines were not read")
            return {"creates": BURST, "hosts_read": 0}
        per_host = {}
        for host, key in hosts:
            r = g._ssh(host, key, f"sudo -n sh -c {shlex.quote(HOST_READ)}", 60)
            if r.returncode != 0:
                raise Fail(f"{host}: the host read exited {r.returncode}: {(r.stderr or '').strip()[:200]}")
            per_host[host] = parse_host(r.stdout)
        if not any(h["admitted"] or h["fell_back"] for h in per_host.values()):
            raise Skip("no native scope admission was logged on the target's hosts (no prelaunch there)")
        out = judge(per_host, sids)
        for k, v in out.items():
            ctx.metric(k, v)
        ctx.note(f"flag on {out['flag_on_hosts']} host(s); {out['burst_admitted']} of the burst admitted natively, "
                 f"{out['burst_fell_back']} fell back")
        return {"creates": BURST, **out}
    finally:
        with ctx.cleanup_phase():
            for sid in list(ctx.sandboxes):
                ctx.delete(sid)
