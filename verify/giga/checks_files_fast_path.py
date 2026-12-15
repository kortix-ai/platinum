"""Sandbox files requests for an org with filesFastPath (filesFastPathEnabled,
limits.org_overrides[org].filesFastPath; flags.files_fast_path, default off).

With the setting on, the files routes' guard reads the sandbox row from the 1 s exec row cache and starts
that read, and the host address read, as the request arrives (api/sandboxes.ts loadRunning,
prefetchFilesRow). What a user must see is unchanged: a write, a read of the same bytes and a delete work
back to back; a stopped sandbox is refused 409 sandbox_not_running and a deleted one 404 sandbox_not_found
at once, never served from what was cached. x-pt-timing: 1 gets a Server-Timing breakdown naming where
the row came from.

Driven on org B (meta.other_key_file) with the operator key (meta.admin_key_file), so org A's checks
never see the setting change; org B's previous value is put back. Skips without both keys.
"""
from __future__ import annotations

import hashlib
import json
import os
import re

import gutil as g
from core import Fail, Skip, check, request_pause

SETTLE_S = 45  # app_config refreshes every 20 s on every control-plane node


def _key(ctx, meta_key, env=None):
    k = os.environ.get(env, "") if env else ""
    p = ctx.t.meta.get(meta_key)
    if not k and p and os.path.exists(os.path.expanduser(p)):
        k = open(os.path.expanduser(p)).read().strip()
    return k or None


def _as(ctx, key, method, path, body=None, data=None, timeout=120, headers=None, out_headers=None):
    h = {"Authorization": f"Bearer {key}", **(headers or {})}
    if body is not None:
        data = json.dumps(body).encode()
        h["Content-Type"] = "application/json"
    code, b = g.raw(ctx, method, path, data=data, auth=False, timeout=timeout, headers=h,
                    response_headers=out_headers)
    return code, b


def _code(b):
    j = g.jbody(b)
    return j.get("code") if isinstance(j, dict) else None


@check("files.fast_path_round_trip", "files", needs=("fleet",))
def fast_path_round_trip(ctx):
    """With filesFastPath on, a 40 KiB write, read and delete work back to back with the timing header naming
    the row's source, and a files request right after stop or delete is refused 409 / 404 at once."""
    admin = _key(ctx, "admin_key_file")
    kb = _key(ctx, "other_key_file", "GIGA_OTHER_KEY")
    if not admin or not kb:
        raise Skip("needs the operator key (meta.admin_key_file) and org B's key (meta.other_key_file)")
    code, b = _as(ctx, kb, "GET", "/v1/me")
    org = (g.jbody(b) or {}).get("orgId") if code == 200 else None
    if not org:
        raise Fail(f"GET /v1/me as org B -> {code}")
    code, b = _as(ctx, admin, "PATCH", f"/internal/admin/org-overrides/{org}", {"set": {"filesFastPath": True}})
    res = g.jbody(b) or {}
    if code != 200:
        raise Fail(f"PATCH org-overrides filesFastPath -> {code}: {str(res)[:200]}")
    old = (res.get("old") or {}).get("filesFastPath")
    sid = None
    try:
        request_pause(ctx, SETTLE_S)
        code, b = _as(ctx, kb, "POST", "/v1/sandboxes?wait_for_state=running&wait_timeout_ms=60000",
                      {"template": ctx.t.template, "metadata": {"giga_run": ctx.run_id}})
        row = g.jbody(b) or {}
        sid = row.get("id")
        if code not in (200, 201) or not sid or row.get("state") != "running":
            raise Fail(f"create as org B -> {code} {row.get('state')}: {str(row)[:200]}")
        base = f"/v1/sandboxes/{sid}/files?path=" + g.q("/tmp/giga-fast-path.bin")
        payload = os.urandom(40 * 1024)
        code, b = _as(ctx, kb, "PUT", base, data=payload, headers={"Content-Type": "application/octet-stream"})
        ctx.metric("write_status", code)
        if code != 200:
            raise Fail(f"PUT 40 KiB -> {code}: {b[:200]!r}")
        hdrs: dict = {}
        code, b = _as(ctx, kb, "GET", base, headers={"x-pt-timing": "1"}, out_headers=hdrs)
        ctx.metric("read_status", code)
        if code != 200 or hashlib.sha256(b).digest() != hashlib.sha256(payload).digest():
            raise Fail(f"GET after PUT -> {code}, {len(b)} bytes, content {'differs' if code == 200 else 'unread'}")
        timing = hdrs.get("server-timing", "")
        if not re.search(r"\brow;dur=[\d.]+;desc=(hit|prefetch|miss)\b", timing):
            raise Fail(f"read's Server-Timing {timing!r}: wanted the row from the cache (hit, prefetch or miss)")
        code, b = _as(ctx, kb, "DELETE", base)
        ctx.metric("delete_status", code)
        if code != 200:
            raise Fail(f"DELETE -> {code}: {b[:200]!r}")
        code, b = _as(ctx, kb, "GET", base)
        if code != 404 or _code(b) != "path_not_found":
            raise Fail(f"GET after DELETE -> {code} {_code(b)} (wanted 404 path_not_found)")
        code, b = _as(ctx, kb, "POST", f"/v1/sandboxes/{sid}/stop?wait_for_state=stopped&wait_timeout_ms=60000")
        if code != 200 or (g.jbody(b) or {}).get("state") != "stopped":
            raise Fail(f"stop -> {code}: {b[:200]!r}")
        # A stop answered by another control-plane process is unseen here for up to the row cache's 1 s
        # (the documented window, as for /exec); a stop answered here is seen at once.
        request_pause(ctx, 1.2)
        code, b = _as(ctx, kb, "GET", base)
        ctx.metric("read_after_stop_status", code)
        if code != 409 or _code(b) != "sandbox_not_running":
            raise Fail(f"files read right after stop -> {code} {_code(b)} (wanted 409 sandbox_not_running)")
        code, b = _as(ctx, kb, "DELETE", f"/v1/sandboxes/{sid}")
        if code >= 300:
            raise Fail(f"delete sandbox -> {code}")
        gone, sid = sid, None
        code, b = _as(ctx, kb, "GET", f"/v1/sandboxes/{gone}/files?path=" + g.q("/tmp/giga-fast-path.bin"))
        ctx.metric("read_after_delete_status", code)
        if code != 404:
            raise Fail(f"files read right after delete -> {code} {_code(b)} (wanted 404)")
    finally:
        if sid:
            _as(ctx, kb, "DELETE", f"/v1/sandboxes/{sid}")
        back = {"set": {"filesFastPath": old}} if isinstance(old, bool) else {"unset": ["filesFastPath"]}
        _as(ctx, admin, "PATCH", f"/internal/admin/org-overrides/{org}", back)
