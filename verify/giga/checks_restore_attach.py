"""flags.restore_attach_fast (host-agent restore_attach_fast.go): a restore's attach step stops repeating per-VM work in
a burst. Its runner cache relay firewall check reads the host ruleset once per refresh and evaluates each VM outside the
lock, and its bridge join is one rtnetlink request instead of an `ip link set master` process.

The check turns the flag on, restores a few sandboxes at once, and reads every restore's attach-steps line on its host:
each says fast=true and join=...(native), and each sandbox runs commands (the restore's own hard gate already proved
the guest answers on its new address over the bridge). The flag is put back after."""
from __future__ import annotations

import re
import shlex
import time
from concurrent.futures import ThreadPoolExecutor

import gutil as g
from checks_deep_template import BASE_IMAGE, create_bare, drop_template, wait_template
from core import Fail, Skip, check, clock, request_pause

FLAG = "flags.restore_attach_fast"
BURST = 4
BAKE_WAIT_S = 600   # a stateful template's capture reaches a host within minutes of the build
FLAG_SETTLE_S = 60  # app_config refreshes every ~20 s on each control plane; the hosts read it on their next heartbeat
ATTACH_LINE = re.compile(r"\[perf\] (sbx_\S+) attach-steps egress=(\d+)ms meter=(\d+)ms relay=(\d+)ms l2=(\d+)ms "
                         r"join=(\d+)ms\((native|ip)\) fast=(true|false)")


def _admin_key(ctx):
    import os
    p = ctx.t.meta.get("admin_key_file")
    if not p or not os.path.exists(os.path.expanduser(p)):
        return None
    return open(os.path.expanduser(p)).read().strip() or None


def _set_flag(ctx, admin, value):
    code, b, _ = ctx.req("PUT", f"/internal/admin/config/{FLAG}", {"value": value}, retry_503=False,
                         headers={"Authorization": f"Bearer {admin}"})
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"PUT /internal/admin/config/{FLAG} {value} -> {code}: {str(b)[:160]}")
    return b.get("old")


def _stored_flag(ctx, admin):
    """(True, value) when the flag is stored, (False, None) when it is at its default (GET /internal/admin/config.json
    source "db" or "default")."""
    code, b, _ = ctx.req("GET", "/internal/admin/config.json", timeout=30, retry_503=False,
                         headers={"Authorization": f"Bearer {admin}"})
    rows = (b or {}).get("config") if code == 200 and isinstance(b, dict) else None
    if not isinstance(rows, list):
        raise Fail(f"GET /internal/admin/config.json -> {code}: {str(b)[:160]}")
    row = next((r for r in rows if isinstance(r, dict) and r.get("key") == FLAG), None)
    if row is None:
        raise Fail(f"GET /internal/admin/config.json has no {FLAG}: the control plane predates it")
    return (True, row.get("value")) if row.get("source") == "db" else (False, None)


def _unset_flag(ctx, admin):
    code, b, _ = ctx.req("DELETE", f"/internal/admin/config/{FLAG}", retry_503=False,
                         headers={"Authorization": f"Bearer {admin}"})
    if code not in (200, 204, 404):
        raise Fail(f"DELETE /internal/admin/config/{FLAG} -> {code}: {str(b)[:160]}")


def _attach_lines(ctx, since, ids):
    """Every attach-steps line for ids on any of the target's hosts: {sid: match}."""
    pat = "|".join(re.escape(i) for i in ids)
    found = {}
    for host, key in g.target_hosts(ctx):
        out = g._ssh(host, key, f"sudo -n journalctl -u platinum-host-agent --since @{since} --no-pager -o cat | "
                                f"grep -E {shlex.quote('(' + pat + ') attach-steps')} || true", 60).stdout
        for m in map(ATTACH_LINE.search, out.splitlines()):
            if m and m.group(1) in ids:
                found[m.group(1)] = m
    return found


@check("sandbox.restore_attach_fast", "sandbox", kind="correctness", cost="heavy", serial=True, needs=("fleet",))
def restore_attach_fast(ctx):
    """With flags.restore_attach_fast on, BURST creates at once of a stateful template it builds (so they restore): every one runs commands,
    every restore logs attach-steps with fast=true and a native bridge join, and at least one create restored.
    Needs the operator credential and host access. Reports restore_attach_ms_max and restore_attach_restores."""
    admin = _admin_key(ctx)
    if not admin:
        raise Skip("needs the operator credential (meta.admin_key_file) to set flags.restore_attach_fast")
    if not g.target_hosts(ctx):
        raise Skip("no host access (meta.hosts_ssh / meta.host_ssh / TWIN_HOST): the attach-steps lines are read on the hosts")
    if ctx.created + BURST + 4 > ctx.t.budget_sandboxes:
        raise Skip("sandbox budget")
    # Its own stateful template: the attach step runs only in a restore, and the target's own template need not have
    # a capture on every host (the lane's kortix-twin cold-booted all 4 creates at the gate on 2da0dfaa2, 2026-12-25).
    name = f"giga-attach-{ctx.run_id.lower()}"[:64]
    code, b, _ = ctx.req("POST", "/v1/templates/from-spec", {
        "name": name, "base_image": BASE_IMAGE, "size_mb": 1024, "default_ram_mb": 512, "capture": "stateful",
    }, timeout=120)
    tid = (b or {}).get("id") if isinstance(b, dict) else None
    if code not in (200, 202) or not tid:
        raise Fail(f"from-spec -> {code}: {str(b)[:200]}")
    was_set, old = _stored_flag(ctx, admin)
    flag_set = False
    ids = []
    try:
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
        flag_set = True  # before the PUT: one that lands and then errors is still put back
        _set_flag(ctx, admin, True)
        request_pause(ctx, FLAG_SETTLE_S)
        since = int(time.time()) - 60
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
        for sid in ids:
            ctx.wait_state(sid, {"running"}, timeout=180)
            out, _, _ = ctx.exec(sid, "echo attach-ok", timeout_ms=30000, check_rc=False)
            if "attach-ok" not in out:
                raise Fail(f"{sid} came up but does not run commands: {out[:120]!r}")
        restored = [b["id"] for _, b in results if b.get("via") == "restore"]
        if not restored:
            raise Fail(f"none of {BURST} creates of {body['template']} restored (via {[b.get('via') for _, b in results]}): "
                       "the attach step under test runs only in a restore")
        lines = g.until(lambda: (lambda f: f if all(s in f for s in restored) else None)(_attach_lines(ctx, since, restored)),
                        60, 5, "attach-steps lines")
        slow = []
        for sid in restored:
            m = lines[sid]
            if m.group(8) != "true" or m.group(7) != "native":
                raise Fail(f"{sid}: attach-steps says join=({m.group(7)}) fast={m.group(8)}: the flag did not reach its "
                           f"host, or the native join failed and fell back to ip")
            slow.append(sum(int(m.group(i)) for i in range(2, 7)))
        ctx.metric("restore_attach_restores", len(restored))
        ctx.metric("restore_attach_ms_max", max(slow))
    finally:
        try:
            if flag_set:
                if was_set and isinstance(old, bool):
                    _set_flag(ctx, admin, old)
                else:
                    _unset_flag(ctx, admin)  # it was never set: back to the default, not a stored false
        finally:
            drop_template(ctx, tid)
