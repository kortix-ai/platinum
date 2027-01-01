"""Spawn rate limits per org (apps/api/src/config.ts orgSpawnLimits, api/sandboxes.ts spawnThrottled).

The platform's spawn buckets are 5 creates/s with a burst of 20 per source IP, and 20/s with a burst
of 100 per org. A client that opens 100 sandboxes at once from one runner got 20 through and 429s for
the rest. limits.org_overrides[org].spawnIpBurst / spawnIpRatePerS give one org its own per-IP bucket
with its own numbers.

The check drives it on org B (meta.other_key_file), so org A's checks never see a changed limit:
  - org B gets spawnIpBurst 50 / spawnIpRatePerS 1 from the operator key (meta.admin_key_file);
  - 40 creates at once from this runner are all admitted (none is 429): the platform burst of 20 refuses
    about half of them;
  - 15 more: each 429 among them names bucket "ip", burst 50 and 1/s, the org's numbers, not the
    platform's (how many are refused depends on how many control-plane processes share the 55);
  - org B's override is put back as it was.
Every create carries a body that fails validation. The limiter charges a create before it parses the
body (spawnThrottled runs first), so an admitted create is a 400 and no sandbox is ever made.
"""
from __future__ import annotations

import json
import os
from concurrent.futures import ThreadPoolExecutor

import gutil as g
from core import Fail, Skip, check, request_pause

SETTLE_S = 45  # app_config refreshes every 20 s on every control-plane node (config.ts REFRESH_MS)
FIELDS = ("spawnIpBurst", "spawnIpRatePerS")
GRANT = {"spawnIpBurst": 50, "spawnIpRatePerS": 1}
FIRST, SECOND = 40, 15
INVALID_BODY = json.dumps({"cpu": "not-a-number"}).encode()


def _key_file(ctx, meta_key, env=None):
    k = os.environ.get(env, "") if env else ""
    path = ctx.t.meta.get(meta_key)
    if not k and path and os.path.exists(os.path.expanduser(path)):
        k = open(os.path.expanduser(path)).read().strip()
    return k or None


def _as(ctx, key, method, path, data=None):
    return g.raw(ctx, method, path, data=data, auth=False, retry_429=False, timeout=30,
                 headers={"Authorization": f"Bearer {key}", "Content-Type": "application/json"})


def _patch(ctx, admin, org, body):
    code, b = _as(ctx, admin, "PATCH", f"/internal/admin/org-overrides/{org}", json.dumps(body).encode())
    b = g.jbody(b)
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"PATCH /internal/admin/org-overrides/{org} {body} -> {code}: {str(b)[:200]}")
    return b


def _burst(ctx, key, n):
    """n creates at once; (admitted, refusals): admitted are the 400s, refusals the 429 bodies."""
    with ThreadPoolExecutor(max_workers=n) as pool:
        answers = list(pool.map(lambda _: _as(ctx, key, "POST", "/v1/sandboxes", INVALID_BODY), range(n)))
    admitted, refused = 0, []
    for code, body in answers:
        if code == 400:
            admitted += 1
        elif code == 429:
            refused.append(g.jbody(body))
        else:
            raise Fail(f"POST /v1/sandboxes with an invalid body -> {code}: {str(body)[:200]} "
                       "(wanted 400 past the limiter, or 429 from it)")
    return admitted, refused


@check("limits.spawn_ip_burst_per_org", "limits")
def spawn_ip_burst_per_org(ctx):
    """An org's own spawnIpBurst / spawnIpRatePerS admit a 40-create burst from one IP that the platform
    burst of 20 refuses half of, and refuse past the org's 50 with a 429 that names the org's numbers."""
    admin = _key_file(ctx, "admin_key_file")
    kb = _key_file(ctx, "other_key_file", "GIGA_OTHER_KEY")
    if not admin or not kb:
        raise Skip("needs the operator key (meta.admin_key_file) and org B's key (meta.other_key_file)")
    code, me = _as(ctx, kb, "GET", "/v1/me")
    org = (g.jbody(me) or {}).get("orgId") if code == 200 else None
    if not org:
        raise Fail(f"GET /v1/me as org B -> {code}: {str(me)[:160]}")
    old = (_patch(ctx, admin, org, {"set": GRANT}).get("old") or {})
    try:
        request_pause(ctx, SETTLE_S)
        admitted, refused = _burst(ctx, kb, FIRST)
        ctx.metric("burst40_admitted", admitted)
        ctx.metric("burst40_refused", len(refused))
        if refused:
            raise Fail(f"{len(refused)} of {FIRST} creates at once were refused with spawnIpBurst 50: "
                       f"{str(refused[0])[:200]}")
        admitted2, refused2 = _burst(ctx, kb, SECOND)
        ctx.metric("past50_refused", len(refused2))
        # The buckets live in each control-plane process: on a lane with more than one (or a
        # blue-green overlap) the 55 split across them and need not pass 50 on any one, so the
        # count is recorded, not required. Every refusal there is must name the org's numbers.
        for r in refused2:
            if not isinstance(r, dict) or (r.get("bucket"), r.get("burst"), r.get("limit_per_s")) != ("ip", 50, 1):
                raise Fail(f"a 429 past the org's burst named {str(r)[:200]}, wanted bucket ip, burst 50, limit_per_s 1")
    finally:
        back = {k: old[k] for k in FIELDS if k in old}
        _patch(ctx, admin, org, {**({"set": back} if back else {}), "unset": [k for k in FIELDS if k not in old]})


MUT_FIELDS = ("mutBurst", "mutRatePerS")
MUT_GRANT = {"mutBurst": 200, "mutRatePerS": 50}
MUT_N = 100


@check("limits.org_write_burst_per_org", "limits")
def org_write_burst_per_org(ctx):
    """An org's own mutBurst / mutRatePerS admit 100 writes at once that the platform's write bucket (burst 60)
    refuses part of. The writes are POST /exec to a sandbox id that does not exist: the org's write bucket
    charges them before the route runs, so each admitted one is a 404 and nothing is created."""
    admin = _key_file(ctx, "admin_key_file")
    kb = _key_file(ctx, "other_key_file", "GIGA_OTHER_KEY")
    if not admin or not kb:
        raise Skip("needs the operator key (meta.admin_key_file) and org B's key (meta.other_key_file)")
    code, me = _as(ctx, kb, "GET", "/v1/me")
    org = (g.jbody(me) or {}).get("orgId") if code == 200 else None
    if not org:
        raise Fail(f"GET /v1/me as org B -> {code}: {str(me)[:160]}")
    old = (_patch(ctx, admin, org, {"set": MUT_GRANT}).get("old") or {})
    body = json.dumps({"cmd": "true"}).encode()
    try:
        request_pause(ctx, SETTLE_S)
        with ThreadPoolExecutor(max_workers=MUT_N) as pool:
            answers = list(pool.map(lambda _: _as(ctx, kb, "POST", "/v1/sandboxes/sbx_00000000000000000000000000/exec", body),
                                    range(MUT_N)))
        refused = [g.jbody(b) for c, b in answers if c == 429]
        other = [(c, str(b)[:120]) for c, b in answers if c not in (404, 429)]
        ctx.metric("writes100_refused", len(refused))
        if other:
            raise Fail(f"POST /exec to a missing sandbox -> {other[:2]} (wanted 404 past the write bucket, or 429)")
        if refused:
            raise Fail(f"{len(refused)} of {MUT_N} writes at once were refused with mutBurst 200: {str(refused[0])[:200]}")
    finally:
        back = {k: old[k] for k in MUT_FIELDS if k in old}
        _patch(ctx, admin, org, {**({"set": back} if back else {}), "unset": [k for k in MUT_FIELDS if k not in old]})
