"""flags.l2_bind_group_commit (host-agent l2_bind_group.go): VM starts queued on the host-wide anti-spoof lock commit
their TAP bindings together, one nftables transaction per round, declared and bound in one critical section before
any of them joins the bridge.

The check builds its own stateful template (so its creates restore), turns the flag on, creates BURST sandboxes at
once, and proves the bindings are right whichever way they were committed: every sandbox runs commands, every
sandbox's address is bound in its host's tap_ip set, and no host logged a failed batch or an anti-spoof disarm in the
window. It reports how many rounds grouped two or more starts. The flag is put back after (DELETE when it was never
stored)."""
from __future__ import annotations

import re
import shlex
import time
from concurrent.futures import ThreadPoolExecutor

import gutil as g
from checks_deep_template import BASE_IMAGE, create_bare, drop_template, wait_template
from core import Fail, Skip, check, clock, request_pause

FLAG = "flags.l2_bind_group_commit"
BURST = 8           # under the per-IP spawn burst of 20
BAKE_WAIT_S = 600   # a stateful template's capture reaches a host within minutes of the build
FLAG_SETTLE_S = 60  # app_config refreshes every ~20 s on each control plane; the hosts read it on their next heartbeat
ROUND_LINE = re.compile(r"\[perf\] l2iso bind-round taps=(\d+) took=(\d+)ms")
BAD_LINES = ("l2iso: batched bindings of", "reporting UNCOVERED", "anti-spoof EXEMPTS", "anti-spoof DISARMED")
EXEMPTS = "anti-spoof EXEMPTS"
BASELINE_S = 180  # the window before the PUT whose bad lines are the host's own, not this burst's
# The agent's line when the heartbeat turns the flag on (l2_bind_group.go noteL2BindGroupCommit).
ON_LINE = "committed as one batch per round = true"
# debian:12-slim has no iproute2; hostname (essential) lists the guest's addresses.
IP_PROBE = "hostname -I | tr ' ' '\\n' | grep -E '^[0-9]+[.]' | head -n 1"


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


def burst_failures(logs, baseline, taps):
    """The bad lines this burst is answerable for, as (host, line). An EXEMPTS line (logged every 60 s while ANY bridge
    port is uncovered, l2iso.go) counts only when it names one of the burst's TAPs; any other bad line counts only when
    the host did not already log it in the window before the flag was turned on."""
    out = []
    names = [re.compile(r"(?<![\w-])" + re.escape(t) + r"(?![\w-])") for t in taps]
    for host, text in logs.items():
        seen = baseline.get(host, set())
        for line in text.splitlines():
            if not any(b in line for b in BAD_LINES):
                continue
            if EXEMPTS in line:
                if any(n.search(line) for n in names):
                    out.append((host, line))
            elif line not in seen:
                out.append((host, line))
    return out


def taps_of(sets_by_host, ips):
    """The TAP each address is bound to in the hosts' tap_ip sets ("pt-clo-12" . 10.42.1.5)."""
    taps = set()
    for out in sets_by_host.values():
        for ip in ips:
            for m in re.finditer(r'"?(pt-[A-Za-z0-9-]+)"?\s*\.\s*' + re.escape(ip) + r"\b", out):
                taps.add(m.group(1))
    return taps


def _bad_grep(since, until=None):
    window = f"--since @{since}" + (f" --until @{until}" if until else "")
    return (f"sudo -n journalctl -u platinum-host-agent {window} --no-pager -o cat | grep -F "
            + " ".join(f"-e {shlex.quote(b)}" for b in BAD_LINES) + " || true")


def _on_hosts(ctx, cmd):
    """{host: stdout} of cmd on every host of the target."""
    return {host: g._ssh(host, key, cmd, 60).stdout for host, key in g.target_hosts(ctx)}


@check("sandbox.l2_bind_group_commit", "sandbox", kind="correctness", cost="heavy", serial=True, needs=("fleet",))
def l2_bind_group_commit(ctx):
    """With flags.l2_bind_group_commit on, BURST creates at once of a stateful template it builds: every one runs
    commands, its address is bound in its host's tap_ip set, and no host logged a failed batch or an anti-spoof
    disarm. Needs the operator credential and host access. Reports l2_bind_rounds_grouped and l2_bind_round_taps_max."""
    admin = _admin_key(ctx)
    if not admin:
        raise Skip("needs the operator credential (meta.admin_key_file) to set flags.l2_bind_group_commit")
    if not g.target_hosts(ctx):
        raise Skip("no host access (meta.hosts_ssh / meta.host_ssh / TWIN_HOST): the bindings are read on the hosts")
    if ctx.created + BURST + 4 > ctx.t.budget_sandboxes:
        raise Skip("sandbox budget")
    name = f"giga-l2grp-{ctx.run_id.lower()}"[:64]
    code, b, _ = ctx.req("POST", "/v1/templates/from-spec", {
        "name": name, "base_image": BASE_IMAGE, "size_mb": 1024, "default_ram_mb": 512, "capture": "stateful",
    }, timeout=120)
    tid = (b or {}).get("id") if isinstance(b, dict) else None
    if code not in (200, 202) or not tid:
        raise Fail(f"from-spec -> {code}: {str(b)[:200]}")
    was_set, old = False, None
    flag_set = False
    ids = []
    try:
        was_set, old = _stored(ctx, admin)
        st = wait_template(ctx, tid, 900)
        if st != "ready":
            raise Fail(f"from-spec build ended {st}")
        ready_at = clock()
        while True:  # until a host holds the capture: one create restores
            sid, sb = create_bare(ctx, name)
            ctx.delete(sid)
            if sb.get("via") == "restore":
                break
            if clock() - ready_at > BAKE_WAIT_S:
                raise Fail(f"no create of {name} came up via restore in {BAKE_WAIT_S} s after the template was ready")
            time.sleep(20)
        since = int(time.time()) - 5  # before the PUT: the agents' "= true" line must fall in the window
        baseline = {h: set(out.splitlines()) for h, out in _on_hosts(ctx, _bad_grep(since - BASELINE_S, since)).items()}
        flag_set = True  # before the PUT: one that lands and then errors is still put back
        _put(ctx, admin, True)
        request_pause(ctx, FLAG_SETTLE_S)
        body = {"template": name, "wait": True, "metadata": {"giga_run": ctx.run_id}}

        def one(_):
            code, b, _ = ctx.req("POST", "/v1/sandboxes", body, timeout=180)
            return code, b if isinstance(b, dict) else {}

        with ThreadPoolExecutor(max_workers=BURST) as pool:
            results = list(pool.map(one, range(BURST)))
        for _, b in results:
            if b.get("id"):
                ctx.created += 1
                ctx.sandboxes.append(b["id"])
                ids.append(b["id"])
        bad = [(c, str(b)[:120]) for c, b in results if c not in (200, 201, 202) or not b.get("id")]
        if bad:
            raise Fail(f"{len(bad)} of {BURST} creates at once failed: {bad[:2]}")
        addrs = {}
        for sid in ids:
            ctx.wait_state(sid, {"running"}, timeout=180)
            out, _, _ = ctx.exec(sid, IP_PROBE, timeout_ms=30000, check_rc=False)
            ip = out.strip().splitlines()[-1].strip() if out.strip() else ""
            if not re.fullmatch(r"\d+\.\d+\.\d+\.\d+", ip):
                raise Fail(f"{sid} came up but does not run commands or has no eth0 address: {out[:120]!r}")
            addrs[sid] = ip
        sets = _on_hosts(ctx, "sudo -n nft list set bridge pt_l2_v1 tap_ip")
        unbound = [f"{sid} {ip}" for sid, ip in addrs.items()
                   if not any(re.search(r"\.\s+" + re.escape(ip) + r"\b", out) for out in sets.values())]
        if unbound:
            raise Fail(f"{len(unbound)} of {len(addrs)} sandboxes have no tap_ip binding on any host: {unbound[:3]}")
        logs = _on_hosts(ctx, f"sudo -n journalctl -u platinum-host-agent --since @{since} --no-pager -o cat | "
                              f"grep -F -e {shlex.quote('l2iso bind-round')} -e {shlex.quote(ON_LINE)} "
                              + " ".join(f"-e {shlex.quote(b)}" for b in BAD_LINES) + " || true")
        if not (was_set and old is True) and not any(ON_LINE in out for out in logs.values()):
            raise Fail(f"no host logged '{ON_LINE}' after the PUT: the flag never reached an agent, so the burst "
                       "proved nothing about grouped commits")
        bad = burst_failures(logs, baseline, taps_of(sets, addrs.values()))
        if bad:
            host, line = bad[0]
            raise Fail(f"{host} logged during the burst ({len(bad)} line(s) this burst answers for): {line[:240]}")
        rounds = [int(m.group(1)) for out in logs.values() for m in ROUND_LINE.finditer(out)]
        ctx.metric("l2_bind_rounds_grouped", len(rounds))
        ctx.metric("l2_bind_round_taps_max", max(rounds) if rounds else 1)
    finally:
        try:
            if flag_set:
                if was_set and isinstance(old, bool):
                    _put(ctx, admin, old)
                else:
                    _delete(ctx, admin)  # it was never set: back to the default, not a stored false
        finally:
            drop_template(ctx, tid)
