"""Unnamed, unkeyed explicit-template creates retain ordinary create semantics.

This check proves the live public contract, not auth/read overlap or RT count.
"""
from core import Fail, check
from checks_deep_template import shared_template
from checks_keyed_create import alive


@check("lifecycle.create_unnamed_explicit", "lifecycle", kind="correctness", cost="heavy")
def create_unnamed_explicit(ctx):
    tid, _ = shared_template(ctx)
    if not tid.startswith("tpl_"):
        raise Fail(f"shared template is not an explicit id: {tid!r}")
    body = ctx.create_body(template=tid)
    if "name" in body or "volumes" in body:
        raise Fail("unnamed explicit check must not send a name or mounts")
    ids = []
    for _ in range(2):
        ctx.reserve()
        code, info, ms = ctx.req("POST", "/v1/sandboxes", body, timeout=180)
        if code not in (200, 201, 202) or not isinstance(info, dict) or not info.get("id"):
            raise Fail(f"unnamed explicit create -> {code}: {str(info)[:200]}")
        sid = info["id"]
        ctx.adopt(sid)
        if sid in ids:
            raise Fail("unkeyed repeated body replayed a previous sandbox")
        ids.append(sid)
        ctx.metric("unnamed_sandbox", sid)
        ctx.time("unnamed_explicit_create", ms)
        ctx.wait_state(sid, {"running"}, timeout=180)
        alive(ctx, sid)
    missing = {**body, "template": "tpl_giga_missing_unnamed"}
    code, info, _ = ctx.req("POST", "/v1/sandboxes", missing, timeout=180)
    if code in (200, 201, 202) and isinstance(info, dict) and info.get("id"):
        ctx.adopt(info["id"])
    if code != 404:
        raise Fail(f"missing explicit template -> {code}: {str(info)[:200]}")
    for sid in ids:
        alive(ctx, sid)
        ctx.delete(sid)
