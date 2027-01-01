"""The first exec after a sandbox comes up, for an org with execRoutePrime (execRoutePrimeEnabled,
limits.org_overrides[org].execRoutePrime; flags.exec_route_prime, default off).

With the setting on, the host's running report stores the row and the host address the exec path reads
(api/sandboxes.ts armExecRoutePrime), so the first exec dials the host without waiting for the database.
What a user must see is unchanged: the command runs right after the create and after a start, and a
stopped or deleted sandbox is refused at once (409, 404), never served from what was stored.

Driven on org B (meta.other_key_file) with the operator key (meta.admin_key_file), so org A's checks
never see the setting change; org B's previous value is put back. Skips without both keys.
"""
from __future__ import annotations

import json
import os

import gutil as g
from core import Fail, Skip, check, request_pause

SETTLE_S = 45  # app_config refreshes every 20 s on every control-plane node


def _key(ctx, meta_key, env=None):
    k = os.environ.get(env, "") if env else ""
    p = ctx.t.meta.get(meta_key)
    if not k and p and os.path.exists(os.path.expanduser(p)):
        k = open(os.path.expanduser(p)).read().strip()
    return k or None


def _as(ctx, key, method, path, body=None, timeout=120):
    code, b = g.raw(ctx, method, path, data=json.dumps(body).encode() if body is not None else None, auth=False,
                    timeout=timeout, headers={"Authorization": f"Bearer {key}", "Content-Type": "application/json"})
    return code, g.jbody(b) or {}


def _exec(ctx, key, sid, word):
    code, b = _as(ctx, key, "POST", f"/v1/sandboxes/{sid}/exec", {"cmd": ["echo", word]})
    out = (b.get("result") or {}).get("stdout", "") if isinstance(b, dict) else ""
    return code, b, out


@check("exec.route_prime_first_exec", "exec", needs=("fleet",))
def route_prime_first_exec(ctx):
    """With execRoutePrime on, an exec right after create and right after start runs, and an exec right after
    stop or delete is refused 409 / 404 at once."""
    admin = _key(ctx, "admin_key_file")
    kb = _key(ctx, "other_key_file", "GIGA_OTHER_KEY")
    if not admin or not kb:
        raise Skip("needs the operator key (meta.admin_key_file) and org B's key (meta.other_key_file)")
    code, me = _as(ctx, kb, "GET", "/v1/me")
    org = me.get("orgId") if code == 200 else None
    if not org:
        raise Fail(f"GET /v1/me as org B -> {code}")
    code, res = _as(ctx, admin, "PATCH", f"/internal/admin/org-overrides/{org}", {"set": {"execRoutePrime": True}})
    if code != 200:
        raise Fail(f"PATCH org-overrides execRoutePrime -> {code}: {str(res)[:200]}")
    old = (res.get("old") or {}).get("execRoutePrime")
    sid = None
    try:
        request_pause(ctx, SETTLE_S)
        code, b = _as(ctx, kb, "POST", "/v1/sandboxes?wait_for_state=running&wait_timeout_ms=60000",
                      {"template": ctx.t.template, "metadata": {"giga_run": ctx.run_id}})
        sid = b.get("id")
        if code not in (200, 201) or not sid or b.get("state") != "running":
            raise Fail(f"create as org B -> {code} {b.get('state')}: {str(b)[:200]}")
        code, b, out = _exec(ctx, kb, sid, "first")
        ctx.metric("exec_after_create_status", code)
        if code != 200 or "first" not in out:
            raise Fail(f"exec right after create -> {code} {b.get('code')}: {str(b)[:200]} (wanted 200 'first')")
        code, b = _as(ctx, kb, "POST", f"/v1/sandboxes/{sid}/stop?wait_for_state=stopped&wait_timeout_ms=60000")
        if code != 200 or b.get("state") != "stopped":
            raise Fail(f"stop -> {code} {b.get('state')}")
        code, b, _ = _exec(ctx, kb, sid, "stopped")
        ctx.metric("exec_after_stop_status", code)
        if code != 409 or b.get("code") != "sandbox_not_running":
            raise Fail(f"exec right after stop -> {code} {b.get('code')}: {str(b)[:200]} (wanted 409 sandbox_not_running)")
        code, b = _as(ctx, kb, "POST", f"/v1/sandboxes/{sid}/start?wait_for_state=running&wait_timeout_ms=60000")
        if code != 200 or b.get("state") != "running":
            raise Fail(f"start -> {code} {b.get('state')}: {str(b)[:200]}")
        code, b, out = _exec(ctx, kb, sid, "again")
        ctx.metric("exec_after_start_status", code)
        if code != 200 or "again" not in out:
            raise Fail(f"exec right after start -> {code} {b.get('code')}: {str(b)[:200]} (wanted 200 'again')")
        code, _ = _as(ctx, kb, "DELETE", f"/v1/sandboxes/{sid}")
        if code >= 300:
            raise Fail(f"delete -> {code}")
        gone, sid = sid, None
        code, b, _ = _exec(ctx, kb, gone, "gone")
        ctx.metric("exec_after_delete_status", code)
        if code != 404:
            raise Fail(f"exec right after delete -> {code} {b.get('code')}: {str(b)[:200]} (wanted 404)")
    finally:
        if sid:
            _as(ctx, kb, "DELETE", f"/v1/sandboxes/{sid}")
        back = {"set": {"execRoutePrime": old}} if isinstance(old, bool) else {"unset": ["execRoutePrime"]}
        _as(ctx, admin, "PATCH", f"/internal/admin/org-overrides/{org}", back)
