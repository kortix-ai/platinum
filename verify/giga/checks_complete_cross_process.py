"""A burst of one org's waited creates runs whole with hosts.complete_cross_process on for that org (apps/api/src/bootOrgHint.ts, dbWake.ts, api/hosts.ts completeRunningInOneTrip).

A host reports a boot's completion to the control-plane process it long-polls. With the setting, the boot hint that lets
that report commit in one round trip is handed to the region's other processes (pt_boot_hint), and a one-trip
completion tells the other processes its events with a NOTIFY inside its own transaction, delivered at its COMMIT,
instead of a NOTIFY of its own behind it. That a report reaching a process that only heard of its boot from another
commits in one trip with the outcome of the ordinary path, that a peer hint of an org without the setting is never
tried, and that the in-commit NOTIFY goes out only with a transition that landed, is proven against a real database by
apps/api/src/api/hosts.complete-one-trip.int.test.ts; this check is the live test: waited creates through the deployed
API all come up running and answer, with the setting on.

With the operator key (meta.admin_key_file) the check turns the setting on for ITS OWN ORG only (PATCH
/internal/admin/org-overrides/<org>: createGateBatch, completePipelined, completeCrossProcess true; no other org's
creates change), waits 45 s for every control-plane process's config refresh, sends 12 waited creates at once in the
smallest shape, waits for each to run and runs one exec in each, then puts the override back, pass or fail. It fails
when a create is refused or fails, does not come up running, when two creates answer one id, or when an exec does not
answer. It reads GET /internal/admin/db-wake before and after (one process per answer, compared only for one pid) and
records the boot hints sent, noted and forgotten and the events told in a commit. Those are recorded, not judged: a lane
with one control-plane process has no peer to hear a hint, so no report there takes the peer path, and that is said in
a note, never a skip (the path itself is proven by the integration tests above). The region's wake
(flags.sandbox_events_db_wake) is read, never set: with it off the setting does nothing, and the note says so.

On production it never changes a setting: it runs as-is. Without the operator key, or on an API that has no such
setting yet, it runs AS-IS: the same burst, settings untouched, which must still run whole. Every sandbox is deleted.
"""
from __future__ import annotations

import os
import sys
from concurrent.futures import ThreadPoolExecutor

from core import Fail, check, request_pause

FEATURE_KEY = "hosts.complete_cross_process"
ORG_FIELDS = ("createGateBatch", "completePipelined", "completeCrossProcess")
BURST = 12           # under the per-IP spawn burst of 20
SETTLE_S = 45        # app_config refreshes every 20 s on every control-plane process
READS = 6            # db-wake reads before and after: each answers from one process behind the shared port


def _admin(ctx):
    p = ctx.t.meta.get("admin_key_file")
    return open(os.path.expanduser(p)).read().strip() if p and os.path.exists(os.path.expanduser(p)) else None


def _as(admin):
    return {"Authorization": f"Bearer {admin}"}


def _is_prod(ctx):
    host = str(ctx.t.api).split("://")[-1].split("/")[0]
    return ctx.t.name.startswith("prod") or host == "api.platinum.dev" or host.endswith(".api.platinum.dev")


def _has_key(ctx, admin):
    code, b, _ = ctx.req("GET", "/internal/admin/config.json", timeout=30, retry_503=False, headers=_as(admin))
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"GET /internal/admin/config.json -> {code}: {str(b)[:160]}")
    return any(isinstance(r, dict) and r.get("key") == FEATURE_KEY for r in b.get("config") or [])


def _patch_org(ctx, admin, org, body):
    code, b, _ = ctx.req("PATCH", f"/internal/admin/org-overrides/{org}", body, timeout=30, retry_503=False,
                         headers=_as(admin))
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"PATCH /internal/admin/org-overrides/{org} {body} -> {code}: {str(b)[:200]}")
    return b


def _undo_org(ctx, admin, org, old):
    """Puts each of ORG_FIELDS back as the org's entry had it before the PATCH: its old boolean, or unset."""
    old = old if isinstance(old, dict) else {}

    def undo():
        keep = {f: old[f] for f in ORG_FIELDS if isinstance(old.get(f), bool)}
        drop = [f for f in ORG_FIELDS if f not in keep]
        _patch_org(ctx, admin, org, {**({"set": keep} if keep else {}), **({"unset": drop} if drop else {})})
    return undo


def _org_entry(ctx, admin, org):
    """The org's limits.org_overrides entry before the check changes it, and whether the region's wake is on."""
    code, b, _ = ctx.req("GET", "/internal/admin/config.json", timeout=30, retry_503=False, headers=_as(admin))
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"GET /internal/admin/config.json -> {code}: {str(b)[:160]}")
    rows = {r.get("key"): r for r in b.get("config") or [] if isinstance(r, dict)}
    wake = (rows.get("flags.sandbox_events_db_wake") or {}).get("value")
    entry = ((rows.get("limits.org_overrides") or {}).get("value") or {}).get(org)
    return (entry if isinstance(entry, dict) else {}), wake is True


def _wake(ctx, admin):
    """{pid: snapshot} over READS reads of GET /internal/admin/db-wake (each answers from one process)."""
    seen = {}
    for _ in range(READS):
        code, b, _ = ctx.req("GET", "/internal/admin/db-wake", timeout=30, retry_503=False, headers=_as(admin))
        if code == 200 and isinstance(b, dict) and b.get("pid") is not None:
            seen[b["pid"]] = b
    return seen


def _judge(ctx, before, after):
    sent = told = 0
    for pid in sorted(set(before) & set(after)):
        b, a = before[pid].get("bootHints") or {}, after[pid].get("bootHints") or {}
        d = {k: (a.get(k) or 0) - (b.get(k) or 0) for k in ("sent", "noted", "forgotten", "eventsInCommit")}
        ctx.metric(f"cp_{pid}", d)
        sent += d["sent"]
        told += d["eventsInCommit"]
    ctx.metric("boot_hints_sent", sent)
    ctx.metric("events_told_in_commit", told)
    on = [p for p in after.values() if p.get("on")]
    if not on:
        ctx.note("the region's cross-process wake is off on the processes read (no listener): nothing to hand on")
    elif told == 0:
        ctx.note("no process read both before and after told a completion's events in its commit (the burst's reports "
                 "went to another process): the path ran unobserved")
    if len(set(before) | set(after)) < 2:
        ctx.note("one control-plane process answered: no peer to hear the boot hints on this target")


def _burst(ctx, n, admin=None, judge=False):
    before = _wake(ctx, admin) if admin else {}
    body = ctx.create_body(shape=(1, 512, ctx.t.shape[2]), wait=True)

    def one(_):
        c, b, ms = ctx.req("POST", "/v1/sandboxes", body, timeout=180, retry_503=False)
        if isinstance(b, dict) and b.get("id"):
            ctx.adopt(b["id"])
        return c, (b if isinstance(b, dict) else {}), ms

    with ThreadPoolExecutor(max_workers=n) as pool:
        made = list(pool.map(one, range(n)))
    bad = [(c, str(b)[:160]) for c, b, _ in made if c not in (200, 201, 202) or not b.get("id")]
    if bad:
        raise Fail(f"{len(bad)} of {n} waited creates sent at once were not created: {bad[:2]}")
    ids = [b["id"] for _, b, _ in made]
    if len(set(ids)) != n:
        raise Fail(f"{n} creates answered {len(set(ids))} distinct ids")
    for _, b, _ in made:
        if b.get("state") != "running":
            ctx.wait_state(b["id"], {"running"}, timeout=180)

    def run(sid):
        out, _, _ = ctx.exec(sid, ["sh", "-c", "echo ok"], timeout_ms=30000)
        return sid, out

    with ThreadPoolExecutor(max_workers=n) as pool:
        ran = list(pool.map(run, ids))
    wrong = [(sid, out[:80]) for sid, out in ran if "ok" not in out]
    if wrong:
        raise Fail(f"{len(wrong)} of {n} execs did not answer: {wrong[:2]}")
    if admin and judge:
        _judge(ctx, before, _wake(ctx, admin))
    ms = sorted(m for _, _, m in made)
    ctx.metric("burst_creates", n)
    ctx.metric("create_ms_p50", round(ms[len(ms) // 2]))
    ctx.metric("create_ms_max", round(ms[-1]))
    return f"{n} waited creates at once all ran and each answered one exec; create p50 {ms[len(ms) // 2]:.0f} ms, max {ms[-1]:.0f} ms"


def _as_is(ctx, why):
    ctx.metric("mode", "as-is")
    ctx.metric("as_is_reason", why)
    ctx.reserve(BURST)
    try:
        return f"as-is ({why}): " + _burst(ctx, BURST)
    finally:
        with ctx.cleanup_phase():
            for sid in list(ctx.sandboxes):
                ctx.delete(sid)


@check("create.complete_cross_process_burst", "lifecycle", kind="correctness", cost="heavy", serial=True, needs=("fleet",))
def create_complete_cross_process_burst(ctx):
    """With createGateBatch, completePipelined and completeCrossProcess on for the check's org, 12 waited creates sent at
    once all come up running and each answers one exec; the override goes back."""
    admin = _admin(ctx)
    if not admin:
        return _as_is(ctx, "no operator key (meta.admin_key_file): the settings cannot be read or set")
    if not _has_key(ctx, admin):
        return _as_is(ctx, f"{FEATURE_KEY} is not a config key on this API (a release before it)")
    if _is_prod(ctx):
        return _as_is(ctx, "production: the check never changes a setting there")
    code, me, _ = ctx.req("GET", "/v1/me")
    org = me.get("orgId") if code == 200 and isinstance(me, dict) else None
    if not org:
        raise Fail(f"GET /v1/me -> {code}: no orgId to scope the override to")
    ctx.reserve(BURST)
    # The undo is made BEFORE the PATCH, from the entry as it is: a PATCH that commits but whose answer is lost goes back too.
    before_entry, wake_on = _org_entry(ctx, admin, org)
    ctx.metric("sandbox_events_db_wake", wake_on)
    if not wake_on:
        ctx.note("flags.sandbox_events_db_wake is off on this target: the setting hands nothing between processes here")
    undo = _undo_org(ctx, admin, org, before_entry)
    try:
        _patch_org(ctx, admin, org, {"set": {f: True for f in ORG_FIELDS}})
        ctx.metric("org_override", {f: True for f in ORG_FIELDS})
        request_pause(ctx, SETTLE_S)
        return _burst(ctx, BURST, admin, judge=True)
    finally:
        failing = sys.exc_info()[1] is not None
        try:
            if undo:
                try:
                    undo()
                except Exception as e:  # the burst's own failure is the one reported; a failed restore is still said
                    if not failing:
                        raise
                    ctx.note(f"restoring the override also failed: {e}")
        finally:
            with ctx.cleanup_phase():
                for sid in list(ctx.sandboxes):
                    ctx.delete(sid)
