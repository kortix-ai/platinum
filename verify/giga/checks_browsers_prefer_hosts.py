"""Browsers prefer hosts (apps/api/src/browsers/preferHosts.ts; browsers.prefer_hosts, per org
limits.org_overrides[org].browserPreferHosts; unset everywhere by default).

A browser create of an org with preferred hosts ranks those hosts first among the hosts placement would take
anyway; nothing is fenced, so a preferred host that cannot take the create is skipped and the create lands
elsewhere. The check turns the preference on for its own org with the operator key (meta.admin_key_file):
PATCH /internal/admin/org-overrides/<org> {"set": {"browserPreferHosts": [<host id>]}}, waits 45 s for every
control-plane node's config refresh, creates BROWSERS browsers and reads each one's host from its sandbox
(GET /v1/sandboxes/<id>, hostId). It then prefers the OTHER host and does it again, so a pass cannot be the
lottery happening to favour one host. Each browser asks for console_events, which no warm-pool bucket serves,
so every one is a fresh placement, never a pooled browser made before the setting.

It needs two ready, heartbeating, uncordoned general-pool hosts (the lane has two). Every browser is deleted and
the org's old value is put back (or unset), pass or fail.
"""
from __future__ import annotations

import os
import time

import gutil as g
from checks_browsers import browsers_on
from core import Fail, Skip, check, request_pause

BROWSERS = 3
SETTLE_S = 45  # app_config refreshes every 20 s on every control-plane node
FIELD = "browserPreferHosts"


def _admin(ctx):
    p = ctx.t.meta.get("admin_key_file")
    return open(os.path.expanduser(p)).read().strip() if p and os.path.exists(os.path.expanduser(p)) else None


def _as(admin):
    return {"Authorization": f"Bearer {admin}"}


def _placeable(ctx, admin):
    code, rows, _ = ctx.req("GET", "/v1/admin/hosts", timeout=30, headers=_as(admin))
    rows = rows.get("hosts", rows.get("rows", rows)) if isinstance(rows, dict) else rows
    if code != 200 or not isinstance(rows, list):
        raise Fail(f"GET /v1/admin/hosts -> {code}: {str(rows)[:160]}")
    return [h["id"] for h in rows if isinstance(h, dict) and h.get("id") and h.get("state") == "ready"
            and (h.get("hb_age_s") is None or float(h.get("hb_age_s")) < 30)
            and str((h.get("metadata") or {}).get("cordoned", "")) != "true"
            and h.get("pool") in (None, "", "general")]


def _browser_host(ctx, extra):
    """A new browser that is no warm-pool claim: (browser id, its host). Its sandbox is adopted at once."""
    ctx.reserve()
    code, made, _ = ctx.req("POST", "/v1/browsers", {"name": f"giga-prefer-{os.urandom(4).hex()}", "console_events": True, **extra},
                            timeout=240, retry_503=False)
    if code == 503 and isinstance(made, dict) and made.get("code") == "browser_template_unavailable":
        raise Skip("the browser template is still being built on this target")
    sid = made.get("sandbox_id") if isinstance(made, dict) else None
    if sid:
        ctx.adopt(sid)
    if code != 201 or not sid:
        raise Fail(f"browser create -> {code}: {str(made)[:200]}")
    c, got, _ = ctx.req("GET", f"/v1/sandboxes/{sid}", timeout=20)
    host = ((got or {}).get("hostId") or (got or {}).get("host_id")) if isinstance(got, dict) else None
    if not host:
        raise Fail(f"{sid}: GET /v1/sandboxes/<id> -> {c} names no host")
    return made["id"], host


@check("browsers.prefer_hosts", "browsers", kind="correctness", cost="heavy", serial=True, needs=("fleet",))
def prefer_hosts(ctx):
    """With the org's browserPreferHosts naming one general host, every new browser lands on it; naming the
    other host, every new browser lands there instead; the org's old value is put back."""
    admin = _admin(ctx)
    if not admin:
        raise Skip("needs the operator key (meta.admin_key_file): the setting is per org and off by default")
    hosts = _placeable(ctx, admin)
    if len(hosts) < 2:
        raise Skip(f"{len(hosts)} placeable general-pool host(s): a preference needs two to be seen")
    code, me, _ = ctx.req("GET", "/v1/me")
    org = me.get("orgId") if code == 200 and isinstance(me, dict) else None
    if not org:
        raise Fail(f"GET /v1/me -> {code}: named no orgId")

    def patch(body):
        c, b, _ = ctx.req("PATCH", f"/internal/admin/org-overrides/{g.q(org)}", body, timeout=30,
                          retry_503=False, headers=_as(admin))
        if c != 200 or not isinstance(b, dict) or not b.get("ok"):
            raise Fail(f"PATCH /internal/admin/org-overrides/{org} {body} -> {c}: {str(b)[:200]}")
        return b

    # Browsers may be switched off on the target (flags.browsers_enabled, global): a create would 404.
    with browsers_on(ctx):
        made = []
        old = (patch({"set": {FIELD: [hosts[0]]}}).get("old") or {}).get(FIELD)
        ctx.metric("prefer_hosts_old", old if isinstance(old, list) else "unset")
        try:
            for want in (hosts[0], hosts[1]):
                if want != hosts[0]:
                    patch({"set": {FIELD: [want]}})
                request_pause(ctx, SETTLE_S)
                got = []
                for _ in range(BROWSERS):
                    bid, host = _browser_host(ctx, {})
                    made.append(bid)
                    got.append(host)
                ctx.metric(f"prefer_hosts_on_preferred_{len(made) // BROWSERS}", sum(1 for h in got if h == want))
                off = [h for h in got if h != want]
                if off:
                    raise Fail(f"browserPreferHosts [{want}]: {len(off)} of {BROWSERS} new browsers landed elsewhere: {got}")
        finally:
            with ctx.cleanup_phase():
                for bid in made:
                    ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)
                for sid in list(ctx.sandboxes):
                    ctx.delete(sid)
                patch({"set": {FIELD: old}} if isinstance(old, list) else {"unset": [FIELD]})


# ── the warm pool's fallback floor ───────────────────────────────────────────
#
# limits.org_overrides[org].browserWarmPoolFallbackFloor (config.ts browserWarmPoolFallbackFloorFor, 0..64): the pooled
# browsers of each of the org's buckets kept OFF its preferred hosts (preferHosts.ts wantsFloorFill), so a burst
# larger than the preferred hosts serve well is split across hosts; claims still take the preferred hosts' first.

FLOOR_FIELD = "browserWarmPoolFallbackFloor"
FLOOR = 2
POOL = 4  # headless browsers in the org's bucket: FLOOR off the preferred host, the rest on it
POOL_FIELDS = ("browserWarmPool", "browserWarmPoolSizes", FIELD, FLOOR_FIELD)
SIZE_KEY, BUCKETS_KEY, FILLS_KEY = "browsers.warm_pool_size", "browsers.warm_pool_buckets", "browsers.warm_pool_fills"
FILL_WAIT_S = 420
LEFTOVER_WAIT_S = 120


def pooled_split(rows, org, preferred):
    """(pooled sandboxes of `org` on the preferred host, on any other host, still unplaced or not running), from
    /internal/admin/sandboxes.json rows: a pooled browser's sandbox carries metadata.pool until its claim."""
    on = off = waiting = 0
    for r in rows or []:
        if not isinstance(r, dict) or r.get("orgId") != org or not (r.get("metadata") or {}).get("pool"):
            continue
        host = r.get("hostId")
        if not host or r.get("state") != "running":
            waiting += 1
        elif host == preferred:
            on += 1
        else:
            off += 1
    return on, off, waiting


def _pooled(ctx, admin, org, preferred):
    code, b, _ = ctx.req("GET", f"/internal/admin/sandboxes.json?include_pool=true&q={g.q(org)}&limit=500", timeout=30,
                         headers=_as(admin))
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"GET /internal/admin/sandboxes.json -> {code}: {str(b)[:160]}")
    return pooled_split(b.get("rows"), org, preferred)


@check("browsers.warm_pool_fallback_floor", "browsers", kind="correctness", cost="heavy", serial=True, needs=("fleet",))
def warm_pool_fallback_floor(ctx):
    """With the org's browserWarmPoolFallbackFloor F and one preferred host, its filled warm-pool bucket holds at
    least F pooled browsers on the other host and the rest on the preferred one, and a claim still takes a
    preferred-host browser; every setting is put back."""
    admin = _admin(ctx)
    if not admin:
        raise Skip("needs the operator key (meta.admin_key_file): the warm pool and its floor are set per org")
    hosts = _placeable(ctx, admin)
    if len(hosts) < 2:
        raise Skip(f"{len(hosts)} placeable general-pool host(s): a floor off the preferred host needs two")
    code, me, _ = ctx.req("GET", "/v1/me")
    org = me.get("orgId") if code == 200 and isinstance(me, dict) else None
    if not org:
        raise Fail(f"GET /v1/me -> {code}: named no orgId")
    preferred = hosts[0]
    from checks_browsers_warm_pool import _claim, _config, _put, _sandbox

    def patch(body):
        c, b, _ = ctx.req("PATCH", f"/internal/admin/org-overrides/{g.q(org)}", body, timeout=30,
                          retry_503=False, headers=_as(admin))
        if c != 200 or not isinstance(b, dict) or not b.get("ok"):
            raise Fail(f"PATCH /internal/admin/org-overrides/{org} {body} -> {c}: {str(b)[:200]}")
        return b

    with browsers_on(ctx):
        cfg = _config(ctx, admin)
        overrides = cfg.get("limits.org_overrides")
        own = overrides.get(org) if isinstance(overrides, dict) else None
        if not (isinstance(own, dict) and own.get("browserWarmPool") is True):
            # Pooled browsers a check before this one left behind are retired once its grant is gone: wait for them,
            # so the bucket this check fills is its own.
            end = time.monotonic() + LEFTOVER_WAIT_S
            while sum(_pooled(ctx, admin, org, preferred)) and time.monotonic() < end:
                request_pause(ctx, 5)
            left = sum(_pooled(ctx, admin, org, preferred))
            if left:
                raise Fail(f"the org still holds {left} pooled browser(s) {LEFTOVER_WAIT_S} s after its warm pool was off")
        # An API without the field refuses it (400, not patchable): nothing to check there.
        c, probe, _ = ctx.req("PATCH", f"/internal/admin/org-overrides/{g.q(org)}", {"set": {FLOOR_FIELD: FLOOR}}, timeout=30,
                              retry_503=False, headers=_as(admin))
        if c == 400 and "not patchable" in str(probe):
            raise Skip(f"{FLOOR_FIELD} is not an org override on this API")
        if c != 200 or not isinstance(probe, dict) or not probe.get("ok"):
            raise Fail(f"PATCH {FLOOR_FIELD} {FLOOR} -> {c}: {str(probe)[:200]}")
        old = {f: (probe.get("old") or {}).get(f) for f in POOL_FIELDS}
        made = []
        try:
            for bad in (65, 2.5, -1, "2"):
                c, b, _ = ctx.req("PATCH", f"/internal/admin/org-overrides/{g.q(org)}", {"set": {FLOOR_FIELD: bad}}, timeout=30,
                                  retry_503=False, headers=_as(admin))
                if c != 400:
                    raise Fail(f"{FLOOR_FIELD} = {bad!r} was not refused: {c} {str(b)[:160]}")
            # One fill at a time (fills started together read the same count, preferHosts.ts wantsFloorFill), one
            # bucket, the pool switched on: set before the grant, so the region's keeper never sees one without them.
            if not (cfg.get(SIZE_KEY) or 0) > 0:
                _put(ctx, admin, SIZE_KEY, 1)
            _put(ctx, admin, BUCKETS_KEY, "headless")
            _put(ctx, admin, FILLS_KEY, 1)
            entry = patch({"set": {"browserWarmPool": True, "browserWarmPoolSizes": {"headless": POOL}, FIELD: [preferred],
                                   FLOOR_FIELD: FLOOR}}).get("entry") or {}
            if entry.get(FLOOR_FIELD) != FLOOR:
                raise Fail(f"the org's override entry does not read {FLOOR_FIELD} {FLOOR} after the PATCH: {str(entry)[:200]}")
            t0 = time.monotonic()
            on = off = waiting = 0
            while time.monotonic() - t0 < FILL_WAIT_S:
                on, off, waiting = _pooled(ctx, admin, org, preferred)
                if on + off >= POOL and not waiting:
                    break
                request_pause(ctx, 5)
            ctx.time("fallback_floor_fill", int((time.monotonic() - t0) * 1000))
            ctx.metric("fallback_floor_pooled_on_preferred", on)
            ctx.metric("fallback_floor_pooled_on_other", off)
            if on + off < POOL:
                raise Fail(f"the bucket did not fill to {POOL} within {FILL_WAIT_S} s: {on} on the preferred host, {off} on the other, {waiting} placing")
            if off < FLOOR:
                raise Fail(f"floor {FLOOR}: only {off} of {on + off} pooled browsers are off the preferred host ({on} on it)")
            if on < 1:
                raise Fail(f"floor {FLOOR} of {POOL}: no pooled browser is on the preferred host ({off} off it)")
            # The last fill's Chromium answers a few seconds after its sandbox runs: a claim takes ready ones only.
            request_pause(ctx, 15)
            b, ms, _ = _claim(ctx, {}, "giga-fallback-floor-claim", made)
            ctx.time("fallback_floor_claim_create", ms)
            got = _sandbox(ctx, b["sandbox_id"])
            host = got.get("hostId") or got.get("host_id")
            ctx.metric("fallback_floor_claim_on_preferred", int(host == preferred))
            if host != preferred:
                raise Fail(f"a claim with {on} pooled browsers on the preferred host took one on {host}, not {preferred}")
        finally:
            with ctx.cleanup_phase():
                for bid in made:
                    ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)
                back = {"set": {f: v for f, v in old.items() if v is not None},
                        "unset": [f for f, v in old.items() if v is None]}
                patch({k: v for k, v in back.items() if v})
                for key in (SIZE_KEY, BUCKETS_KEY, FILLS_KEY):
                    if cfg.get(key) is not None:
                        try:
                            _put(ctx, admin, key, cfg[key])
                        except Fail as e:
                            ctx.note(f"{key} was not restored: {e}")
