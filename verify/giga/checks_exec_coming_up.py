"""/exec waits for a sandbox that is coming up, for an org that opts in (execWaitComingUpEnabled,
limits.org_overrides[org].execWaitComingUp; flags.exec_wait_coming_up, default off).

POST /:id/resume answers before the guest runs, so a command sent right after it found the sandbox
`starting` and got 409 sandbox_not_running (Dev 2026-12-05: 3 of 3). With the setting on, the same
command waits for the sandbox and runs.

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


@check("exec.waits_for_coming_up", "exec", needs=("fleet",))
def waits_for_coming_up(ctx):
    """With execWaitComingUp on, a command sent right after POST /resume (sandbox still starting) runs instead
    of answering 409 sandbox_not_running."""
    admin = _key(ctx, "admin_key_file")
    kb = _key(ctx, "other_key_file", "GIGA_OTHER_KEY")
    if not admin or not kb:
        raise Skip("needs the operator key (meta.admin_key_file) and org B's key (meta.other_key_file)")
    code, me = _as(ctx, kb, "GET", "/v1/me")
    org = me.get("orgId") if code == 200 else None
    if not org:
        raise Fail(f"GET /v1/me as org B -> {code}")
    code, res = _as(ctx, admin, "PATCH", f"/internal/admin/org-overrides/{org}", {"set": {"execWaitComingUp": True}})
    if code != 200:
        raise Fail(f"PATCH org-overrides execWaitComingUp -> {code}: {str(res)[:200]}")
    old = (res.get("old") or {}).get("execWaitComingUp")
    sid = None
    try:
        request_pause(ctx, SETTLE_S)
        code, b = _as(ctx, kb, "POST", "/v1/sandboxes?wait_for_state=running&wait_timeout_ms=60000",
                      {"template": ctx.t.template, "metadata": {"giga_run": ctx.run_id}})
        sid = b.get("id")
        if code not in (200, 201) or not sid:
            raise Fail(f"create as org B -> {code}: {str(b)[:200]}")
        code, b = _as(ctx, kb, "POST", f"/v1/sandboxes/{sid}/stop?wait_for_state=stopped&wait_timeout_ms=60000")
        if code != 200 or b.get("state") != "stopped":
            raise Fail(f"stop -> {code} {b.get('state')}")
        code, b = _as(ctx, kb, "POST", f"/v1/sandboxes/{sid}/resume")
        if code != 200:
            raise Fail(f"resume -> {code}: {str(b)[:200]}")
        ctx.metric("resume_answered_state", b.get("state"))
        code, b = _as(ctx, kb, "POST", f"/v1/sandboxes/{sid}/exec", {"cmd": "echo up"})
        out = (b.get("result") or {}).get("stdout", "") if isinstance(b, dict) else ""
        ctx.metric("exec_after_resume_status", code)
        if code != 200 or "up" not in out:
            raise Fail(f"exec right after resume -> {code} {b.get('code')}: {str(b)[:200]} (wanted 200 'up')")
    finally:
        if sid:
            _as(ctx, kb, "DELETE", f"/v1/sandboxes/{sid}")
        back = {"set": {"execWaitComingUp": old}} if isinstance(old, bool) else {"unset": ["execWaitComingUp"]}
        _as(ctx, admin, "PATCH", f"/internal/admin/org-overrides/{org}", back)
