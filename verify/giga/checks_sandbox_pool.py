"""An org granted sandboxWarmPool gets a ready sandbox from its pool on a plain create (sandboxPool.ts).

A plain create (a template, its own size, no env, no volumes, no network, ...) of a granted org notes its bucket;
the region's leader then keeps that many ready sandboxes of the bucket, made ahead as platform inventory, and the
org's next plain create takes one and answers at once with "via": "pool". The check grants its own org a pool of
one (the target's operator credential, meta.admin_key_file, like sandbox.inline_stateful), times the regular path with one
skipWarmPool create, then makes plain creates until one answers from the pool (the first notes the bucket; a bucket an
earlier run noted is filled at once, so the very first may), and asserts what a user sees: a running sandbox at once, a
command answering in it, the sandbox in the org's list with the create's name and metadata, and the claim faster than
the regular path. The org's old value is put back afterwards (unset when
it had none), and the keeper retires what the pool still holds within a minute.
"""
import os
import time

from core import Fail, Skip, check
from checks_browsers import _operator_key
from checks_browser_proxy_targeting import _org, org_override

# Each control-plane node rereads limits.org_overrides every 20 s (config.ts): the grant is waited out first.
CONFIG_REREAD_S = 25
# The leader's keeper passes every 2 s; a fill is one create (a restore, or a cold boot), ready in seconds.
POOL_WAIT_S = 180


def _create(ctx, body, name):
    code, b, ms = ctx.req("POST", "/v1/sandboxes", {**body, "name": name,
                                                    "metadata": {"giga_run": ctx.run_id, "giga_step": name},
                                                    "wait": True}, timeout=600)
    if code not in (200, 201) or not isinstance(b, dict) or not b.get("id"):
        raise Fail(f"{name}: plain create -> HTTP {code}: {str(b)[:200]}")
    ctx.adopt(b["id"])
    return b, ms


@check("sandbox.warm_pool_claim", "lifecycle", kind="correctness", cost="heavy", serial=True)
def warm_pool_claim(ctx):
    """With the org's sandboxWarmPool grant, a plain create answers from the pool: running at once, usable, listed."""
    key = _operator_key(ctx)
    if not key:
        raise Skip("this target gives no operator credential (meta.admin_key_file) to grant sandboxWarmPool")
    org = _org(ctx)
    # No template, no size: the target's default template at its own size, the plainest create there is.
    body = {}
    run = os.urandom(3).hex()
    ctx.reserve()
    with org_override(ctx, key, org, "sandboxWarmPool", 1):
        time.sleep(CONFIG_REREAD_S)
        # The regular path's time for the same create: skipWarmPool never takes a pooled sandbox (nor notes a bucket).
        cold, cold_ms = _create(ctx, {**body, "skipWarmPool": True}, f"giga-pool-cold-{run}")
        if cold.get("via") == "pool":
            raise Fail(f"a create with skipWarmPool answered from the pool ({cold['id']})")
        ctx.time("create_plain_regular_api", cold_ms)
        ctx.req("DELETE", f"/v1/sandboxes/{cold['id']}", timeout=120)
        # Plain creates until one answers from the pool. The first notes the bucket; a bucket an earlier run noted
        # (kept 8 days) is filled as soon as the grant is read, so the very first may already be from the pool.
        end = time.monotonic() + POOL_WAIT_S
        n = 0
        while True:
            n += 1
            name = f"giga-pool-{run}-{n}"
            got, ms = _create(ctx, body, name)
            if got.get("via") == "pool":
                break
            ctx.req("DELETE", f"/v1/sandboxes/{got['id']}", timeout=120)
            if time.monotonic() > end:
                raise Fail(f"no plain create of a granted org answered from its pool within {POOL_WAIT_S} s "
                           f"({n} creates, last via={got.get('via')!r})")
            time.sleep(4)
        ctx.time("create_plain_pool_api", ms)
        ctx.metric("pool_claim_after_creates", n)
        sid = got["id"]
        if got.get("state") != "running":
            raise Fail(f"a create from the pool answered state={got.get('state')!r}, not running: {str(got)[:200]}")
        # Usable at once: a command answers in it.
        t0 = time.monotonic()
        code, ex, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/exec", {"cmd": ["sh", "-c", "echo pool-ok"], "timeout_ms": 30000}, timeout=60)
        ex = (ex or {}).get("result", ex) if isinstance(ex, dict) else {}
        if code != 200 or "pool-ok" not in str(ex.get("stdout", "")):
            raise Fail(f"exec in the sandbox from the pool -> HTTP {code}: {str(ex)[:200]}")
        ctx.time("pool_first_exec_api", (time.monotonic() - t0) * 1000)
        # The org's own sandbox now: its name and metadata, in its list.
        code, s, _ = ctx.req("GET", f"/v1/sandboxes/{sid}")
        if code != 200 or s.get("name") != name or (s.get("metadata") or {}).get("giga_step") != name:
            raise Fail(f"GET /v1/sandboxes/{sid} -> HTTP {code}: the claim's name and metadata are not on it: {str(s)[:240]}")
        if "pool" in (s.get("metadata") or {}) or "pool_key" in (s.get("metadata") or {}):
            raise Fail(f"the sandbox from the pool still carries the pool marks: {s.get('metadata')}")
        code, lst, _ = ctx.req("GET", "/v1/sandboxes?limit=200")
        ids = [r.get("id") for r in (lst if isinstance(lst, list) else (lst or {}).get("rows") or [])]
        if sid not in ids:
            raise Fail(f"the sandbox from the pool {sid} is not in the org's list")
        if ms >= cold_ms:
            raise Fail(f"the create from the pool took {ms} ms, not less than the regular path's {cold_ms} ms (skipWarmPool)")
        ctx.req("DELETE", f"/v1/sandboxes/{sid}", timeout=120)
