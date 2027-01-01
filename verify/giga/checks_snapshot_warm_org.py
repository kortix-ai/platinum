"""Warm capture is per org: a user snapshot is warm-captured, and a create from it restores the image, only for an org
whose snapshotWarmCapture override is on, else as flags.snapshot_warm_capture says (apps/api config.ts
snapshotWarmCaptureEnabled; the snapshot command's warmCapture and the clone's warmRestore; host-agent snapshot_warm.go).

snapshot.warm_org_scope judges the check's own org as the target has it, with nothing changed: its override if it has
one, else the flag (read with the operator credential; without one, the defaults: no override, the flag off). On the
load lane that is no override and the flag off, so the org's snapshot must not be built warm: no capture of it is
logged on its host within QUIET_S, and RESTORES creates from it each boot the snapshot's disk on their own (a boot id
each, none shared, none the source's), see the marker written before it and take a write. Where the org is expected
warm (the flag on, or the override on), the creates must instead share one boot id (checks_snapshot_warm.verdict).

Then, off production and with the operator credential, the org's override is set to the other answer (on the lane:
true, the flag staying off), and after SETTLE_S a second snapshot of the same source must be judged the other way: an
org opted in alone gets its image captured and its creates restored from it; an org opted out under the flag gets
neither. The override is put back as it was (removed when it had none). Without the operator credential, or on
production, the second half is reported as not run and the first half alone decides: never a Skip.
"""
import time

import gutil as g
import checks_snapshot_warm as w
from core import Fail, check, clock, request_pause

FIELD = "snapshotWarmCapture"
FLAG = w.FLAG
QUIET_S = 25      # a capture starts when the snapshot answers; its builder logs within ~2-4 s (Dev, the lane)
SETTLE_S = 45     # app_config refreshes every 20 s on every control-plane node; hosts hear it on the next 5 s heartbeat
# Before the first snapshot: every control-plane node has refreshed past a setting another serial check put back just
# before this one (snapshot.warm_restore turns the flag on and back): the node that takes the snapshot decides for it.
FRESH_S = 25
RESTORES = w.RESTORES


def _is_lane(ctx):
    """The load lane, where the check's org has no override of its own: one found there is a cut-short run's."""
    return ctx.t.name in ("lane", "lane-ns") or bool(ctx.t.meta.get("lane"))


def _is_prod(ctx):
    host = str(ctx.t.api).split("://")[-1].split("/")[0]
    return ctx.t.name.startswith("prod") or host == "api.platinum.dev" or host.endswith(".api.platinum.dev")


def expected_warm(flag, override):
    """Is an org warm-captured: its own boolean override, else the flag."""
    return override if isinstance(override, bool) else flag is True


def _state(ctx, admin, org):
    """(the flag's effective value, the org's own override or None), as the control plane serves them."""
    code, cfg, _ = ctx.req("GET", "/internal/admin/config.json", timeout=30, retry_503=False,
                           headers={"Authorization": f"Bearer {admin}"})
    rows = (cfg or {}).get("config") if isinstance(cfg, dict) else None
    if code != 200 or not isinstance(rows, list):
        raise Fail(f"GET /internal/admin/config.json -> {code}: {str(cfg)[:160]}")
    value = {r.get("key"): r.get("value") for r in rows if isinstance(r, dict)}
    entry = (value.get("limits.org_overrides") or {}).get(org)
    override = entry.get(FIELD) if isinstance(entry, dict) else None
    return value.get(FLAG) is True, override if isinstance(override, bool) else None


def _patch(ctx, admin, org, body):
    code, b, _ = ctx.req("PATCH", f"/internal/admin/org-overrides/{g.q(org)}", body, retry_503=False,
                         headers={"Authorization": f"Bearer {admin}"})
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"PATCH /internal/admin/org-overrides/{org} {body} -> {code}: {str(b)[:200]}")
    return b


def warm_lines(journal, sid, snap):
    """The host-agent's snapshot-warm lines about sid's snapshot snap (a capture, a skip, a failure)."""
    return [ln for ln in (journal or "").splitlines() if "snapshot-warm" in ln and f"{sid}/{snap}" in ln]


def cold_verdict(source_boot, marker, restores):
    """What is wrong with restores (parse_probe dicts) that must each be a cold boot of the snapshot's disk, or None."""
    for i, r in enumerate(restores, 1):
        if r["file"] != marker:
            return f"restore #{i} reads {r['file']!r} in {w.FILE}, the snapshot held {marker!r}"
        if r["write"] != "ok":
            return f"restore #{i}'s root filesystem took no write"
        if not r["boot"]:
            return f"restore #{i} has no boot id"
    boots = [r["boot"] for r in restores]
    if len(set(boots)) != len(boots):
        return (f"restores share a boot id ({boots}): they restored one warm image, for an org whose snapshots must "
                "not be warm-captured")
    if source_boot in boots:
        return "a restore shares the source's boot id: a memory image of the source, not a boot of its snapshot's disk"
    return None


def _snapshot(ctx, sid):
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/snapshot", {}, timeout=240)
    snap = (b or {}).get("id") if isinstance(b, dict) else None
    if code not in (200, 201, 202) or not snap:
        raise Fail(f"snapshot -> {code}: {str(b)[:160]}")
    g.until(lambda: snap in str(ctx.req("GET", f"/v1/sandboxes/{sid}/snapshots")[1]), 360, 2, f"snapshot {snap} listed")
    return snap


def _watch_quiet(ctx, sid, snap, since):
    """QUIET_S of the source's host journal: the snapshot-warm lines about snap seen in it (None without host
    access: the window passes all the same, so a capture that did run would be done before the creates)."""
    end = clock() + QUIET_S
    while True:
        out = w._host_journal(ctx, sid, since, f"{sid}/{snap}")
        if out is None:
            request_pause(ctx, max(0.0, end - clock()))
            return None
        lines = warm_lines(out, sid, snap)
        if lines or clock() > end:
            return lines
        request_pause(ctx, 3)


def _restores(ctx, snap, made, warm):
    """RESTORES waited creates from snap, each probed; the client's time to running by what they must be."""
    got = []
    for n in range(1, RESTORES + 1):
        ctx.reserve()
        t0 = clock()
        code, b, _ = ctx.req("POST", "/v1/sandboxes/from-snapshot?wait_for_state=running&wait_timeout_ms=60000",
                             {"snapshot_id": snap}, timeout=240)
        ms = (clock() - t0) * 1000
        nid = (b or {}).get("id") if isinstance(b, dict) else None
        if nid:
            ctx.adopt(nid)
            made.append(nid)
        if code != 201 or not nid or b.get("state") != "running":
            raise Fail(f"from-snapshot #{n} of {snap} -> {code}: {str(b)[:200]}")
        ctx.time("from_snapshot_warm_ms" if warm else "from_snapshot_cold_ms", ms)
        got.append(w.parse_probe(ctx.exec(nid, w.PROBE, timeout_ms=30000)[0]))
    return got


def _judge(ctx, sid, source_boot, marker, warm, label, since):
    """One snapshot of sid, taken now, judged as `warm` says: its host's capture and its creates' boot ids."""
    snap = _snapshot(ctx, sid)
    made = []
    try:
        # After the snapshot: what no create from it may see.
        ctx.exec(sid, f"echo after-{marker} >> {w.FILE} && echo after > {w.AFTER} && sync")
        if warm:
            w._await_capture(ctx, sid, snap, since)
        else:
            lines = _watch_quiet(ctx, sid, snap, since)
            if lines:
                raise Fail(f"{label}: its host considered a warm capture of {snap}: {lines[-1][:300]}")
            if lines is None:
                ctx.note(f"{label}: no host journal; no warm build is proven by the boot ids alone")
        got = _restores(ctx, snap, made, warm)
        bad = w.verdict(source_boot, marker, got) if warm else cold_verdict(source_boot, marker, got)
        if bad:
            raise Fail(f"{label}: {bad}")
        journal = w._host_journal(ctx, sid, since, "snapshot-warm restore")
        if journal is not None:
            logged = {m.group(1) for m in w.RESTORE_LINE.finditer(journal)}
            if warm and any(nid not in logged for nid in made):
                raise Fail(f"{label}: {[n for n in made if n not in logged]} logged no warm restore on their host")
            if not warm and any(nid in logged for nid in made):
                raise Fail(f"{label}: {[n for n in made if n in logged]} restored a warm image on their host")
        return {"warm": warm, "restores": len(made), "boots": len({r['boot'] for r in got})}
    finally:
        with ctx.cleanup_phase():
            for nid in made:  # now, not with the source: the next half makes its own
                try:
                    ctx.delete(nid)
                except Exception as e:  # noqa: BLE001
                    ctx.note(f"{nid} was not deleted: {e}")
                    continue
                if nid in ctx.sandboxes:
                    ctx.sandboxes.remove(nid)
            code, b, _ = ctx.req("DELETE", f"/v1/sandboxes/snapshots/{snap}")
            if code not in (200, 404):
                ctx.metric("snapshot_cleanup_failed", f"{snap} -> {code}: {str(b)[:120]}")


@check("snapshot.warm_org_scope", "snapshot", kind="correctness", cost="heavy", serial=True)
def snapshot_warm_org_scope(ctx):
    """A user snapshot of an org is warm-built and restored warm only as the org's snapshotWarmCapture override (else
    flags.snapshot_warm_capture) says: on the lane, no override and the flag off, no capture of it and cold creates;
    with the operator key off production, the org opted in alone gets warm creates, and its override is put back."""
    code, me, _ = ctx.req("GET", "/v1/auth/me", retry_503=False)
    org = (me or {}).get("orgId") if code == 200 and isinstance(me, dict) else None
    if not org:
        raise Fail(f"GET /v1/auth/me -> {code}: {str(me)[:160]}")
    admin = w._admin(ctx)
    flag, override = _state(ctx, admin, org) if admin else (False, None)
    if admin and override is not None and _is_lane(ctx) and not _is_prod(ctx):
        # A run killed in its second half leaves the override set, and every later run would judge (and put back)
        # that instead of the lane's state, with every snapshot of the org warm-built in between.
        _patch(ctx, admin, org, {"unset": [FIELD]})
        ctx.note(f"a {FIELD}={override} left on the lane's org by a cut-short run was removed")
        override = None
    t_state = clock()
    first = expected_warm(flag, override)
    ctx.metric("warm_org_flag", flag if admin else "unread (defaults assumed)")
    ctx.metric("warm_org_override", "unset" if override is None else override)
    out = {}
    put_back = None
    patched = False
    try:
        since = time.time() - 2
        sid = w._source(ctx)
        marker = f"warm-org-{ctx.run_id}-{int(time.time())}"
        ctx.exec(sid, f"echo {marker} > {w.FILE} && sync")
        ctx.exec(sid, f"setsid sleep {w.SLEEPER} </dev/null >/dev/null 2>&1 & echo started")
        src = w.parse_probe(ctx.exec(sid, w.PROBE, timeout_ms=30000)[0])
        if src["proc"] != "alive" or not src["boot"]:
            raise Fail(f"the source's own probe reads {src}: its `sleep {w.SLEEPER}` did not start")
        request_pause(ctx, max(0.0, FRESH_S - (clock() - t_state)))
        label = (f"org {org} as it is (override {'unset' if override is None else override}, "
                 f"flag {flag if admin else 'unread: no operator key, assumed off'})")
        out["as_is"] = _judge(ctx, sid, src["boot"], marker, first, label, since)
        if not admin:
            ctx.note("no operator key: the org's override was not turned the other way (judged as it is only)")
            return out
        if _is_prod(ctx):
            ctx.note("production: the org's override is never changed there (judged as it is only)")
            return out
        second = not first
        patched = True
        _patch(ctx, admin, org, {"set": {FIELD: second}})
        request_pause(ctx, SETTLE_S)
        since = time.time() - 2
        marker = f"warm-org2-{ctx.run_id}-{int(time.time())}"
        ctx.exec(sid, f"echo {marker} > {w.FILE} && rm -f {w.AFTER} && sync")
        out["override_" + ("on" if second else "off")] = _judge(
            ctx, sid, src["boot"], marker, second, f"org {org} with its override {second} (flag {flag})", since)
        return out
    finally:
        with ctx.cleanup_phase():
            if patched:  # first: a teardown past the cleanup budget must not leave the org's setting changed
                try:
                    _patch(ctx, admin, org, {"set": {FIELD: override}} if isinstance(override, bool) else {"unset": [FIELD]})
                except Exception as e:  # noqa: BLE001 - Fail, or the cleanup budget's Incomplete
                    put_back = e
                    ctx.note(f"{FIELD} was not put back for {org} ({e}); set it by hand")
            for s in list(ctx.sandboxes):
                ctx.delete(s)
        if put_back is not None:
            raise Fail(f"{FIELD} was left changed for {org}: {put_back}")
