"""Stateful templates (docs/templates.md#start-sandboxes-with-processes-running): a template built
from code with capture "stateful" is captured, memory included, once its capture condition passes,
and sandboxes created from it start from that capture with the template's process already running.

The template's entrypoint sleeps 20 s, then writes a random marker to /dev/shm (RAM) and becomes a
long sleep under the same PID. A cold boot cannot show that marker sooner than 20 s after it boots,
so a marker that answers the first exec within a few seconds of the create came from the capture.
"""
from __future__ import annotations

import time
from concurrent.futures import ThreadPoolExecutor

from checks_deep_template import BASE_IMAGE, create_bare, drop_template, wait_template
import json
import os

import gutil as g
from core import Fail, Skip, check, clock, request_pause

WARM_AFTER_S = 20
ENTRYPOINT = (f"sleep {WARM_AFTER_S}; echo $$ > /dev/shm/giga-warm-pid; "
              "head -c 16 /dev/urandom | od -An -tx1 | tr -d ' \\n' > /dev/shm/giga-warm; exec sleep 2147483647")
PROBE = ("cat /dev/shm/giga-warm 2>/dev/null; echo; p=$(cat /dev/shm/giga-warm-pid 2>/dev/null); "
         "[ -n \"$p\" ] && kill -0 \"$p\" 2>/dev/null && echo \"alive $p $(tr '\\0' ' ' < /proc/$p/cmdline)\"")
BAKE_WAIT_S = 600


def _marker(ctx, sid, t0, deadline_s):
    """(marker, alive-line, ms from t0) once the marker is readable, or None by deadline_s after t0."""
    while clock() - t0 < deadline_s:
        out, _, _ = ctx.exec(sid, PROBE, timeout_ms=15000, check_rc=False)
        lines = [ln.strip() for ln in out.splitlines() if ln.strip()]
        if lines and len(lines[0]) == 32:
            return lines[0], (lines[1] if len(lines) > 1 else ""), (clock() - t0) * 1000
        time.sleep(1)
    return None


@check("template.stateful_capture_warm_spawn", "template", kind="correctness", cost="heavy", needs=("fleet",))
def stateful_capture_warm_spawn(ctx):
    """POST /v1/templates/from-spec with capture "stateful" and capture_condition {cmd} (the body the
    SDKs' Template.stateful() sends): the template row keeps the capture; once a host holds the warm
    capture, a create answers via "restore" and its first exec already reads the marker the
    entrypoint wrote 20 s into the builder's life, with that process alive under its PID. Times
    stateful_spawn_ready_ms (create call to marker readable) and stateful_bake_wait_ms (template
    ready to the first warm create)."""
    name = f"giga-warm-{ctx.run_id.lower()}"[:64]
    code, b, _ = ctx.req("POST", "/v1/templates/from-spec", {
        "name": name, "base_image": BASE_IMAGE, "entrypoint": ENTRYPOINT, "size_mb": 1024, "default_ram_mb": 512,
        "capture": "stateful", "capture_condition": {"cmd": "test -s /dev/shm/giga-warm", "timeoutSec": 300},
    }, timeout=120)
    tid = (b or {}).get("id") if isinstance(b, dict) else None
    if code not in (200, 202) or not tid:
        raise Fail(f"from-spec -> {code}: {str(b)[:200]}")
    try:
        st = wait_template(ctx, tid, 900)
        if st != "ready":
            raise Fail(f"from-spec build ended {st}")
        code, t, _ = ctx.req("GET", f"/v1/templates/{tid}", timeout=30)
        if code != 200 or (t or {}).get("capture") != "stateful":
            raise Fail(f"the built template reads capture={(t or {}).get('capture')!r}: from-spec dropped the capture fields")
        ready_at = clock()
        cold = 0
        while True:
            t0 = clock()
            sid, sb = create_bare(ctx, name)
            if sb.get("via") == "restore":
                got = _marker(ctx, sid, t0, WARM_AFTER_S - 5)
                if not got:
                    raise Fail(f"{sid} came up via restore but its marker was not readable within "
                               f"{WARM_AFTER_S - 5} s: the capture did not carry /dev/shm")
                marker, alive, ms = got
                if not alive.startswith("alive ") or "sleep" not in alive:
                    raise Fail(f"{sid}: the entrypoint's process from the capture is not running ({alive!r})")
                ctx.metric("stateful_spawn_ready_ms", round(ms))
                ctx.metric("stateful_bake_wait_ms", round((t0 - ready_at) * 1000))
                ctx.metric("stateful_cold_spawns_before_warm", cold)
                ctx.delete(sid)
                return
            cold += 1
            ctx.delete(sid)
            if clock() - ready_at > BAKE_WAIT_S:
                raise Fail(f"no create came up via restore in {BAKE_WAIT_S} s after the template was ready "
                           f"({cold} cold boots): the warm capture was never made")
            time.sleep(20)
    finally:
        drop_template(ctx, tid)


BURST = 8                 # under the per-IP spawn burst of 20, so the rate limiter is not what this times
DENSIFY_SETTLE_S = 60     # the host densifies a new capture in the background (host-agent densify.go)
# A restore whose guest never answered waits ~20 s, then cold-boots: ~30 s. All 8 restores land on the one host
# holding the capture (placement ranks capture locality first), ~550 ms each alone, so 10 s still separates a
# slow burst from the dead-guest fallback without failing on a busy host.
RESTORE_CEILING_MS = 10000


def _timed_create(ctx, template):
    """One create of the template's defaults, waited to running: (ms, status, body). No bookkeeping:
    the caller records the ids on its own thread."""
    t0 = clock()
    code, b, _ = ctx.req("POST", "/v1/sandboxes", {"template": template, "wait": True,
                                                   "metadata": {"giga_run": ctx.run_id}}, timeout=180)
    return (clock() - t0) * 1000, code, b if isinstance(b, dict) else {}


@check("template.stateful_burst_restore", "template", kind="correctness", cost="heavy", serial=True, needs=("fleet",))
def stateful_burst_restore(ctx):
    """8 creates at once of a stateful template whose capture is on the host: each that restores comes up
    in under 10 s (none waits out an unreachable guest and falls back to a cold boot). Times
    burst_restore_create_p50_ms / _max_ms next to solo_restore_create_ms, the one-at-a-time restore."""
    if ctx.created + BURST + 4 > ctx.t.budget_sandboxes:
        raise Skip("sandbox budget")
    restore_densify = _densify_on(ctx)
    try:
        _stateful_burst_restore(ctx)
    finally:
        restore_densify()


CONFIG_SETTLE_S = 45  # app_config refreshes every 20 s on every control-plane node


def _densify_on(ctx):
    """With the operator key (meta.admin_key_file), turn templateDensify and restoreFastNet on for this
    run's org, so the capture below is densified on its host (host-agent densify.go) and its restores skip
    the shell MAC stamp (restoreCloneOpts); returns the undo. Without the key the check still runs, on a
    sparse capture with the stamp."""
    p = ctx.t.meta.get("admin_key_file")
    admin = open(os.path.expanduser(p)).read().strip() if p and os.path.exists(os.path.expanduser(p)) else None
    if not admin:
        ctx.metric("template_densify", "not set (no operator key)")
        return lambda: None
    code, me, _ = ctx.req("GET", "/v1/me")
    org = me.get("orgId") if code == 200 and isinstance(me, dict) else None
    if not org:
        raise Fail(f"GET /v1/me -> {code}")

    def patch(body):
        c, b = g.raw(ctx, "PATCH", f"/internal/admin/org-overrides/{org}", data=json.dumps(body).encode(), auth=False,
                     timeout=30, headers={"Authorization": f"Bearer {admin}", "Content-Type": "application/json"})
        b = g.jbody(b)
        if c != 200 or not isinstance(b, dict):
            raise Fail(f"PATCH org-overrides {body} -> {c}: {str(b)[:200]}")
        return b

    fields = ("templateDensify", "restoreFastNet")
    old = patch({"set": {f: True for f in fields}}).get("old") or {}
    ctx.metric("template_densify", True)
    ctx.metric("restore_fast_net", True)
    request_pause(ctx, CONFIG_SETTLE_S)

    def undo():
        back = {f: old[f] for f in fields if isinstance(old.get(f), bool)}
        patch({**({"set": back} if back else {}), "unset": [f for f in fields if f not in back]})
    return undo


def _stateful_burst_restore(ctx):
    name = f"giga-burst-{ctx.run_id.lower()}"[:64]
    code, b, _ = ctx.req("POST", "/v1/templates/from-spec", {
        "name": name, "base_image": BASE_IMAGE, "size_mb": 1024, "default_ram_mb": 512, "capture": "stateful",
    }, timeout=120)
    tid = (b or {}).get("id") if isinstance(b, dict) else None
    if code not in (200, 202) or not tid:
        raise Fail(f"from-spec -> {code}: {str(b)[:200]}")
    try:
        st = wait_template(ctx, tid, 900)
        if st != "ready":
            raise Fail(f"from-spec build ended {st}")
        ready_at = clock()
        while True:
            sid, sb = create_bare(ctx, name)
            ctx.delete(sid)
            if sb.get("via") == "restore":
                break
            if clock() - ready_at > BAKE_WAIT_S:
                raise Fail(f"no create came up via restore in {BAKE_WAIT_S} s after the template was ready")
            time.sleep(20)
        time.sleep(DENSIFY_SETTLE_S)
        solo_ms, code, sb = _timed_create(ctx, name)
        if code not in (200, 201, 202) or not sb.get("id"):
            raise Fail(f"solo create -> {code}: {str(sb)[:160]}")
        ctx.created += 1
        ctx.sandboxes.append(sb["id"])
        ctx.delete(sb["id"])
        with ThreadPoolExecutor(max_workers=BURST) as pool:
            results = list(pool.map(lambda _: _timed_create(ctx, name), range(BURST)))
        for _, _, body in results:
            if body.get("id"):
                ctx.created += 1
                ctx.sandboxes.append(body["id"])
        bad = [(c, str(body)[:120]) for _, c, body in results if c not in (200, 201, 202) or body.get("state") != "running"]
        if bad:
            raise Fail(f"{len(bad)} of {BURST} creates at once did not come up running: {bad[:2]}")
        restores = sorted(ms for ms, _, body in results if body.get("via") == "restore")
        cold = sorted(ms for ms, _, body in results if body.get("via") != "restore")
        ctx.metric("solo_restore_create_ms", round(solo_ms) if sb.get("via") == "restore" else None)
        ctx.metric("burst_restores", len(restores))
        ctx.metric("burst_restore_create_p50_ms", round(restores[len(restores) // 2]) if restores else None)
        ctx.metric("burst_restore_create_max_ms", round(restores[-1]) if restores else None)
        ctx.metric("burst_cold_create_max_ms", round(cold[-1]) if cold else None)
        if not restores:
            raise Fail(f"none of {BURST} creates at once restored from the capture (all cold-boot)")
        # A restore can report running with a dead disk: Dev 2026-12-04, restored guests whose first virtio-blk
        # request carried a garbage guest address answered every file read with EIO while the sandbox read
        # "running". The capture drops the guest's page cache, so these reads go to the disk.
        dead = []
        for _, _, body in results:
            if body.get("via") != "restore":
                continue
            out, rc, _ = ctx.exec(body["id"], "dirname /a/b && cat /bin/ls >/dev/null && echo DISK_OK",
                                  timeout_ms=15000, check_rc=False)
            if "DISK_OK" not in out:
                dead.append((body["id"], rc, out[:120]))
        ctx.metric("burst_restores_disk_dead", len(dead))
        if dead:
            raise Fail(f"{len(dead)} of {len(restores)} restored sandboxes cannot read their disk: {dead[:2]}")
        if restores[-1] > RESTORE_CEILING_MS:
            raise Fail(f"a restore in a burst of {BURST} took {restores[-1]:.0f} ms (ceiling {RESTORE_CEILING_MS}): "
                       f"restores {[round(x) for x in restores]}")
    finally:
        drop_template(ctx, tid)
