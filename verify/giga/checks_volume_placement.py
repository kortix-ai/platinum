"""Volumes follow placement (flags.volumes_follow_placement; apps/api/src/vol/defaultRegion.ts and
crossRegionProxy.ts volumeRegionRouter).

An org whose region-less sandboxes land in a region other than the one serving the default API host (an org whose
default template lives in us-east, through api.platinum.dev, eu-west) made its region-less volumes in the default
host's region, where its own sandboxes could not mount them: 404 volume_not_found (Prod 2026-12-13, the volumes
bench through api.platinum.dev scored 0). With the flag on for the org, a POST /v1/volumes that names no region is
made where those sandboxes land (the region of the org's default template), and every later call about the volume
by id that reaches a control plane which does not hold it is forwarded to the volume's region instead of answering
409 volume_in_other_region.

The check, on its own org, through the default API host only:
1. Two regions: GET /v1/regions names a region another API host serves. Else Skip: the lane and Dev are
   single-region, where every volume is made where the call lands.
2. The flag on for the org, read with the operator key (meta.admin_key_file) from the effective configuration:
   limits.org_overrides[org].volumesFollowPlacement (true/false wins), else flags.volumes_follow_placement. Without
   the key, or off: Skip (off by default: nothing to observe).
3. The region a region-less sandbox of the org lands in: its defaultTemplate's region (GET /v1/templates?name=), or,
   with no default template, the default host's own region.
4. POST /v1/volumes naming no region -> 201 in that region; a file written and read back by the volume's id; GET
   /v1/volumes/{id} -> 200 with the same id and region (never 409 volume_in_other_region); DELETE -> 204, then 404.
The volume is deleted in every case: through the default host, else at the API of the region that holds it.
"""
from __future__ import annotations

import os
import uuid

import gutil as g
from checks_deep_volumes import get, put
from core import Fail, Skip, check


def _admin(ctx):
    p = ctx.t.meta.get("admin_key_file")
    p = os.path.expanduser(p) if p else None
    if not p or not os.path.exists(p):
        return None
    with open(p) as f:
        return f.read().strip()


def _regions(ctx):
    """(the default host's own region, {region: api_url}) from GET /v1/regions; the serving control plane lists its own first."""
    code, rows, _ = ctx.req("GET", "/v1/regions")
    rows = [r for r in rows if isinstance(r, dict) and isinstance(r.get("region"), str)] if code == 200 and isinstance(rows, list) else []
    if not rows:
        raise Fail(f"GET /v1/regions -> {code}: lists no region: {str(rows)[:200]}")
    return rows[0]["region"], {r["region"]: (r.get("api_url") or "").rstrip("/") for r in rows}


def _follows(ctx, admin, org):
    """Is flags.volumes_follow_placement on for `org` (its own override wins), and its defaultTemplate, from the effective config."""
    code, cfg, _ = ctx.req("GET", "/internal/admin/config.json", timeout=30, retry_503=False,
                           headers={"Authorization": f"Bearer {admin}"})
    rows = (cfg or {}).get("config") if isinstance(cfg, dict) else None
    if code != 200 or not isinstance(rows, list):
        raise Fail(f"GET /internal/admin/config.json -> {code}: {str(cfg)[:160]}")
    value = {r.get("key"): r.get("value") for r in rows if isinstance(r, dict)}
    mine = ((value.get("limits.org_overrides") or {}).get(org) or {}) if isinstance(value.get("limits.org_overrides"), dict) else {}
    own = mine.get("volumesFollowPlacement")
    on = own if isinstance(own, bool) else value.get("flags.volumes_follow_placement") is True
    tpl = mine.get("defaultTemplate")
    return on, tpl if isinstance(tpl, str) and tpl else None


def _landing(ctx, home, regions, template):
    """Where a region-less sandbox of this org lands: its default template's region, else the default host's region."""
    if not template:
        return home
    code, b, _ = ctx.req("GET", f"/v1/templates?name={g.q(template)}")
    rows = b.get("templates") if isinstance(b, dict) else b
    rows = [r for r in rows if isinstance(r, dict) and r.get("name") == template] if isinstance(rows, list) else []
    region = next((r.get("region") for r in rows if isinstance(r.get("region"), str)), None)
    if code != 200 or region not in regions:
        raise Skip(f"the org's default template {template!r} names no listed region here (GET /v1/templates?name= -> {code}, "
                   f"region {region!r}): where its sandboxes land is not observable from the API")
    return region


@check("volume.placement.region_less_follows_sandboxes", "volume", kind="correctness", cost="heavy")
def region_less_follows_sandboxes(ctx):
    """With volumes following placement, a region-less volume is made where the org's region-less sandboxes land, and
    reading, writing and deleting it by id through the default API host works (forwarded to its region, never 409)."""
    home, regions = _regions(ctx)
    own = ctx.t.api.rstrip("/")
    if not any(url and url != own for url in regions.values()):
        raise Skip(f"single-region API ({sorted(regions)}, every api_url is {own}): a volume is made where the call lands, "
                   "and no call about it can reach a control plane that does not hold it")
    admin = _admin(ctx)
    if not admin:
        raise Skip("needs the operator key (meta.admin_key_file) to read whether flags.volumes_follow_placement is on for this org")
    code, me, _ = ctx.req("GET", "/v1/me")
    org = me.get("orgId") if code == 200 and isinstance(me, dict) else None
    if not org:
        raise Fail(f"GET /v1/me -> {code}: named no orgId")
    on, template = _follows(ctx, admin, org)
    if not on:
        raise Skip(f"flags.volumes_follow_placement is off for org {org} (default): region-less volumes stay on the serving region")
    expected = _landing(ctx, home, regions, template)

    name = f"giga-placement-{uuid.uuid4().hex[:8]}"
    vid, landed = None, None
    try:
        code, b, _ = ctx.req("POST", "/v1/volumes", {"name": name, "type": "block"}, timeout=120, retry_503=False)
        if code != 201 or not isinstance(b, dict) or not b.get("id"):
            raise Fail(f"POST /v1/volumes naming no region -> {code}: {str(b)[:200]}")
        vid, landed = b["id"], b.get("region")
        if b.get("region") != expected:
            raise Fail(f"a region-less volume landed in {b.get('region')!r}, not {expected!r} where the org's region-less "
                       f"sandboxes land (default template {template!r}, default host region {home!r})")
        ctx.metric("volume_placement_region", expected)
        data = os.urandom(4096)
        code, w, _ = put(ctx, vid, "/placement.bin", data)
        if code != 201 or not isinstance(w, dict) or not w.get("commit_id"):
            raise Fail(f"PUT /v1/volumes/{vid}/files/content through {own} -> {code}: {str(w)[:200]}")
        code, r, _ = get(ctx, vid, "/placement.bin")
        if code != 200 or r != data:
            raise Fail(f"GET /v1/volumes/{vid}/files/content through {own} -> {code}: "
                       f"{'the bytes written' if r == data else str(r)[:120]!r}")
        code, v, _ = ctx.req("GET", f"/v1/volumes/{vid}", retry_503=False)
        if code != 200 or not isinstance(v, dict) or v.get("id") != vid or v.get("region") != expected:
            raise Fail(f"GET /v1/volumes/{vid} through {own} -> {code}: {str(v)[:200]} "
                       f"(expected the volume, region {expected!r}, never 409 volume_in_other_region)")
        code, d, _ = ctx.req("DELETE", f"/v1/volumes/{vid}", timeout=60, retry_503=False)
        if code != 204:
            raise Fail(f"DELETE /v1/volumes/{vid} through {own} -> {code}: {str(d)[:200]}")
        deleted, vid = vid, None
        code, gone, _ = ctx.req("GET", f"/v1/volumes/{deleted}", retry_503=False)
        if code != 404:
            raise Fail(f"GET /v1/volumes/{deleted} after its delete -> {code}: {str(gone)[:160]}")
        ctx.note(f"region-less volume made in {expected} (default host {home}), read, written and deleted by id through {own}")
    finally:
        if vid:
            with ctx.cleanup_phase():
                code, _, _ = ctx.req("DELETE", f"/v1/volumes/{vid}?missing_ok=true", timeout=60)
                there = regions.get(landed)
                if code not in (204, 404) and there and there != own:
                    # The forward is what failed: delete the volume at the API of the region that holds it.
                    ctx.req("DELETE", f"/v1/volumes/{vid}?missing_ok=true", timeout=60, base_url=there,
                            headers={"Authorization": f"Bearer {ctx.t.key}"})
