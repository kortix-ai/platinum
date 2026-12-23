"""PATCH /v1/auth/orgs/current: an API key renames its organization."""
import os

from core import Fail, check


def _name(ctx):
    code, me, _ = ctx.req("GET", "/v1/auth/me")
    if code != 200:
        raise Fail(f"GET /v1/auth/me -> {code}")
    return me["activeOrg"]["name"]


@check("auth.org_rename_with_key", "auth", kind="correctness", cost="destructive", needs=("user_token",))
def org_rename_with_key(ctx):
    """An owner's key renames the organization, the new name is read back, and a one-letter name changes nothing. The old name is put back."""
    was, new = _name(ctx), f"giga-rename-{os.urandom(4).hex()}"
    try:
        code, r, _ = ctx.req("PATCH", "/v1/auth/orgs/current", {"name": new})
        if code != 200 or (r.get("name"), r.get("previous_name")) != (new, was):
            raise Fail(f"rename -> {code}: {str(r)[:160]}")
        code, r, _ = ctx.req("PATCH", "/v1/auth/orgs/current", {"name": "x"})
        if code != 400:
            raise Fail(f"a one-letter name -> {code}: {str(r)[:160]}")
        if _name(ctx) != new:
            raise Fail("the new name is not read back")
        ctx.metric("org_renames_with_key", 1)
    finally:
        if _name(ctx) != was:
            ctx.req("PATCH", "/v1/auth/orgs/current", {"name": was})
