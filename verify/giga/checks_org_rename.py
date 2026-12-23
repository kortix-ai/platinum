"""PATCH /v1/auth/orgs/current: an API key renames its organization."""
from contextlib import contextmanager
from dataclasses import dataclass
import os
import time

from checks_deep_account import other_key
from core import Fail, Skip, check

PATH = "/v1/auth/orgs/current"
RESTORE_TRIES = 5


@dataclass(frozen=True)
class Org:
    key: str
    id: str
    name: str


def rename(ctx, key, name):
    code, r, _ = ctx.req("PATCH", PATH, {"name": name}, headers={"Authorization": f"Bearer {key}"})
    return code, r if isinstance(r, dict) else {}


def _read(ctx, key):
    code, me, _ = ctx.req("GET", "/v1/auth/me", headers={"Authorization": f"Bearer {key}"})
    org = me.get("activeOrg") if code == 200 and isinstance(me, dict) else None
    if not org or not org.get("id"):
        raise Fail(f"GET /v1/auth/me -> {code}, no organization")
    return org["id"], org["name"]


def name_of(ctx, org):
    return _read(ctx, org.key)[1]


def _can_restore(name):
    """The route's own rule: 2 to 80 characters (UTF-16 units, as it counts) with no space around them. Organizations
    can hold other names: the dashboard renames to one letter."""
    return name == name.strip() and 2 <= len(name.encode("utf-16-le")) // 2 <= 80


def _restore(ctx, org, first):
    last = ""
    for n in range(RESTORE_TRIES):
        if n:
            time.sleep(n)
        try:
            code, _ = rename(ctx, org.key, org.name)
            last = f"PATCH -> {code}"
            now = name_of(ctx, org)
            if now == org.name:
                return
            last += f", and it is named {now!r}"
        except Fail as e:
            last += f", {e}"
    raise Fail(f"organization {org.id} was NOT given its name back: rename it to {org.name!r} by hand. "
               f"{RESTORE_TRIES} tries, the last: {last}" + (f". The check itself failed on: {first}" if first else ""))


@contextmanager
def org_to_rename(ctx):
    """An organization a check may rename; it has its old name again afterwards, or the check fails and says which has not.
    It is the target's second organization, kept for checks like this, or the run's own where there is none. One whose
    name the route would not take back is not touched."""
    try:
        key = other_key(ctx)
    except Skip:
        key = ctx.t.key
    org = Org(key, *_read(ctx, key))
    if not _can_restore(org.name):
        raise Skip(f"organization {org.id} is named {org.name!r}, which PATCH {PATH} would not take back")
    # The API's word on it too. This changes nothing: it is the name the organization has.
    code, r = rename(ctx, key, org.name)
    if code != 200 or r.get("name") != org.name:
        raise Fail(f"PATCH {PATH} with the name organization {org.id} has -> {code}: {str(r)[:160]}")
    first = None
    try:
        yield org
    except BaseException as e:
        first = e
        raise
    finally:
        with ctx.cleanup_phase():   # after the run's deadline too
            _restore(ctx, org, first)


@check("auth.org_rename_with_key", "auth", kind="correctness", cost="destructive", needs=("user_token",))
def org_rename_with_key(ctx):
    """An owner's key renames the organization, the new name is read back, and a one-letter name changes nothing. The old name is put back."""
    with org_to_rename(ctx) as org:
        new = f"giga-rename-{os.urandom(4).hex()}"
        code, r = rename(ctx, org.key, new)
        if code != 200 or (r.get("name"), r.get("previous_name")) != (new, org.name):
            raise Fail(f"rename -> {code}: {str(r)[:160]}")
        code, r = rename(ctx, org.key, "x")
        if code != 400:
            raise Fail(f"a one-letter name -> {code}: {str(r)[:160]}")
        if name_of(ctx, org) != new:
            raise Fail("the new name is not read back")
    ctx.metric("org_renames_with_key", 1)
