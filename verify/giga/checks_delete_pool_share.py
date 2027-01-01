"""A burst of one org's creates, each deleted as soon as it runs, all go through with flags.delete_pool_share on for that org (apps/api/src/deletePoolShare.ts).

With the setting the DELETE /v1/sandboxes/:id transactions of an org, and its hosts' reports of those deletes, hold at
most a quarter of a control-plane process's request pool each; the next of each waits in the process, in order, so the
host reports of its creates still coming up are not queued behind them. That at most the share hold a transaction, that the rest wait and then all finish once,
and that another org's deletes are never held, is proven against a real database by
apps/api/src/api/sandboxes.delete-pool-share.int.test.ts; this check is the live test: the board's pattern (create,
use, delete at once) runs whole with the setting on.

With the operator key (meta.admin_key_file) the check turns the setting on for ITS OWN ORG only (PATCH
/internal/admin/org-overrides/<org>: createGateBatch and deletePoolShare true; no other org changes), its undo made
from the org's entry before the PATCH; waits 45 s for every control-plane process's config refresh; sends 16 waited
creates at once in the smallest shape; as each answers, runs one exec in it and deletes it. It fails when a create
does not come up running, an exec does not answer, a delete does not answer 200, or a deleted sandbox can still be
read as live. It records the deletes' latency and the share's counters from /metrics of the process that answers
(platinum_delete_pool_share_*), never judged: a small lane may never fill its share. Then the override goes back,
pass or fail. On production, without the operator key, or on an API without the setting, it runs AS-IS (the same
burst, settings untouched). It never skips.
"""
from __future__ import annotations

import os
import re
import sys
import time
from concurrent.futures import ThreadPoolExecutor

from core import Fail, check, request_pause

FEATURE_KEY = "flags.delete_pool_share"
ORG_FIELDS = ("createGateBatch", "deletePoolShare")
BURST = 16           # under the per-IP spawn burst of 20
SETTLE_S = 45        # app_config refreshes every 20 s on every control-plane process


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


def _share(ctx, admin):
    """{name: value} of the delete pool share's lines on the answering process's /metrics, or None."""
    if not admin:
        return None
    code, b, _ = ctx.req("GET", "/metrics", timeout=30, retry_503=False, raw=True, headers=_as(admin))
    text = b.decode("utf-8", "replace") if isinstance(b, (bytes, bytearray)) and code == 200 else ""
    out = {}
    for name, pat in (("waits", r'platinum_delete_pool_share_waits_total\{[^}]*\} (\d+)'),
                      ("wait_ms", r'platinum_delete_pool_share_wait_ms_total\{[^}]*\} (\d+)'),
                      ("cap", r'platinum_delete_pool_share\{[^}]*kind="cap"\} (\d+)')):
        m = re.search(pat, text)
        if m:
            out[name] = int(m.group(1))
    return out or None


def _burst(ctx, n, admin=None):
    before = _share(ctx, admin)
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

    with ThreadPoolExecutor(max_workers=n) as pool:
        got = list(pool.map(one, range(n)))
    bad = [g for g in got if g[0] != "ok"]
    if bad:
        raise Fail(f"{len(bad)} of {n} create/exec/delete in a burst failed: {bad[:2]}")
    ids = [g[1] for g in got]
    for sid in ids:
        code, b, _ = ctx.req("GET", f"/v1/sandboxes/{sid}", retry_503=False)
        if code == 200 and isinstance(b, dict) and b.get("state") in ("running", "starting", "provisioning"):
            raise Fail(f"{sid} still reads {b.get('state')!r} after its DELETE answered 200")
    after = _share(ctx, admin)
    if before and after:
        ctx.metric("share_cap", after.get("cap"))
        ctx.metric("deletes_waited", after.get("waits", 0) - before.get("waits", 0))
        ctx.metric("deletes_wait_ms", after.get("wait_ms", 0) - before.get("wait_ms", 0))
    ms = sorted(g[3] for g in got)
    ctx.metric("burst", n)
    ctx.metric("delete_ms_p50", ms[len(ms) // 2])
    ctx.metric("delete_ms_max", ms[-1])
    return f"{n} creates at once, each used and deleted as it came up: all ran, answered and were deleted; delete p50 {ms[len(ms) // 2]} ms, max {ms[-1]} ms"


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


@check("delete.pool_share_burst", "lifecycle", kind="correctness", cost="heavy", serial=True, needs=("fleet",))
def delete_pool_share_burst(ctx):
    """With createGateBatch and deletePoolShare on for the check's org, 16 creates sent at once, each used and deleted as
    it comes up, all run, answer and are deleted; the override goes back."""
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
        return _burst(ctx, BURST, admin)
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
