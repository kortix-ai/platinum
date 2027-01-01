"""An org's default host pool (limits.org_overrides[org].defaultPool, config.ts orgDefaultPool): a create that names
no pool goes to the org's granted default pool, and to the general fleet when that pool has no room.

The check grants its own org a dedicated pool named for the run, and makes it the org's default in the same patch.
It uses the target's operator credential (meta.admin_key_file), as sandbox.warm_pool_claim does. No host is in that
pool, so it shows what a user sees when a default pool is full. A create that names no pool answers 201, running. It
reports the default pool with pool_fallback 'any' and placed_pool 'general', and is never refused. A create that names
'general' keeps the general fleet (pool null). Placement onto a pool host is proven at the route by
apps/api/src/api/sandboxes.pool.int.test.ts. The release lane has no dedicated host, and moving one of its two hosts
into a pool would take it from the gate's other checks. The org's pools and defaultPool go back as they were read.
"""
import os
import time

from core import Fail, Skip, check
from checks_browsers import _operator_key
from checks_browser_proxy_targeting import _org, _patch

# Each control-plane node rereads limits.org_overrides every 20 s (config.ts): the grant is waited out first.
CONFIG_REREAD_S = 25


def _create(ctx, body, name):
    code, b, _ = ctx.req("POST", "/v1/sandboxes", {**body, "name": name, "skipWarmPool": True,
                                                   "metadata": {"giga_run": ctx.run_id, "giga_step": name},
                                                   "wait": True}, timeout=600)
    if code not in (200, 201) or not isinstance(b, dict) or not b.get("id"):
        raise Fail(f"{name}: create -> HTTP {code}: {str(b)[:240]}")
    ctx.adopt(b["id"])
    return b


@check("sandbox.org_default_pool", "lifecycle", kind="correctness", cost="heavy", serial=True)
def org_default_pool(ctx):
    """With a granted defaultPool, a create naming no pool reports that pool and, the pool full, lands on general."""
    key = _operator_key(ctx)
    if not key:
        raise Skip("this target gives no operator credential (meta.admin_key_file) to grant a pool and its default")
    org = _org(ctx)
    run = os.urandom(3).hex()
    pool = f"giga-dp-{run}"
    ctx.reserve()
    got = _patch(ctx, key, org, {"set": {"pools": [pool], "defaultPool": pool}})
    old = got.get("old") or {}
    try:
        time.sleep(CONFIG_REREAD_S)
        plain = _create(ctx, {}, f"giga-dp-plain-{run}")
        seen = {k: plain.get(k) for k in ("pool", "pool_fallback", "placed_pool", "state")}
        if plain.get("pool") != pool or plain.get("pool_fallback") != "any":
            raise Fail(f"a create naming no pool did not take the org's default pool {pool!r} with fallback 'any': {seen}")
        if plain.get("placed_pool") != "general":
            raise Fail(f"no host is in {pool!r}, so the create should have spilled to the general fleet: {seen}")
        if plain.get("state") != "running":
            raise Fail(f"the defaulted create is not running after a blocking create: {seen}")
        code, s, _ = ctx.req("GET", f"/v1/sandboxes/{plain['id']}")
        if code != 200 or s.get("pool") != pool or s.get("placedPool") != "general":
            raise Fail(f"GET /v1/sandboxes/{plain['id']} -> {code}: pool {s.get('pool')!r}, placedPool {s.get('placedPool')!r}")
        general = _create(ctx, {"pool": "general"}, f"giga-dp-general-{run}")
        if general.get("pool") is not None:
            raise Fail(f"a create naming 'general' took the org's default pool: pool {general.get('pool')!r}")
        ctx.metric("defaulted_pool_reported", 1)
        for sb in (plain, general):
            ctx.req("DELETE", f"/v1/sandboxes/{sb['id']}", timeout=120)
    finally:
        back = {"set": {}, "unset": []}
        for field in ("pools", "defaultPool"):
            if field in old:
                back["set"][field] = old[field]
            else:
                back["unset"].append(field)
        # A default outside the grant (stored before the PATCH refused one) cannot be written back: it is
        # unset, which every create already treated it as.
        if "defaultPool" in back["set"] and back["set"]["defaultPool"] not in (back["set"].get("pools") or []):
            ctx.note(f"the org's defaultPool {back['set']['defaultPool']!r} was outside its pools grant: unset, not restored")
            del back["set"]["defaultPool"]
            back["unset"].append("defaultPool")
        if not back["set"]:
            del back["set"]
        if not back["unset"]:
            del back["unset"]
        _patch(ctx, key, org, back)
        # Every node rereads the overrides within 20 s: until then a create elsewhere could still take the
        # run's pool as its default, so the next check starts after that.
        time.sleep(CONFIG_REREAD_S)
