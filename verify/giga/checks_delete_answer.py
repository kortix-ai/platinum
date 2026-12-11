"""What a sandbox DELETE's answer promises, with its billing settlement after the answer
(flags.delete_settle_after_answer, per org deleteSettleAfterAnswer; apps/api/src/api/sandboxes.ts DELETE /:id,
apps/api/src/deleteSettlement.ts).

With the setting a DELETE answers once its tombstone, host command and audit row are durable; the billing
settlement queued behind them on the same database connection finishes after the answer. What a caller relies on
at the answer must not move:

- the sandbox stops counting at once: GET /v1/auth/orgs/quota read right after the 200 (the same predicate the
  create's pool and count gates use) no longer counts its vCPU, its RAM or the sandbox itself;
- a create right after the delete is admitted and runs;
- GET answers 404 sandbox_not_found and a second DELETE 404;
- the machine goes: a public port it served stops serving within DARK_S seconds (when this runner can reach a
  preview; else said so in a note, and the rest still holds).

With the operator key (meta.admin_key_file) the check runs that contract with the org's setting off, then on
(PATCH /internal/admin/org-overrides/<org>, SETTLE_S for every control plane's config refresh), times each
DELETE answer (delete_ms_off / delete_ms_on, TIMED deletes each) and puts the org's old value back, pass or fail.
An API without the setting refuses the override: the contract then runs once, as the org is. Without the key the
contract runs once, as the org is. Serial: the quota deltas are exact only while no other check of the org creates.
"""
from __future__ import annotations

import os
import time

import gutil as g
from core import Fail, Skip, check, request_pause

KEY = "deleteSettleAfterAnswer"
SETTLE_S = 45   # app_config refreshes every 20 s on every control-plane node
DARK_S = 60     # a deleted machine's public port goes dark well inside this (lifecycle.delete_stops_the_machine: 90)
TIMED = 3       # plain deletes timed per mode, beside the contract's own


def _admin(ctx):
    p = ctx.t.meta.get("admin_key_file")
    return open(os.path.expanduser(p)).read().strip() if p and os.path.exists(os.path.expanduser(p)) else None


def _quota(ctx):
    code, b, _ = ctx.req("GET", "/v1/auth/orgs/quota", timeout=30)
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"GET /v1/auth/orgs/quota -> {code}: {str(b)[:160]}")
    pool = b.get("pool") or {}
    return {"cpu": (pool.get("cpu") or {}).get("used"), "ram": (pool.get("ramMb") or {}).get("used"),
            "n": (b.get("sandboxes") or {}).get("used")}


def _timed_delete(ctx, sid, label):
    code, b, ms = ctx.req("DELETE", f"/v1/sandboxes/{sid}", timeout=60, retry_503=False)
    if code not in (200, 202, 204):
        raise Fail(f"DELETE {sid} ({label}) -> {code}: {str(b)[:160]}")
    if isinstance(b, dict) and b.get("state") not in (None, "stopping", "deleted"):
        raise Fail(f"DELETE {sid} ({label}) answered state {b.get('state')!r}")
    ctx.time(f"delete_ms_{label}", ms)
    return ms


def _contract(ctx, label):
    """The answer's promises, once: pool and count freed at once, create after it runs, 404s, machine gone."""
    # The target's own template at its own shape (a net template may need a larger one); serve_http
    # falls back to busybox, and a guest with neither only loses the machine-gone part.
    sid, _ = ctx.create()
    code, me, _ = ctx.req("GET", f"/v1/sandboxes/{sid}", timeout=20)
    if code != 200 or not isinstance(me, dict):
        raise Fail(f"GET /v1/sandboxes/{sid} -> {code}: {str(me)[:160]}")
    cpu, ram = int(me.get("cpu") or 0), int(me.get("ram_mb") or me.get("ramMb") or 0)
    hit = None
    marker = f"giga-delete-answer-{ctx.run_id}-{label}"
    g.put_file(ctx, sid, "/root/index.html", marker.encode())
    try:
        g.serve_http(ctx, sid, 8768, "/root")
        code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/expose", {"port": 8768, "public": True})
        url = (b or {}).get("url") if isinstance(b, dict) else None
    except Skip as e:
        code, url = f"no server ({e})", None
    if code in (200, 201) and url and g.resolvable(url):
        hit = g.url_with_path(url, "index.html")
        try:
            g.until(lambda: (lambda c, body: c == 200 and marker.encode() in body)(
                *g.raw(ctx, "GET", hit, auth=False, absolute=True, timeout=15)), 45, 1, "the public port serving before the delete")
        except Fail as e:
            ctx.note(f"{label}: the edge cannot reach this guest's port ({str(e)[:100]}); machine-gone not checked")
            hit = None
    else:
        ctx.note(f"{label}: no reachable public preview (expose -> {code}); machine-gone not checked")

    before = _quota(ctx)
    t0 = time.monotonic()
    _timed_delete(ctx, sid, label)
    after = _quota(ctx)
    ctx.metric(f"quota_{label}", {"before": before, "after": after, "cpu": cpu, "ram_mb": ram})
    if None in before.values() or None in after.values():
        raise Fail(f"quota has no pool or sandbox count: {before} -> {after}")
    if after["cpu"] > before["cpu"] - cpu or after["ram"] > before["ram"] - ram or after["n"] > before["n"] - 1:
        raise Fail(f"{label}: right after DELETE answered, the org's quota still counts the sandbox: "
                   f"before {before}, after {after}, its shape {cpu} vCPU / {ram} MB")

    # A create right after the delete: admitted (pool and count) and running.
    nxt, ms = ctx.create()
    ctx.time(f"create_after_delete_ms_{label}", ms)

    code, b, _ = ctx.req("GET", f"/v1/sandboxes/{sid}", timeout=20)
    why = (b or {}).get("code") if isinstance(b, dict) else None
    if code != 404 or why not in (None, "sandbox_not_found"):
        raise Fail(f"{label}: GET of the deleted sandbox -> {code} {why!r}, wanted 404 sandbox_not_found")
    code, b, _ = ctx.req("DELETE", f"/v1/sandboxes/{sid}", timeout=30, retry_503=False)
    if code != 404:
        raise Fail(f"{label}: a second DELETE -> {code}: {str(b)[:160]}, wanted 404")

    if hit:
        def dark():
            c, body = g.raw(ctx, "GET", hit, auth=False, absolute=True, timeout=10)
            return None if (c == 200 and marker.encode() in body) else (c or -1)
        try:
            g.until(dark, DARK_S, 1, "the deleted sandbox's port going dark")
        except Fail:
            raise Fail(f"{label}: {DARK_S} s after DELETE answered, the sandbox's public port still serves its page")
        ctx.time(f"delete_to_port_dark_ms_{label}", (time.monotonic() - t0) * 1000)
    ctx.delete(nxt)

    for _ in range(TIMED):
        s, _ = ctx.create()
        _timed_delete(ctx, s, label)


@check("sandbox.delete_answer_frees_pool", "lifecycle", cost="heavy", serial=True)
def delete_answer_frees_pool(ctx):
    """A DELETE's answer frees the org's pool and count at once, a create right after it runs, the sandbox
    404s, and its machine's port goes dark within 60 s: with the org's delete_settle_after_answer off and on."""
    admin = _admin(ctx)
    ctx.reserve(2 * (2 + TIMED))
    if not admin:
        ctx.note("no operator key (meta.admin_key_file): the contract ran once, with the org's setting as it is")
        _contract(ctx, "asis")
        return
    code, me, _ = ctx.req("GET", "/v1/me")
    org = me.get("orgId") if code == 200 and isinstance(me, dict) else None
    if not org:
        raise Fail(f"GET /v1/me -> {code}: named no orgId")

    def patch(body):
        return ctx.req("PATCH", f"/internal/admin/org-overrides/{g.q(org)}", body, timeout=30,
                       retry_503=False, headers={"Authorization": f"Bearer {admin}"})

    c, b, _ = patch({"set": {KEY: False}})
    if c != 200 or not isinstance(b, dict) or not b.get("ok"):
        ctx.note(f"this API refuses the {KEY} override ({c}: {str(b)[:120]}): the contract ran once, as the org is")
        _contract(ctx, "asis")
        return
    old = (b.get("old") or {}).get(KEY)
    ctx.metric("delete_settle_after_answer_old", old if isinstance(old, bool) else "unset")
    try:
        for on in (False, True):
            c, b, _ = patch({"set": {KEY: on}})
            if c != 200 or not isinstance(b, dict) or (b.get("entry") or {}).get(KEY) is not on:
                raise Fail(f"PATCH org-overrides {KEY}={on} -> {c}: {str(b)[:200]}")
            request_pause(ctx, SETTLE_S)
            _contract(ctx, "on" if on else "off")
        off, on = ctx.timings.get("delete_ms_off") or [], ctx.timings.get("delete_ms_on") or []
        if off and on:
            ctx.metric("delete_ms_p50_off", sorted(off)[len(off) // 2])
            ctx.metric("delete_ms_p50_on", sorted(on)[len(on) // 2])
    finally:
        with ctx.cleanup_phase():
            for sid in list(ctx.sandboxes):
                ctx.delete(sid)
            patch({"set": {KEY: old}} if isinstance(old, bool) else {"unset": [KEY]})
