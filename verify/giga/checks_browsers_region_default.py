"""An org's default browser region (config.ts browserRegionFor; limits.org_overrides[org].browserRegion; unset by
default), api/browsers.ts POST /v1/browsers.

A browser create that names no region lands in the org's browserRegion, as if it had named it: a region this
control plane serves is made here, any other is forwarded whole to the region's API. A region the create names
wins, and a default the org may not use is no default. Before it, a create naming no region always landed in the
browser template's region, so a client that never sends one (a published SDK adapter) got the home region
whatever its org was set up for.

The check sets browserRegion for its own org with the operator key (meta.admin_key_file) to a region GET
/v1/regions lists (the lane: its one region), waits for every control-plane node's config refresh, creates a
browser naming no region and reads the region it answers with. It then sets a region name no deployment has
(the org may not use it) and creates again: that create must land as it would with no default. Both browsers are
deleted and the org's old value is put back (or unset), pass or fail.
"""
from __future__ import annotations

import os

import gutil as g
from checks_browsers import browsers_on
from core import Fail, Skip, check, request_pause

SETTLE_S = 45  # app_config refreshes every 20 s on every control-plane node
FIELD = "browserRegion"
NOWHERE = "zz-nowhere"  # a region name no deployment lists, so no org may use it


def _admin(ctx):
    p = ctx.t.meta.get("admin_key_file")
    return open(os.path.expanduser(p)).read().strip() if p and os.path.exists(os.path.expanduser(p)) else None


def _create(ctx, made):
    """A browser naming no region: the region it answers with. Its id is kept for the cleanup."""
    ctx.reserve()
    code, b, _ = ctx.req("POST", "/v1/browsers", {"name": f"giga-region-{os.urandom(4).hex()}"}, timeout=240, retry_503=False)
    if code == 503 and isinstance(b, dict) and b.get("code") == "browser_template_unavailable":
        raise Skip("the browser template is still being built on this target")
    if isinstance(b, dict) and b.get("id"):
        made.append(b["id"])
    if code not in (200, 201) or not isinstance(b, dict) or not b.get("id"):
        raise Fail(f"browser create -> {code}: {str(b)[:200]}")
    return b.get("region")


@check("browsers.region_default", "browsers", kind="correctness", cost="heavy", serial=True)
def region_default(ctx):
    """With the org's browserRegion set to a listed region, a create naming no region answers with that region;
    with one the org may not use, the create lands as it does with no default; the org's old value is put back."""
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

    with browsers_on(ctx):
        made = []
        # Without a default first: where a create naming no region lands on this target.
        baseline = _create(ctx, made)
        want = next((r for r in listed if r != baseline), listed[0])
        old = (patch({"set": {FIELD: want}}).get("old") or {}).get(FIELD)
        ctx.metric("region_default_old", old if isinstance(old, str) else "unset")
        try:
            request_pause(ctx, SETTLE_S)
            got = _create(ctx, made)
            ctx.metric("region_default_landed", got)
            if got != want:
                raise Fail(f"browserRegion {want!r}: a create naming no region answered region {got!r} (no default: {baseline!r})")
            patch({"set": {FIELD: NOWHERE}})
            request_pause(ctx, SETTLE_S)
            got = _create(ctx, made)
            if got != baseline:
                raise Fail(f"browserRegion {NOWHERE!r}, which the org may not use: a create naming no region answered "
                           f"{got!r}, not {baseline!r} as with no default")
        finally:
            with ctx.cleanup_phase():
                for bid in made:
                    ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)
                for sid in list(ctx.sandboxes):
                    ctx.delete(sid)
                patch({"set": {FIELD: old}} if isinstance(old, str) else {"unset": [FIELD]})
