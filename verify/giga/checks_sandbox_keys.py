"""Delegated sandbox keys (POST /v1/sandboxes/:id/keys, docs/api-keys.md#hand-a-child-sandbox-its-own-key):
a key confined to sandbox A mints a key for its child B, B's key creates and drives a grandchild C that
A's key cannot reach, and revoking A's key revokes B's with it."""
from __future__ import annotations

import time

from core import Fail, check, clock


def _as(token):
    return {"Authorization": f"Bearer {token}"}


@check("auth.sandbox_key_delegation", "auth", kind="correctness", cost="heavy", needs=("fleet",))
def sandbox_key_delegation(ctx):
    """The run's key mints a key for sandbox A. A's key creates child B (born under A), mints a key for B
    (201, scope sandbox:B, never outliving A's key) and is refused one for A itself (403 key_not_narrower).
    B's key creates grandchild C and runs a command in it; A's key gets 403 on C. Revoking A's key makes
    B's key answer 401. Times delegated_grandchild_exec_ms (B's create of C to C's first command)."""
    a_id, _ = ctx.create()
    code, ka, _ = ctx.req("POST", f"/v1/sandboxes/{a_id}/keys", {"name": f"giga-a-{ctx.run_id}"}, timeout=30)
    if code != 201 or not isinstance(ka, dict) or not ka.get("token"):
        raise Fail(f"POST /v1/sandboxes/{a_id}/keys -> {code}: {str(ka)[:200]}")
    if ka.get("scopes") != [f"sandbox:{a_id}"]:
        raise Fail(f"A's key has scopes {ka.get('scopes')}, wanted ['sandbox:{a_id}']")
    a_tok = ka["token"]
    revoked = False
    try:
        ctx.reserve()
        code, b, _ = ctx.req("POST", "/v1/sandboxes", ctx.create_body(), headers=_as(a_tok), timeout=180)
        if code not in (200, 201, 202) or not isinstance(b, dict) or not b.get("id"):
            raise Fail(f"create with A's key -> {code}: {str(b)[:200]}")
        b_id = b["id"]
        ctx.adopt(b_id)
        ctx.wait_state(b_id, {"running"}, timeout=180)

        code, self_key, _ = ctx.req("POST", f"/v1/sandboxes/{a_id}/keys", {}, headers=_as(a_tok), timeout=30)
        if code != 403 or (self_key or {}).get("code") != "key_not_narrower":
            raise Fail(f"A's key minting for A itself -> {code} {str(self_key)[:160]}, wanted 403 key_not_narrower")

        code, kb, _ = ctx.req("POST", f"/v1/sandboxes/{b_id}/keys", {"name": "giga-b"}, headers=_as(a_tok), timeout=30)
        if code != 201 or not isinstance(kb, dict) or not kb.get("token"):
            raise Fail(f"A's key minting for child B -> {code}: {str(kb)[:200]}")
        if kb.get("scopes") != [f"sandbox:{b_id}"] or kb.get("parent_key_id") != ka.get("id"):
            raise Fail(f"B's key: scopes {kb.get('scopes')}, parent {kb.get('parent_key_id')}; wanted sandbox:{b_id} from {ka.get('id')}")
        if kb.get("expires_at", "") > ka.get("expires_at", ""):
            raise Fail(f"B's key expires {kb.get('expires_at')}, after A's key ({ka.get('expires_at')})")
        b_tok = kb["token"]

        ctx.reserve()
        t0 = clock()
        code, cb, _ = ctx.req("POST", "/v1/sandboxes", ctx.create_body(), headers=_as(b_tok), timeout=180)
        if code not in (200, 201, 202) or not isinstance(cb, dict) or not cb.get("id"):
            raise Fail(f"create with B's key -> {code}: {str(cb)[:200]}")
        c_id = cb["id"]
        ctx.adopt(c_id)
        ctx.wait_state(c_id, {"running"}, timeout=180)
        code, ex, _ = ctx.req("POST", f"/v1/sandboxes/{c_id}/exec", {"cmd": "echo grandchild-ok"}, headers=_as(b_tok), timeout=60)
        out = ((ex or {}).get("result") or ex or {}) if isinstance(ex, dict) else {}
        if code != 200 or "grandchild-ok" not in str(out.get("stdout", "")):
            raise Fail(f"B's key exec in grandchild C -> {code}: {str(ex)[:200]}")
        ctx.metric("delegated_grandchild_exec_ms", round((clock() - t0) * 1000))

        code, got, _ = ctx.req("GET", f"/v1/sandboxes/{c_id}", headers=_as(a_tok), timeout=30)
        if code != 403:
            raise Fail(f"A's key on its grandchild C -> {code}, wanted 403 (one level of scope)")
        code, parent, _ = ctx.req("GET", f"/v1/sandboxes/{c_id}", timeout=30)
        if code != 200 or (parent or {}).get("parentId", (parent or {}).get("parent_id")) != b_id:
            raise Fail(f"C's parent is {(parent or {}).get('parentId')}, wanted {b_id}")

        code, rv, _ = ctx.req("DELETE", f"/v1/auth/api-keys/{ka['id']}", timeout=30)
        if code != 200:
            raise Fail(f"DELETE /v1/auth/api-keys/{ka['id']} -> {code}: {str(rv)[:160]}")
        revoked = True
        # Other control-plane processes drop a revoked key on their next invalidation poll
        # (authInvalidation.ts POLL_MS, 1 s by default), so the 401 may take a moment.
        deadline = clock() + 30
        while True:
            code, _, _ = ctx.req("GET", f"/v1/sandboxes/{b_id}", headers=_as(b_tok), timeout=30, retry_503=False)
            if code == 401:
                break
            if clock() > deadline:
                raise Fail(f"B's key 30 s after A's key was revoked -> {code}, wanted 401")
            time.sleep(1)
        for sid in (c_id, b_id):
            ctx.delete(sid)
    finally:
        if not revoked:
            ctx.req("DELETE", f"/v1/auth/api-keys/{ka['id']}", timeout=30)
