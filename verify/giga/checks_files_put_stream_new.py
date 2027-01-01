"""A plain PUT /files of a new file for an org with filesPutStreamNew (filesPutStreamNewEnabled,
limits.org_overrides[org].filesPutStreamNew; flags.files_put_stream_new, default off).

With the setting on, a plain PUT of a path that does not exist yet (the guest's stat says ENOENT) is
written into the guest while the body uploads, and its answer says `streamed: true`; a PUT over an
existing file keeps the plain order (no `streamed`). What a user must see is unchanged: the bytes read
back are the bytes written, in both cases.

Driven on org B (meta.other_key_file) with the operator key (meta.admin_key_file), so org A's checks
never see the setting change; org B's previous value is put back. Skips without both keys.
"""
from __future__ import annotations

import hashlib
import json
import os

import gutil as g
from core import Fail, Skip, check, request_pause

SETTLE_S = 45  # app_config refreshes every 20 s on every control-plane node
BODY = 6 * 1024 * 1024  # over the 4 MiB default PT_FILE_PUT_STREAM_NEW_MIN_BYTES


def _key(ctx, meta_key, env=None):
    k = os.environ.get(env, "") if env else ""
    p = ctx.t.meta.get(meta_key)
    if not k and p and os.path.exists(os.path.expanduser(p)):
        k = open(os.path.expanduser(p)).read().strip()
    return k or None


def _as(ctx, key, method, path, body=None, data=None, timeout=120, headers=None):
    h = {"Authorization": f"Bearer {key}", **(headers or {})}
    if body is not None:
        data = json.dumps(body).encode()
        h["Content-Type"] = "application/json"
    return g.raw(ctx, method, path, data=data, auth=False, timeout=timeout, headers=h)


@check("files.put_stream_new", "files", needs=("fleet",))
def put_stream_new(ctx):
    """With filesPutStreamNew on, a 6 MiB PUT of a new path answers streamed: true and reads back
    byte for byte; a PUT over that existing file answers without streamed and reads back its own bytes."""
    admin = _key(ctx, "admin_key_file")
    kb = _key(ctx, "other_key_file", "GIGA_OTHER_KEY")
    if not admin or not kb:
        raise Skip("needs the operator key (meta.admin_key_file) and org B's key (meta.other_key_file)")
    code, b = _as(ctx, kb, "GET", "/v1/me")
    org = (g.jbody(b) or {}).get("orgId") if code == 200 else None
    if not org:
        raise Fail(f"GET /v1/me as org B -> {code}")
    code, b = _as(ctx, admin, "PATCH", f"/internal/admin/org-overrides/{org}", {"set": {"filesPutStreamNew": True}})
    res = g.jbody(b) or {}
    if code != 200:
        raise Fail(f"PATCH org-overrides filesPutStreamNew -> {code}: {str(res)[:200]}")
    old = (res.get("old") or {}).get("filesPutStreamNew")
    sid = None
    try:
        request_pause(ctx, SETTLE_S)
        code, b = _as(ctx, kb, "POST", "/v1/sandboxes?wait_for_state=running&wait_timeout_ms=60000",
                      {"template": ctx.t.template, "metadata": {"giga_run": ctx.run_id}})
        row = g.jbody(b) or {}
        sid = row.get("id")
        if code not in (200, 201) or not sid or row.get("state") != "running":
            raise Fail(f"create as org B -> {code} {row.get('state')}: {str(row)[:200]}")
        base = f"/v1/sandboxes/{sid}/files?path=" + g.q("/tmp/giga-stream-new/f.bin")
        octet = {"Content-Type": "application/octet-stream"}

        first = os.urandom(BODY)
        code, b = _as(ctx, kb, "PUT", base, data=first, headers=octet)
        put = g.jbody(b) or {}
        ctx.metric("new_put_status", code)
        if code != 200 or put.get("size") != BODY:
            raise Fail(f"PUT {BODY} bytes to a new path -> {code}: {b[:200]!r}")
        if put.get("streamed") is not True:
            raise Fail(f"PUT to a new path answered {put}: wanted streamed: true with filesPutStreamNew on")
        code, b = _as(ctx, kb, "GET", base)
        if code != 200 or hashlib.sha256(b).digest() != hashlib.sha256(first).digest():
            raise Fail(f"GET after the streamed PUT -> {code}, {len(b)} bytes, content {'differs' if code == 200 else 'unread'}")

        second = os.urandom(BODY + 1024)
        code, b = _as(ctx, kb, "PUT", base, data=second, headers=octet)
        put = g.jbody(b) or {}
        ctx.metric("existing_put_status", code)
        if code != 200 or put.get("size") != len(second):
            raise Fail(f"PUT over the existing file -> {code}: {b[:200]!r}")
        if "streamed" in put:
            raise Fail(f"PUT over an existing file answered {put}: an existing file keeps the plain order")
        code, b = _as(ctx, kb, "GET", base)
        if code != 200 or hashlib.sha256(b).digest() != hashlib.sha256(second).digest():
            raise Fail(f"GET after the plain PUT -> {code}, {len(b)} bytes, content {'differs' if code == 200 else 'unread'}")
        code, b = _as(ctx, kb, "DELETE", base)
        if code != 200:
            raise Fail(f"DELETE -> {code}: {b[:200]!r}")
    finally:
        if sid:
            _as(ctx, kb, "DELETE", f"/v1/sandboxes/{sid}")
        back = {"set": {"filesPutStreamNew": old}} if isinstance(old, bool) else {"unset": ["filesPutStreamNew"]}
        _as(ctx, admin, "PATCH", f"/internal/admin/org-overrides/{org}", back)
