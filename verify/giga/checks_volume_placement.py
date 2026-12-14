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
1. Two regions: GET /v1/regions names a region another API host serves. Single-region (the lane, Dev), where the
   release gate runs it: off production, with the operator key, the check turns volumesFollowPlacement on for its own
   org (put back after: the undo is made before the PATCH and retried), and the region-less volume must be made in the
   only region and be written, read and deleted by id through the API host, as step 4. That proves the setting is
   accepted and read back and that local volume use is unchanged with it on; the cross-region create and the by-id
   forward need two regions (evidence/4527 not_measured). Without the key, or on production: Skip.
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
import time
import uuid

import gutil as g
from checks_deep_volumes import get, put
from core import Fail, Skip, check, request_pause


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


SETTLE_S = 45  # app_config refreshes every 20 s on every control-plane node


def _is_prod(ctx):
    host = str(ctx.t.api).split("://")[-1].split("/")[0]
    return ctx.t.name.startswith("prod") or host == "api.platinum.dev" or host.endswith(".api.platinum.dev")


def _org(ctx):
    code, me, _ = ctx.req("GET", "/v1/me")
    org = me.get("orgId") if code == 200 and isinstance(me, dict) else None
    if not org:
        raise Fail(f"GET /v1/me -> {code}: named no orgId")
    return org


def _patch_org(ctx, admin, org, body):
    c, b, _ = ctx.req("PATCH", f"/internal/admin/org-overrides/{g.q(org)}", body, timeout=30, retry_503=False,
                      headers={"Authorization": f"Bearer {admin}"})
    if c != 200 or not isinstance(b, dict) or not b.get("ok"):
        raise Fail(f"PATCH /internal/admin/org-overrides/{org} {body} -> {c}: {str(b)[:200]}")


def _own_setting(ctx, admin, org):
    """This org's own volumesFollowPlacement as stored (True/False), or None when unset."""
    code, cfg, _ = ctx.req("GET", "/internal/admin/config.json", timeout=30, retry_503=False,
                           headers={"Authorization": f"Bearer {admin}"})
    rows = (cfg or {}).get("config") if isinstance(cfg, dict) else None
    if code != 200 or not isinstance(rows, list):
        raise Fail(f"GET /internal/admin/config.json -> {code}: {str(cfg)[:160]}")
    value = {r.get("key"): r.get("value") for r in rows if isinstance(r, dict)}
    over = value.get("limits.org_overrides")
    own = ((over or {}).get(org) or {}).get("volumesFollowPlacement") if isinstance(over, dict) else None
    return own if isinstance(own, bool) else None


def _roundtrip(ctx, own, regions, expected, template, home):
    """A region-less volume made in `expected`, a file written and read back by its id, GET by id in `expected`
    (never 409 volume_in_other_region), DELETE 204 then 404, all through `own`."""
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


def _undo_with_retry(ctx, undo, tries=3):
    """Run `undo` up to `tries` times (a lost answer or a 503 must not leave the org's setting on)."""
    last = None
    for i in range(tries):
        try:
            undo()
            return None
        except Exception as e:  # noqa: BLE001 - every failure of the undo is retried
            last = e
            time.sleep(2 * (i + 1))
    return last


def _single_region(ctx, own, regions, home):
    """Single-region API: off production, with the operator key, turn volumesFollowPlacement on for this run's org and
    prove a region-less volume is still made in the only region and used by id here with it on. The cross-region
    create and by-id forward cannot be observed with one region."""
    if _is_prod(ctx):
        raise Skip(f"single-region production API ({sorted(regions)}): the check never changes an org's setting there")
    admin = _admin(ctx)
    if not admin:
        raise Skip(f"single-region API ({sorted(regions)}) and no operator key (meta.admin_key_file) to turn "
                   "volumesFollowPlacement on for this org: nothing to observe")
    org = _org(ctx)
    old = _own_setting(ctx, admin, org)
    ctx.metric("org_volumes_follow_placement_old", old if isinstance(old, bool) else "unset")
    # The undo exists before the PATCH: a PATCH that commits but whose answer is lost is still put back.
    undo = (lambda: _patch_org(ctx, admin, org, {"set": {"volumesFollowPlacement": old}})) if isinstance(old, bool) \
        else (lambda: _patch_org(ctx, admin, org, {"unset": ["volumesFollowPlacement"]}))
    failed = None
    try:
        _patch_org(ctx, admin, org, {"set": {"volumesFollowPlacement": True}})
        request_pause(ctx, SETTLE_S)
        on, template = _follows(ctx, admin, org)
        if not on:
            raise Fail(f"volumesFollowPlacement=true was set for org {org}, and the effective configuration reads it off")
        ctx.metric("volumes_follow_placement", "on (single-region: local use only)")
        # One region: wherever the org's template is, a region-less volume can only be made here.
        _roundtrip(ctx, own, regions, home, template, home)
    except BaseException as e:
        failed = e
        raise
    finally:
        err = _undo_with_retry(ctx, undo)
        if err is not None:
            if failed is None:
                raise Fail(f"could not put back volumesFollowPlacement={old!r} for org {org}: {err}")
            ctx.note(f"also could not put back volumesFollowPlacement={old!r} for org {org}: {err}")


@check("volume.placement.region_less_follows_sandboxes", "volume", kind="correctness", cost="heavy")
def region_less_follows_sandboxes(ctx):
    """With volumes following placement, a region-less volume is made where the org's region-less sandboxes land, and
    reading, writing and deleting it by id through the default API host works (forwarded to its region, never 409)."""
    home, regions = _regions(ctx)
    own = ctx.t.api.rstrip("/")
    if not any(url and url != own for url in regions.values()):
        return _single_region(ctx, own, regions, home)
    admin = _admin(ctx)
    if not admin:
        raise Skip("needs the operator key (meta.admin_key_file) to read whether flags.volumes_follow_placement is on for this org")
    on, template = _follows(ctx, admin, _org(ctx))
    if not on:
        raise Skip("flags.volumes_follow_placement is off for this org (default): region-less volumes stay on the serving region")
    _roundtrip(ctx, own, regions, _landing(ctx, home, regions, template), template, home)
