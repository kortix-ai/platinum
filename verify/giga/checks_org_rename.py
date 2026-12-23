"""PATCH /v1/auth/orgs/current: an API key renames its organization."""
from contextlib import contextmanager
import os
import time

from checks_deep_account import hide, iso_in, mutating, show
from checks_referrals import PASSWORD, _req, _sign_up
from core import Fail, Skip, check

PATH = "/v1/auth/orgs/current"


@contextmanager
def own_org(ctx):
    """An owner's key for an organization made for this run: a new account's own. The account is deleted afterwards. A rename
    is only ever tried there, so there is no name to put back and no other run to meet. Never on prod."""
    mutating(ctx)
    status, cfg, _, _ = _req(ctx, "GET", "/v1/auth/config")
    if status == 200 and isinstance(cfg, dict) and cfg.get("signupsOpen") is False:
        raise Skip(f"sign-ups are closed on {ctx.t.name}: no organization can be made to rename, and no other is renamed")
    for wait in (5, 10, 0):
        status, b, session = _sign_up(ctx, f"giga-rename-{os.urandom(6).hex()}@example.com")
        if status != 429 or not wait:
            break
        time.sleep(wait)
    if status != 200 or not session:
        raise Fail(f"sign-up -> {status}: {show(b)}")
    try:
        status, b, _, _ = _req(ctx, "POST", "/v1/auth/api-keys", {"name": "giga-tmp-rename", "expires_at": iso_in(900)}, cookie=session)
        if status not in (200, 201) or not (b or {}).get("token"):
            raise Fail(f"POST /v1/auth/api-keys -> {status}")
        yield hide(b["token"])
    finally:
        with ctx.cleanup_phase():
            status, b, _, _ = _req(ctx, "POST", "/api/auth/delete-user", {"password": PASSWORD}, cookie=session)
            if status != 200:
                ctx.note(f"the account made for this run was not deleted -> {status}: {show(b)}")


def org_of(ctx, key):
    code, me, _, _ = _req(ctx, "GET", "/v1/auth/me", token=key)
    if code != 200:
        raise Fail(f"GET /v1/auth/me -> {code}")
    return me["activeOrg"]


@check("auth.org_rename_with_key", "auth", kind="correctness", cost="destructive")
def org_rename_with_key(ctx):
    """An owner's key renames the organization, the new name is read back, and a one-letter name changes nothing. On an organization made for the run."""
    with own_org(ctx) as key:
        was, new = org_of(ctx, key)["name"], f"giga-rename-{os.urandom(4).hex()}"
        code, r, _, _ = _req(ctx, "PATCH", PATH, {"name": new}, token=key)
        if code != 200 or (r.get("name"), r.get("previous_name")) != (new, was):
            raise Fail(f"rename -> {code}: {show(r)}")
        code, r, _, _ = _req(ctx, "PATCH", PATH, {"name": "x"}, token=key)
        if code != 400:
            raise Fail(f"a one-letter name -> {code}: {show(r)}")
        if org_of(ctx, key)["name"] != new:
            raise Fail("the new name is not read back")
    ctx.metric("org_renames_with_key", 1)


@check("auth.org_rename_answers", "auth", kind="correctness", cost="light", needs=("user_token",))
def org_rename_answers(ctx):
    """The route takes the run's own key (an owner's) and refuses a body with no name: 400. That can rename nothing, so it
    runs where no organization can be made for auth.org_rename_with_key."""
    mutating(ctx)
    code, r, _, _ = _req(ctx, "PATCH", PATH, {}, token=ctx.t.key)
    if code != 400:
        raise Fail(f"PATCH {PATH} with no name -> {code}, wanted 400: {show(r)}")
    ctx.metric("org_rename_answered", 1)
