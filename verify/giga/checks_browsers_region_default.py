"""An org's default browser region (config.ts browserRegionFor; limits.org_overrides[org].browserRegion; unset by
default), api/browsers.ts POST /v1/browsers.

A browser create that names no region lands in the org's browserRegion, as if it had named it: a region this
control plane serves is made here, any other is forwarded whole to the region's API. A region the create names
wins, and a default the org may not use is no default. Before it, a create naming no region always landed in the
browser template's region, so a client that never sends one (a published SDK adapter) got the home region
whatever its org was set up for.

The default must be a region the org may be granted: the org-overrides PATCH takes only configured public region
keys in `regions` (api/admin.ts), so the check works with a real one, never a made-up name.

The check, with the operator key (meta.admin_key_file), on its own org:
1. Baseline: a create naming no region, and the region it answers with.
2. The default is applied, to another configured region R, granted:
   - R is listed by GET /v1/regions (it has hosts; Prod's us-east): the create lands in R.
   - R is configured (placement.regions) but not listed (no hosts; a single-region lane's us-east): the create
     answers exactly as a create naming R does (same status and code), which is not the baseline's landing.
   No configured region but the baseline's: Skip, nothing a default could change is observable.
3. A default the org may not use (R, its grant taken back) is no default: the create lands as in 1.
Every browser is deleted and both fields are put back as read (or unset), pass or fail.
"""
from __future__ import annotations

import os

import gutil as g
from checks_browsers import browsers_on
from core import Fail, Skip, check, request_pause

SETTLE_S = 45  # app_config refreshes every 20 s on every control-plane node
FIELD = "browserRegion"


def _admin(ctx):
    p = ctx.t.meta.get("admin_key_file")
    return open(os.path.expanduser(p)).read().strip() if p and os.path.exists(os.path.expanduser(p)) else None


def _outcome(c, b):
    """What a create answered, as compared: (status, code) for a refusal, (status, region) for a browser."""
    b = b if isinstance(b, dict) else {}
    return (c, b.get("region")) if c in (200, 201) and b.get("id") else (c, b.get("code"))


@check("browsers.region_default", "browsers", kind="correctness", cost="heavy", serial=True)
def region_default(ctx):
    """A create naming no region is routed by the org's browserRegion (a granted region with hosts is where it lands;
    one without answers as a create naming it); one the org may not use changes nothing; both fields put back."""
    admin = _admin(ctx)
    if not admin:
        raise Skip("needs the operator key (meta.admin_key_file): the setting is per org and unset by default")
    code, regions, _ = ctx.req("GET", "/v1/regions")
    listed = sorted(r.get("region") for r in regions if isinstance(r, dict) and r.get("region")) if code == 200 and isinstance(regions, list) else []
    if not listed:
        raise Fail(f"GET /v1/regions -> {code}: lists no region: {str(regions)[:200]}")
    code, me, _ = ctx.req("GET", "/v1/me")
    org = me.get("orgId") if code == 200 and isinstance(me, dict) else None
    if not org:
        raise Fail(f"GET /v1/me -> {code}: named no orgId")

    def patch(body):
        c, b, _ = ctx.req("PATCH", f"/internal/admin/org-overrides/{g.q(org)}", body, timeout=30, retry_503=False,
                          headers={"Authorization": f"Bearer {admin}"})
        if c != 200 or not isinstance(b, dict) or not b.get("ok"):
            raise Fail(f"PATCH /internal/admin/org-overrides/{org} {body} -> {c}: {str(b)[:200]}")
        return b

    def answer(body=None):
        ctx.reserve()
        c, b, _ = ctx.req("POST", "/v1/browsers", {"name": f"giga-region-{os.urandom(4).hex()}", **(body or {})},
                          timeout=240, retry_503=False)
        if c == 503 and isinstance(b, dict) and b.get("code") == "browser_template_unavailable":
            raise Skip("the browser template is still being built on this target")
        if isinstance(b, dict) and b.get("id"):
            made.append(b["id"])
        return c, b

    with browsers_on(ctx):
        made, old = [], None
        try:
            c, b = answer()
            if c not in (200, 201) or not isinstance(b, dict) or not b.get("id"):
                raise Fail(f"baseline browser create -> {c}: {str(b)[:200]}")
            baseline = b.get("region")
            # The org's grant as stored, read first so no step ever drops a region it has; and the configured regions.
            c, cfg, _ = ctx.req("GET", "/internal/admin/config.json", timeout=30, retry_503=False,
                                headers={"Authorization": f"Bearer {admin}"})
            rows = (cfg or {}).get("config") if isinstance(cfg, dict) else None
            if c != 200 or rows is None:
                raise Fail(f"GET /internal/admin/config.json -> {c}: {str(cfg)[:160]}")
            value = lambda key: next((r.get("value") for r in rows if isinstance(r, dict) and r.get("key") == key), None)
            ov, placement = value("limits.org_overrides"), value("placement.regions")
            configured = sorted(k for k in placement) if isinstance(placement, dict) and placement else listed
            stored = ((ov or {}).get(org) or {}).get("regions") if isinstance(ov, dict) else None
            granted = [r for r in (stored if isinstance(stored, list) else []) if isinstance(r, str)]
            # A listed region first (a landing to see), else one configured without hosts (a refusal to compare).
            other = next((r for r in listed if r != baseline), None) or next((r for r in configured if r != baseline), None)
            if not other:
                raise Skip(f"only one configured region ({baseline!r}): a default can only name the region a create with "
                           "no default lands in, so nothing it changes is observable here")
            hosted = other in listed
            without = [r for r in granted if r != other]
            old = patch({"set": {FIELD: other, "regions": without + [other]}}).get("old") or {}
            # 2. Granted and set: the create naming no region goes to `other`.
            request_pause(ctx, SETTLE_S)
            if hosted:
                c, b = answer()
                if c not in (200, 201) or (b or {}).get("region") != other:
                    raise Fail(f"browserRegion {other!r} (granted, listed): a create naming no region answered {c} "
                               f"region {(b or {}).get('region')!r}, not a landing in {other!r}: {str(b)[:160]}")
                ctx.metric("region_default_landed", other)
            else:
                named = _outcome(*answer({"region": other}))
                if named == (201, baseline) or named == (200, baseline):
                    raise Skip(f"a create naming {other!r} lands in {baseline!r} as one naming no region does: "
                               "nothing a default changes is observable here")
                c, b = answer()
                if _outcome(c, b) != named:
                    raise Fail(f"browserRegion {other!r} (granted, configured, no hosts): a create naming no region "
                               f"answered {_outcome(c, b)}, a create naming {other!r} {named}: the default was not "
                               f"applied: {str(b)[:160]}")
                ctx.metric("region_default_applied", f"{other} {named[0]} {named[1]}")
            # 3. Not granted: no default.
            patch({"set": {FIELD: other, "regions": without}})
            request_pause(ctx, SETTLE_S)
            c, b = answer()
            if c not in (200, 201) or (b or {}).get("region") != baseline:
                raise Fail(f"browserRegion {other!r}, which the org may not use: a create naming no region answered "
                           f"{c} region {(b or {}).get('region')!r}, not {baseline!r} as with no default: {str(b)[:160]}")
        finally:
            with ctx.cleanup_phase():
                for bid in made:
                    ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)
                for sid in list(ctx.sandboxes):
                    ctx.delete(sid)
                if old is not None:
                    old_default, old_regions = old.get(FIELD), old.get("regions")
                    patch({"set": {FIELD: old_default}} if isinstance(old_default, str) else {"unset": [FIELD]})
                    patch({"set": {"regions": old_regions}} if isinstance(old_regions, list) else {"unset": ["regions"]})
