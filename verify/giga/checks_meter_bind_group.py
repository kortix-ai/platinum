"""flags.meter_bind_group_commit (host-agent netmeter_group.go): VM starts queued on the egress meter lock create
their meter bindings together, one nftables transaction per round, each start returning only once its counter and
its address's element exist.

The check builds its own stateful template (so its creates restore), turns the flag on, creates BURST sandboxes at
once, and proves every one is metered: it runs commands, and on its host the meter's m4 map points its address at a
counter named for it (eg_<sandbox id>_<epoch>) that exists. No host may log a failed batch or a failed bind in the
window. It reports how many rounds grouped two or more starts. The flag is put back after (DELETE when it was never
stored)."""
from __future__ import annotations

import re
import shlex
import threading
import time
from concurrent.futures import ThreadPoolExecutor

import gutil as g
from checks_deep_template import BASE_IMAGE, create_bare, drop_template, wait_template
from core import Fail, Skip, check, clock, request_pause

FLAG = "flags.meter_bind_group_commit"
BURST = 10          # under the per-IP spawn burst of 20, released together; up to MAX_BURSTS of them per run
MAX_BURSTS = 3      # a burst whose starts happened not to share a round is run again, up to this many in all
BAKE_WAIT_S = 600   # a stateful template's capture reaches a host within minutes of the build
FLAG_SETTLE_S = 60  # app_config refreshes every ~20 s on each control plane; the hosts read it on their next heartbeat
ROUND_LINE = re.compile(r"\[perf\] netmeter bind-round taps=(\d+) took=(\d+)ms sandboxes=(\S+)")
BAD_LINES = ("[netmeter] batched bindings of", "[netmeter] WARN bind ")
# The agent's line when the heartbeat turns the flag on (netmeter_group.go noteMeterBindGroupCommit).
ON_LINE = "meter bindings committed as one batch per round = true"
# debian:12-slim has no iproute2; hostname (essential) lists the guest's addresses.
IP_PROBE = "hostname -I | tr ' ' '\\n' | grep -E '^[0-9]+[.]' | head -n 1"
STATE = "sudo -n nft list map inet pt_meter m4; sudo -n nft list counters table inet pt_meter | grep -oE 'counter [A-Za-z0-9_]+'"


def _admin_key(ctx):
    import os
    p = ctx.t.meta.get("admin_key_file")
    if not p or not os.path.exists(os.path.expanduser(p)):
        return None
    return open(os.path.expanduser(p)).read().strip() or None


def _put(ctx, admin, value):
    code, b, _ = ctx.req("PUT", f"/internal/admin/config/{FLAG}", {"value": value}, retry_503=False,
                         headers={"Authorization": f"Bearer {admin}"})
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"PUT /internal/admin/config/{FLAG} {value} -> {code}: {str(b)[:160]}")


def _delete(ctx, admin):
    code, b, _ = ctx.req("DELETE", f"/internal/admin/config/{FLAG}", retry_503=False,
                         headers={"Authorization": f"Bearer {admin}"})
    if code not in (200, 204, 404):
        raise Fail(f"DELETE /internal/admin/config/{FLAG} -> {code}: {str(b)[:160]}")


def _stored(ctx, admin):
    """(True, value) when the flag is stored, (False, None) at its default (config.json source "db" or "default")."""
    code, b, _ = ctx.req("GET", "/internal/admin/config.json", timeout=30, retry_503=False,
                         headers={"Authorization": f"Bearer {admin}"})
    rows = (b or {}).get("config") if code == 200 and isinstance(b, dict) else None
    if not isinstance(rows, list):
        raise Fail(f"GET /internal/admin/config.json -> {code}: {str(b)[:160]}")
    row = next((r for r in rows if isinstance(r, dict) and r.get("key") == FLAG), None)
    if row is None:
        raise Fail(f"GET /internal/admin/config.json has no {FLAG}: the control plane predates it")
    return (True, row.get("value")) if row.get("source") == "db" else (False, None)


def burst_failures(logs, sids):
    """The bad lines this burst is answerable for, as (host, line): a failed bind ("[netmeter] WARN bind <sandbox>
    tap=...", also logged by every 60 s reconcile for any VM with an address conflict) or a failed batch ("[netmeter]
    batched bindings of N TAPs failed (...); binding each on its own: <sandbox>,<sandbox>,...") counts only when it names
    one of the burst's sandboxes."""
    out = []
    names = [re.compile(r"(?<![\w-])" + re.escape(s) + r"(?![\w-])") for s in sids]
    for host, text in logs.items():
        for line in text.splitlines():
            if any(b in line for b in BAD_LINES) and any(n.search(line) for n in names):
                out.append((host, line))
    return out


def grouped_rounds(logs, sids):
    """The rounds of two or more starts that bound at least one of sids: [(taps, [ids])]."""
    mine = set(sids)
    rounds = []
    for text in logs.values():
        for m in ROUND_LINE.finditer(text):
            ids = m.group(3).split(",")
            if int(m.group(1)) >= 2 and mine.intersection(ids):
                rounds.append((int(m.group(1)), ids))
    return rounds


def _on_hosts(ctx, cmd):
    return {host: g._ssh(host, key, cmd, 60).stdout for host, key in g.target_hosts(ctx)}


def metered(state, sid, ip):
    """Does one host's STATE output map ip to an existing counter named for sid?"""
    m = re.search(re.escape(ip) + r'\s*:\s*"?(eg_' + re.escape(sid) + r'_[0-9a-f]{8})"?', state)
    return bool(m) and re.search(r"counter " + re.escape(m.group(1)) + r"\b", state) is not None


def probe_budget(budget, created):
    """How many single creates the wait for a restorable capture may make: what the budget leaves after every burst."""
    return budget - created - BURST * MAX_BURSTS


def wait_for_restore(create_once, max_probes, timeout=BAKE_WAIT_S, step=20, now=None, sleep=time.sleep):
    """Creates one sandbox at a time (create_once() -> its "via", the sandbox already deleted) until one restores.
    Fails once it has made max_probes creates (the rest of the budget is the bursts') or after timeout seconds."""
    now = now or clock
    t0, probes = now(), 0
    while True:
        if probes >= max_probes:
            raise Fail(f"no create came up via restore in {probes} single creates, the most the sandbox budget leaves "
                       f"beside {MAX_BURSTS} bursts of {BURST}: the template's capture did not reach a host")
        probes += 1
        if create_once() == "restore":
            return probes
        if now() - t0 > timeout:
            raise Fail(f"no create came up via restore in {timeout} s after the template was ready ({probes} creates)")
        sleep(step)


def check_burst_budget(created, budget, i):
    """A burst may start only when all BURST of its creates fit the sandbox budget."""
    if created + BURST > budget:
        raise Fail(f"burst {i}: {BURST} more creates would take the check past its sandbox budget ({created} of {budget} made)")


def run_bursts(burst, max_bursts=MAX_BURSTS):
    """Runs burst(1), burst(2), ... until one returns a grouped round for its sandboxes, at most max_bursts: (rounds,
    bursts run). Every burst is held to correctness (burst raises Fail on an unmetered sandbox or a bad line naming
    one). Grouping itself is only recorded: on the lane's hosts meter binds rarely contend (pre-prod gate on
    2d5c3b565, 2026-12-25: none in 3 bursts of 10, with the l2 group-commit check passing on the same lane), so zero
    grouped rounds is a metric, not a failure."""
    rounds = []
    for i in range(1, max_bursts + 1):
        rounds = burst(i)
        if rounds:
            return rounds, i
    return rounds, max_bursts


@check("sandbox.meter_bind_group_commit", "sandbox", kind="correctness", cost="heavy", serial=True, needs=("fleet",))
def meter_bind_group_commit(ctx):
    """With flags.meter_bind_group_commit on, BURST creates at once of a stateful template it builds: every one runs
    commands and its host's meter maps its address to an existing counter named for it, and no host logged a failed
    batch or bind. Needs the operator credential and host access. Reports meter_bind_rounds_grouped and
    meter_bind_round_taps_max."""
    admin = _admin_key(ctx)
    if not admin:
        raise Skip("needs the operator credential (meta.admin_key_file) to set flags.meter_bind_group_commit")
    if not g.target_hosts(ctx):
        raise Skip("no host access (meta.hosts_ssh / meta.host_ssh / TWIN_HOST): the meter is read on the hosts")
    if ctx.created + BURST * MAX_BURSTS + 4 > ctx.t.budget_sandboxes:
        raise Skip("sandbox budget")
    name = f"giga-mgrp-{ctx.run_id.lower()}"[:64]
    code, b, _ = ctx.req("POST", "/v1/templates/from-spec", {
        "name": name, "base_image": BASE_IMAGE, "size_mb": 1024, "default_ram_mb": 512, "capture": "stateful",
    }, timeout=120)
    tid = (b or {}).get("id") if isinstance(b, dict) else None
    if code not in (200, 202) or not tid:
        raise Fail(f"from-spec -> {code}: {str(b)[:200]}")
    was_set, old = False, None
    flag_set = False
    try:
        was_set, old = _stored(ctx, admin)
        st = wait_template(ctx, tid, 900)
        if st != "ready":
            raise Fail(f"from-spec build ended {st}")
        def probe():  # one create of the template, deleted at once: did it restore?
            sid, sb = create_bare(ctx, name)
            ctx.delete(sid)
            return sb.get("via")

        # Until a host holds the capture, within what the budget leaves beside the bursts.
        wait_for_restore(probe, probe_budget(ctx.t.budget_sandboxes, ctx.created))
        since = int(time.time()) - 5  # before the PUT: the agents' "= true" line must fall in the window
        flag_set = True  # before the PUT: one that lands and then errors is still put back
        _put(ctx, admin, True)
        request_pause(ctx, FLAG_SETTLE_S)
        flag_logs = _on_hosts(ctx, f"sudo -n journalctl -u platinum-host-agent --since @{since} --no-pager -o cat | "
                                   f"grep -F -e {shlex.quote(ON_LINE)} || true")
        if not (was_set and old is True) and not any(ON_LINE in out for out in flag_logs.values()):
            raise Fail(f"no host logged '{ON_LINE}' after the PUT: the flag never reached an agent, so a burst "
                       "would prove nothing about grouped meter binds")
        body = {"template": name, "wait": True, "metadata": {"giga_run": ctx.run_id}}

        def burst(i):
            """BURST creates released together; every one metered; no bad line naming them; its grouped rounds."""
            gate = threading.Barrier(BURST)

            def one(_):
                try:
                    gate.wait(timeout=60)  # every thread is up before any create is sent
                except threading.BrokenBarrierError:
                    pass
                code, b, _ = ctx.req("POST", "/v1/sandboxes", body, timeout=180)
                return code, b if isinstance(b, dict) else {}

            check_burst_budget(ctx.created, ctx.t.budget_sandboxes, i)
            started = int(time.time()) - 5
            mine = []
            try:
                with ThreadPoolExecutor(max_workers=BURST) as pool:
                    results = list(pool.map(one, range(BURST)))
                for _, b in results:
                    if b.get("id"):
                        ctx.created += 1
                        ctx.sandboxes.append(b["id"])
                        mine.append(b["id"])
                bad = [(c, str(b)[:120]) for c, b in results if c not in (200, 201, 202) or not b.get("id")]
                if bad:
                    raise Fail(f"burst {i}: {len(bad)} of {BURST} creates at once failed: {bad[:2]}")
                addrs = {}
                for sid in mine:
                    ctx.wait_state(sid, {"running"}, timeout=180)
                    out, _, _ = ctx.exec(sid, IP_PROBE, timeout_ms=30000, check_rc=False)
                    ip = out.strip().splitlines()[-1].strip() if out.strip() else ""
                    if not re.fullmatch(r"\d+\.\d+\.\d+\.\d+", ip):
                        raise Fail(f"burst {i}: {sid} came up but does not run commands or has no address: {out[:120]!r}")
                    addrs[sid] = ip
                states = _on_hosts(ctx, STATE)
                unmetered = [f"{sid} {ip}" for sid, ip in addrs.items() if not any(metered(x, sid, ip) for x in states.values())]
                if unmetered:
                    raise Fail(f"burst {i}: {len(unmetered)} of {len(addrs)} sandboxes have no meter binding on any host: "
                               f"{unmetered[:3]}")
                logs = _on_hosts(ctx, f"sudo -n journalctl -u platinum-host-agent --since @{started} --no-pager -o cat | "
                                      f"grep -F -e {shlex.quote('netmeter bind-round')} "
                                      f"-e {shlex.quote(BAD_LINES[0])} -e {shlex.quote(BAD_LINES[1])} || true")
                bad = burst_failures(logs, mine)
                if bad:
                    host, line = bad[0]
                    raise Fail(f"burst {i}: {host} logged ({len(bad)} line(s) naming its sandboxes): {line[:240]}")
                return grouped_rounds(logs, mine)
            finally:
                with ctx.cleanup_phase():
                    for sid in mine:
                        ctx.delete(sid)

        # Grouping is recorded, not required: meter binds rarely contend on the lane (run_bursts).
        rounds, bursts = run_bursts(burst)
        ctx.metric("meter_bind_bursts", bursts)
        ctx.metric("meter_bind_rounds_grouped", len(rounds))
        ctx.metric("meter_bind_round_taps_max", max((t for t, _ in rounds), default=0))
    finally:
        try:
            if flag_set:
                if was_set and isinstance(old, bool):
                    _put(ctx, admin, old)
                else:
                    _delete(ctx, admin)  # it was never set: back to the default, not a stored false
        finally:
            drop_template(ctx, tid)
