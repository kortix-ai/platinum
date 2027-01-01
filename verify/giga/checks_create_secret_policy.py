"""Public secret-bearing CREATE contracts; Dev runs main, not candidate code."""
from __future__ import annotations

import json
import gutil as g
from checks_deep_account import Undo, call, mutating, new_secret
from checks_keyed_create import alive, box_name, first, key_for, post, same_box
from core import Fail, check


def assert_secret_view(view, ids, values):
    """Assert identities and redaction without ever placing values in errors."""
    rows = view.get("secrets", []) if isinstance(view, dict) else []
    got = {row.get("secret_id") for row in rows}
    if got != set(ids) or len(rows) != len(ids):
        raise Fail("secret-bearing CREATE lost or duplicated a requested binding")
    text = json.dumps(view)
    if "pt_secret_" in text or any(value in text for value in values):
        raise Fail("secret-bearing CREATE exposed credential bytes or a placeholder")


@check("secrets.named_create_initial_policy", "secrets", kind="correctness", cost="heavy")
def named_create_initial_policy(ctx):
    """Two credentials attached at CREATE arm on the running box; descriptors
    remain redacted, replay returns that box and a changed keyed body is422.
    This public check does not establish database flights or candidate effect.
    """
    mutating(ctx)
    with Undo(ctx) as undo:
        a, va, _, _ = new_secret(ctx, undo, "create-a", ["api.example.com"], headers=("x-giga-a",))
        b, vb, _, _ = new_secret(ctx, undo, "create-b", ["api.example.com"], headers=("x-giga-b",))
        body = ctx.create_body(name=box_name(), secrets=[a, b])
        key = key_for("create-secret-policy")
        sid = None
        try:
            sid = first(ctx, body, key)
            view = g.until(lambda: (lambda r: r[1] if r[0] == 200 and isinstance(r[1], dict)
                and r[1].get("state") == "armed" else None)(
                    call(ctx, "GET", f"/v1/sandboxes/{sid}/secrets", record=False)),
                90, .5, "create-time credentials armed")
            assert_secret_view(view, [a, b], [va, vb])
            same_box(ctx, body, key, sid)
            code, info, _ = post(ctx, {**body, "secrets": [a]}, key)
            if isinstance(info, dict) and info.get("id") and info["id"] != sid:
                ctx.adopt(info["id"])
            if code != 422 or not isinstance(info, dict) or info.get("code") != "idempotency_key_reused":
                raise Fail(f"changed secret-bearing keyed body -> HTTP {code}")
            alive(ctx, sid)
            ctx.metric("create_secret_policy_sandbox", sid)
        finally:
            if sid:
                ctx.delete(sid)
