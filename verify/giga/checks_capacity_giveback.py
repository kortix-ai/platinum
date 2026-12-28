"""A burst of one org's creates, each deleted as soon as it runs, gives all its hosts' room back with hosts.capacity_giveback_setwise on for that org (apps/api/src/scheduler.ts foldCapacityGivebacksSql).

With the setting a host's report of the org's delete writes the sandbox's given-back room as one row
(host_capacity_givebacks) instead of an UPDATE of the host's row, and the rows of a host are folded into its counters by
one statement per host per batch, or taken by the capacity recomputes. That every report commits with the host's row
held elsewhere, that two folds give back five reports' room, that a resent report gives back once, that rows a dead
process left are taken by the recomputes once, and that a host's counters equal its live sandboxes plus its
reservations plus its unfolded rows at every moment of random concurrent rounds, is proven against a real database by
apps/api/src/api/hosts.capacity-giveback.int.test.ts; this check is the live test: the board's pattern (create, use,
delete at once) runs whole with the setting on, and the room comes back.

With the operator key (meta.admin_key_file) the check turns the setting on for ITS OWN ORG only (PATCH
/internal/admin/org-overrides/<org>: createGateBatch and capacityGivebackSetwise true; no other org changes), its undo
made from the org's entry before the PATCH; waits 45 s for every control-plane process's config refresh; reads the
fleet's allocated vCPUs (GET /v1/admin/hosts) until they settle; sends 16 waited creates at once in the smallest shape;
as each answers, runs one exec in it and deletes it. It fails when a create does not come up running, an exec does not
answer, a delete does not answer 200, a deleted sandbox can still be read as live, or, on a fleet that settled before
the burst, when its allocated vCPUs are not back where they started within 60 s and then settle above it (room never
given back); a dip or a settle below it (room given back twice, or another tenant's box gone) is noted, not judged, as a
recompute puts a double give-back back within a cycle. The folds run right after each report; the recomputes take what
a fold missed within a cycle. On a fleet that does not settle (another tenant's churn) the return is recorded,
not judged, and a note says so. Then the override goes back, pass or fail. On production, without the operator key, or
on an API without the setting, it runs AS-IS (the same burst, settings untouched). It never skips.
"""
from __future__ import annotations

import os
import re
import sys
import time
from concurrent.futures import ThreadPoolExecutor

from core import Fail, check, request_pause

FEATURE_KEY = "hosts.capacity_giveback_setwise"
ORG_FIELDS = ("createGateBatch", "capacityGivebackSetwise")
BURST = 16           # under the per-IP spawn burst of 20
SETTLE_S = 45        # app_config refreshes every 20 s on every control-plane process
BACK_S = 60          # the room must be back within this, on a fleet that settled before the burst


def _admin(ctx):
    p = ctx.t.meta.get("admin_key_file")
    return open(os.path.expanduser(p)).read().strip() if p and os.path.exists(os.path.expanduser(p)) else None


def _as(admin):
    return {"Authorization": f"Bearer {admin}"}


def _is_prod(ctx):
    host = str(ctx.t.api).split("://")[-1].split("/")[0]
    return ctx.t.name.startswith("prod") or host == "api.platinum.dev" or host.endswith(".api.platinum.dev")


def _config(ctx, admin):
    code, b, _ = ctx.req("GET", "/internal/admin/config.json", timeout=30, retry_503=False, headers=_as(admin))
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"GET /internal/admin/config.json -> {code}: {str(b)[:160]}")
    return {r.get("key"): r for r in b.get("config") or [] if isinstance(r, dict)}


def _patch_org(ctx, admin, org, body):
    code, b, _ = ctx.req("PATCH", f"/internal/admin/org-overrides/{org}", body, timeout=30, retry_503=False,
                         headers=_as(admin))
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"PATCH /internal/admin/org-overrides/{org} {body} -> {code}: {str(b)[:200]}")
    return b


def _undo_org(ctx, admin, org, old):
    old = old if isinstance(old, dict) else {}

    def undo():
        keep = {f: old[f] for f in ORG_FIELDS if isinstance(old.get(f), bool)}
        drop = [f for f in ORG_FIELDS if f not in keep]
        _patch_org(ctx, admin, org, {**({"set": keep} if keep else {}), **({"unset": drop} if drop else {})})
    return undo


def _allocated(ctx, admin):
    """The fleet's allocated vCPUs (GET /v1/admin/hosts), or None when it cannot be read."""
    if not admin:
        return None
    code, b, _ = ctx.req("GET", "/v1/admin/hosts", timeout=30, retry_503=False, headers=_as(admin))
    rows = b if isinstance(b, list) else (b or {}).get("hosts") if isinstance(b, dict) else None
    if code != 200 or not isinstance(rows, list):
        return None
    return sum(int(h.get("cpu_allocated") or h.get("cpuAllocated") or 0) for h in rows if isinstance(h, dict))


def _settled(ctx, admin, reads=3, gap=3.0, limit=45.0):
    """The allocation the fleet settles on (3 equal reads in a row), or None when it does not within `limit` s."""
    end, run, last = time.time() + limit, 0, None
    while True:
        v = _allocated(ctx, admin)
        if v is None:
            return None
        run = run + 1 if v == last else 1
        last = v
        if run >= reads:
            return v
        if time.time() + gap > end:
            return None
        time.sleep(gap)


def _folds(ctx, admin):
    """{name: value} of the fold counters on the answering process's /metrics, or None."""
    if not admin:
        return None
    code, b, _ = ctx.req("GET", "/metrics", timeout=30, retry_503=False, raw=True, headers=_as(admin))
    text = b.decode("utf-8", "replace") if isinstance(b, (bytes, bytearray)) and code == 200 else ""
    out = {}
    for name, pat in (("folds", r'platinum_capacity_giveback_folds_total\{[^}]*\} (\d+)'),
                      ("rows", r'platinum_capacity_giveback_folded_total\{[^}]*\} (\d+)'),
                      ("failed", r'platinum_capacity_giveback_fold_failures_total\{[^}]*\} (\d+)')):
        m = re.search(pat, text)
        if m:
            out[name] = int(m.group(1))
    return out or None


def _burst(ctx, n, admin=None, judge=False):
    base = _settled(ctx, admin) if admin else None
    before = _folds(ctx, admin)
    body = ctx.create_body(shape=(1, 512, ctx.t.shape[2]), wait=True)

    def one(_):
        c, b, ms = ctx.req("POST", "/v1/sandboxes", body, timeout=180, retry_503=False)
        b = b if isinstance(b, dict) else {}
        if b.get("id"):
            ctx.adopt(b["id"])
        if c not in (200, 201, 202) or not b.get("id"):
            return ("create", c, str(b)[:160], None)
        if b.get("state") != "running":
            ctx.wait_state(b["id"], {"running"}, timeout=180)
        out, _, _ = ctx.exec(b["id"], ["sh", "-c", "echo ok"], timeout_ms=30000)
        if "ok" not in out:
            return ("exec", b["id"], out[:80], None)
        t0 = time.monotonic()
        dc, db, _ = ctx.req("DELETE", f"/v1/sandboxes/{b['id']}", timeout=120, retry_503=False)
        if dc != 200:
            return ("delete", dc, str(db)[:160], None)
        return ("ok", b["id"], None, round((time.monotonic() - t0) * 1000))

    peak = None
    with ThreadPoolExecutor(max_workers=n) as pool:
        futs = [pool.submit(one, i) for i in range(n)]
        if admin:
            time.sleep(5)
            peak = _allocated(ctx, admin)
        got = [f.result() for f in futs]
    bad = [g for g in got if g[0] != "ok"]
    if bad:
        raise Fail(f"{len(bad)} of {n} create/exec/delete in a burst failed: {bad[:2]}")
    done = time.monotonic()
    ids = [g[1] for g in got]
    for sid in ids:
        code, b, _ = ctx.req("GET", f"/v1/sandboxes/{sid}", retry_503=False)
        if code == 200 and isinstance(b, dict) and b.get("state") in ("running", "starting", "provisioning"):
            raise Fail(f"{sid} still reads {b.get('state')!r} after its DELETE answered 200")
    ms = sorted(g[3] for g in got)
    ctx.metric("burst", n)
    ctx.metric("delete_ms_p50", ms[len(ms) // 2])
    ctx.metric("delete_ms_max", ms[-1])
    back_s = None
    if admin:
        last, low = None, None
        while base is not None and time.monotonic() - done < BACK_S:
            last = _allocated(ctx, admin)
            if last is not None:
                low = last if low is None else min(low, last)
                if last == base:
                    back_s = round(time.monotonic() - done, 1)
                    break
            time.sleep(2)
        ctx.metric("cpu_allocated", {"base": base, "peak": peak, "after": last, "lowest_after": low, "back_s": back_s})
        after = _folds(ctx, admin)
        if before and after:
            ctx.metric("folds", after.get("folds", 0) - before.get("folds", 0))
            ctx.metric("rows_folded", after.get("rows", 0) - before.get("rows", 0))
            ctx.metric("fold_failures", after.get("failed", 0) - before.get("failed", 0))
        if base is None:
            ctx.note("the fleet's allocated vCPUs never settled before the burst (another tenant's churn): the return of the room is recorded, not judged")
        elif judge:
            if low is not None and low < base:
                # Below where it started: room given back twice (until a recompute puts it back), or another tenant's
                # box gone meanwhile. Said, and judged by where the fleet settles.
                ctx.note(f"the fleet's allocated vCPUs went below their {base} before the burst (lowest {low}) after the deletes")
            if back_s is None or (low is not None and low < base):
                # Judged on a fleet that settles again: above where it started, room was never given back. Below is
                # noted (another tenant's box gone, or a double give-back a recompute already put back on a quiet
                # fleet). A fleet that does not settle (another tenant's churn) is not judged.
                again = _settled(ctx, admin, limit=30.0)
                ctx.metric("cpu_allocated_settled_after", again)
                if again is None:
                    ctx.note(f"the fleet's allocated vCPUs did not settle after the burst (churn): its return to {base} is recorded, not judged")
                elif again > base:
                    raise Fail(f"the fleet's allocated vCPUs settled at {again} after the burst, above the {base} they started from (room not given back; peak {peak}, last {last}, lowest {low})")
                elif again < base:
                    ctx.note(f"the fleet's allocated vCPUs settled at {again}, below the {base} they started from (another tenant's box gone meanwhile, or room given back twice and not yet put back by a recompute)")
    tail = f"; room back in {back_s} s" if back_s is not None else ""
    return f"{n} creates at once, each used and deleted as it came up: all ran, answered and were deleted; delete p50 {ms[len(ms) // 2]} ms, max {ms[-1]} ms{tail}"


def _as_is(ctx, why, admin=None):
    ctx.metric("mode", "as-is")
    ctx.metric("as_is_reason", why)
    ctx.reserve(BURST)
    try:
        return f"as-is ({why}): " + _burst(ctx, BURST, admin)
    finally:
        with ctx.cleanup_phase():
            for sid in list(ctx.sandboxes):
                ctx.delete(sid)


@check("delete.capacity_giveback_burst", "lifecycle", kind="correctness", cost="heavy", serial=True, needs=("fleet",))
def delete_capacity_giveback_burst(ctx):
    """With createGateBatch and capacityGivebackSetwise on for the check's org, 16 creates sent at once, each used and
    deleted as it comes up, all run, answer and are deleted, and the fleet's room comes back; the override goes back."""
    admin = _admin(ctx)
    if not admin:
        return _as_is(ctx, "no operator key (meta.admin_key_file): the settings cannot be read or set")
    rows = _config(ctx, admin)
    if FEATURE_KEY not in rows:
        return _as_is(ctx, f"{FEATURE_KEY} is not a config key on this API (a release before it)", admin)
    if _is_prod(ctx):
        return _as_is(ctx, "production: the check never changes a setting there", admin)
    code, me, _ = ctx.req("GET", "/v1/me")
    org = me.get("orgId") if code == 200 and isinstance(me, dict) else None
    if not org:
        raise Fail(f"GET /v1/me -> {code}: no orgId to scope the override to")
    ctx.reserve(BURST)
    entry = ((rows.get("limits.org_overrides") or {}).get("value") or {}).get(org)
    undo = _undo_org(ctx, admin, org, entry)   # made BEFORE the PATCH: a PATCH whose answer is lost goes back too
    try:
        _patch_org(ctx, admin, org, {"set": {f: True for f in ORG_FIELDS}})
        ctx.metric("org_override", {f: True for f in ORG_FIELDS})
        request_pause(ctx, SETTLE_S)
        return _burst(ctx, BURST, admin, judge=True)
    finally:
        failing = sys.exc_info()[1] is not None
        try:
            try:
                undo()
            except Exception as e:
                if not failing:
                    raise
                ctx.note(f"restoring the override also failed: {e}")
        finally:
            with ctx.cleanup_phase():
                for sid in list(ctx.sandboxes):
                    ctx.delete(sid)
