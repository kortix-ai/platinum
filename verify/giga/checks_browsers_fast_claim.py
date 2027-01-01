"""A warm-pool claim in fewer database round trips (flags.browser_fast_claim; apps/api/src/browsers/warmPool.ts
claimPooled `fast`, browsers/service.ts claimFromPool).

With the warm pool on for the check's own org (limits.org_overrides[org].browserWarmPool, browsers.warm_pool_size
= 1 over "headless,headless:US") and the org's fast claim on (limits.org_overrides[org].browserFastClaim = true),
set with the target's operator credential and put back after, creates served from the pool are what the
default claim gives:

- a plain claim answers running, its CDP URL takes a connection and commits a first navigation, and its
  events read browser.created then browser.ready, in order;
- a viewport claim's pages (the one open at the claim and a new tab) read the viewport;
- a managed claim carries its checked exit (when the org has the managed proxy here; else said so);
- an Idempotency-Key sent again answers 200 with the same browser.

Each timed with the flag off, then on, the same way (POST to answer): warm_pool_claim_create_default and
warm_pool_claim_create_fast, and with a viewport. No operator credential: Skip.
"""
import time
import uuid

from core import Fail, Skip, check
from checks_browsers import _operator_key, _resolves, browsers_on, failure_metric
from checks_browsers_warm_pool import (
    BUCKETS_KEY, SIZE_KEY, _claim, _config, _first_commit, _override, _page_sizes, _put, claimed_from_pool, _sandbox,
)

FIELD = "browserFastClaim"
BUCKETS = "headless,headless:US"
VIEWPORT = {"width": 1024, "height": 640}


def _events(ctx, bid):
    code, b, _ = ctx.req("GET", f"/v1/browsers/{bid}/events?limit=50")
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"GET /v1/browsers/{bid}/events -> {code}: {str(b)[:160]}")
    return [r.get("type") for r in sorted(b.get("rows") or [], key=lambda r: r.get("seq") or 0)]


def _keyed_claim(ctx, made):
    """A plain create with an Idempotency-Key served from the pool, and the same create sent again: both answers."""
    for _ in range(40):
        key = f"giga-fast-claim-{uuid.uuid4().hex}"
        hdr = {"Idempotency-Key": key}
        code, b, _ = ctx.req("POST", "/v1/browsers", {"name": "giga-fast-claim-keyed", "idle_timeout_minutes": 5}, timeout=240,
                             retry_503=False, headers=hdr)
        if code != 201 or not isinstance(b, dict):
            raise Fail(f"keyed create -> {code}: {str(b)[:200]}")
        made.append(b["id"])
        s = _sandbox(ctx, b["sandbox_id"])
        if not claimed_from_pool(b["created_at"], s.get("createdAt") or s.get("created_at")):
            ctx.req("DELETE", f"/v1/browsers/{b['id']}", timeout=120)
            time.sleep(5)
            continue
        code2, again, _ = ctx.req("POST", "/v1/browsers", {"name": "giga-fast-claim-keyed", "idle_timeout_minutes": 5}, timeout=240,
                                  retry_503=False, headers=hdr)
        return b, code2, again
    raise Fail("no keyed create was served from the warm pool")


@check("browsers.warm_pool_fast_claim", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_warm_pool_fast_claim(ctx):
    """With browserFastClaim a warm-pool claim answers as the default one: running, CDP working, events in order, viewport applied, replay."""
    admin = _operator_key(ctx)
    if not admin:
        raise Skip("no operator credential for this target: the warm pool and the fast claim are turned on per org by an override")
    with browsers_on(ctx), failure_metric(ctx):
        org = (ctx.req("GET", "/v1/me")[1] or {}).get("orgId")
        if not org:
            raise Fail("GET /v1/me named no orgId")
        old = _config(ctx, admin)
        made = []
        r = _override(ctx, admin, org, {"set": {"browserWarmPool": True, FIELD: False}})
        was = {k: (r.get("old") or {}).get(k) for k in ("browserWarmPool", FIELD)}
        if (r.get("entry") or {}).get(FIELD) is not False:
            raise Skip(f"{FIELD} is not an org override on this API: it has no fast claim")
        try:
            _put(ctx, admin, BUCKETS_KEY, BUCKETS)
            _put(ctx, admin, SIZE_KEY, 1)
            for on in (False, True):
                _override(ctx, admin, org, {"set": {FIELD: on}})
                tag = "fast" if on else "default"
                a, ms, _ = _claim(ctx, {}, f"giga-fast-claim-{tag}", made)
                ctx.time(f"warm_pool_claim_create_{tag}", ms)
                if a.get("status") != "running" or not a.get("cdp_url"):
                    raise Fail(f"a {tag} claim answered status={a.get('status')!r} cdp_url={bool(a.get('cdp_url'))}")
                evs = _events(ctx, a["id"])
                if evs[:2] != ["browser.created", "browser.ready"]:
                    raise Fail(f"a {tag} claim's events read {evs}, wanted browser.created then browser.ready")
                if not _resolves(a["cdp_url"]):
                    raise Skip("the browser's preview host does not resolve from this runner")
                _, commit_ms = _first_commit(a["cdp_url"])
                ctx.time(f"warm_pool_claim_commit_{tag}", ms + commit_ms)
                w, wms, _ = _claim(ctx, {"viewport": VIEWPORT}, f"giga-fast-claim-viewport-{tag}", made)
                ctx.time(f"warm_pool_claim_create_viewport_{tag}", wms)
                sizes = _page_sizes(w["cdp_url"])
                if len(sizes) < 2 or any(x != [VIEWPORT["width"], VIEWPORT["height"]] for x in sizes):
                    raise Fail(f"a {tag} viewport claim's pages read {sizes}, not {VIEWPORT}")
                wevs = _events(ctx, w["id"])
                if wevs[:2] != ["browser.created", "browser.ready"]:
                    raise Fail(f"a {tag} viewport claim's events read {wevs}, wanted browser.created then browser.ready")
            # Fast: an Idempotency-Key sent again answers the same browser.
            k, code2, again = _keyed_claim(ctx, made)
            if code2 != 200 or not isinstance(again, dict) or again.get("id") != k["id"]:
                raise Fail(f"the same Idempotency-Key again -> {code2}: {str(again)[:160]}, wanted 200 with {k['id']}")
            m, mms, _ = _claim(ctx, {"proxy": {"type": "managed", "country": "US"}}, "giga-fast-claim-us", made)
            if m is None:
                ctx.note("no managed proxy for this org here: the managed fast claim is not checked")
            else:
                ctx.time("warm_pool_claim_create_managed_fast", mms)
                if not (m.get("proxy") or {}).get("exit_ip"):
                    raise Fail(f"a fast managed claim carries no checked exit: {m.get('proxy')}")
        finally:
            for bid in made:
                ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)
            for key, value in ((SIZE_KEY, old.get(SIZE_KEY, 0)), (BUCKETS_KEY, old.get(BUCKETS_KEY))):
                if value is not None:
                    try:
                        _put(ctx, admin, key, value)
                    except Fail as e:
                        ctx.note(f"{key} was not restored: {e}")
            for field, v in was.items():
                patch = {"set": {field: v}} if isinstance(v, bool) else {"unset": [field]}
                try:
                    _override(ctx, admin, org, patch)
                except Fail as e:
                    ctx.note(f"the org override {field} was not restored: {e}")
