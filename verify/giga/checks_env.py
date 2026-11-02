"""Sandbox environment: create-time envVars, PATCH /:id/env (merge, null removes), and
what survives a stop/start. Contract: apps/api/src/api/sandboxes.ts PATCH /:id/env —
exec injects the sandbox's envVars per call, so a PATCH reaches the NEXT exec; a running
process keeps the environment it started with."""
from __future__ import annotations

import time

import gutil as g
from core import Fail, check


def _env(ctx, sid, key):
    return ctx.exec(sid, f"printf '%s' \"${{{key}-UNSET}}\"", check_rc=False)[0]


@check("env.create_env_visible", "env")
def create_env(ctx):
    """envVars set at create are visible to exec."""
    sid, _ = ctx.create(envVars={"GIGA_A": "alpha", "GIGA_SPACE": "a b c"})
    if _env(ctx, sid, "GIGA_A") != "alpha" or _env(ctx, sid, "GIGA_SPACE") != "a b c":
        raise Fail(f"create envVars not visible: GIGA_A={_env(ctx, sid, 'GIGA_A')!r}")


@check("env.patch_merges_and_reaches_new_exec", "env")
def patch_env(ctx):
    """PATCH env adds and changes keys, null removes one, untouched keys stay; the next exec sees all
    of it, removals included, and the receipt says so (applies = next_exec on a running sandbox)."""
    sid, _ = ctx.create(envVars={"GIGA_KEEP": "k", "GIGA_DROP": "d", "GIGA_CHG": "old"})
    code, b, _ = ctx.req("PATCH", f"/v1/sandboxes/{sid}/env", {"env": {"GIGA_NEW": "n", "GIGA_CHG": "new", "GIGA_DROP": None}})
    if code != 200:
        raise Fail(f"PATCH env -> {code}: {str(b)[:160]}")
    applies = (b or {}).get("applies") if isinstance(b, dict) else None
    time.sleep(1.5)  # the CP's exec row cache lives ~1 s
    got = {k: _env(ctx, sid, k) for k in ("GIGA_KEEP", "GIGA_DROP", "GIGA_CHG", "GIGA_NEW")}
    want = {"GIGA_KEEP": "k", "GIGA_DROP": "UNSET", "GIGA_CHG": "new", "GIGA_NEW": "n"}
    if got != want:
        raise Fail(f"after PATCH the next exec sees {got}, wanted {want}")
    if applies != "next_exec":
        raise Fail(f"the next exec saw the PATCH, but the receipt says applies={applies!r}, not 'next_exec'")


@check("env.patch_survives_stop_start", "env")
def patch_survives(ctx):
    """A PATCHed value is still there after stop/start (the bug PATCH /env exists to fix)."""
    sid, _ = ctx.create(envVars={"GIGA_TOKEN": "v1"})
    code, b, _ = ctx.req("PATCH", f"/v1/sandboxes/{sid}/env", {"env": {"GIGA_TOKEN": "v2"}})
    if code != 200:
        raise Fail(f"PATCH env -> {code}: {str(b)[:160]}")
    g.stop(ctx, sid)
    g.start(ctx, sid)
    time.sleep(1.5)
    if _env(ctx, sid, "GIGA_TOKEN") != "v2":
        raise Fail(f"after stop/start the token reads {_env(ctx, sid, 'GIGA_TOKEN')!r}, wanted the PATCHed v2")


@check("env.patch_validation", "env")
def patch_validation(ctx):
    """A malformed env body is a 400 invalid_env, not a 500."""
    sid, _ = ctx.create()
    code, b, _ = ctx.req("PATCH", f"/v1/sandboxes/{sid}/env", {"env": "not-an-object"}, retry_503=False)
    if code != 400:
        raise Fail(f"malformed env -> {code}: {str(b)[:160]}")
    if isinstance(b, dict) and b.get("code") not in (None, "invalid_env"):
        raise Fail(f"malformed env code {b.get('code')!r}, wanted invalid_env")
