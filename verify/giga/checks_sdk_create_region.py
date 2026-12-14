"""Where this caller's region-less creates land, as GET /v1/me says (apps/api/src/createRegion.ts).

The TypeScript SDK reads GET /v1/me once before its first create that names no region
(packages/sdk-ts/src/regional.ts CREATE REGION LOOKUP) and sends the whole first burst to the host of
`create_region` (sandboxes) or `browser_create_region` (browsers), naming it. So the field must name a region
the API serves, and a region-less create must land where it says.

sdk.create_region, raw HTTP (it runs wherever verify/giga does; the release gate stages verify/giga, not
packages/sdk-ts):
1. GET /v1/me with the target key, twice: create_region, when present, is the same both times and is one of
   the regions GET /v1/regions lists; browser_create_region, when present, is too. A single-region API with
   no region of its own may leave create_region out (nothing to steer to): it passes only when GET
   /v1/regions lists at most one region.
2. When the target's template is the default alias (pt-base: the same create as one naming no template):
   one create of it naming no region, sent to the default host as the SDK did before, lands in create_region.
"""
from __future__ import annotations

import time

from core import Fail, Skip, check

DEFAULT_ALIAS = "pt-base"


def _listed(ctx):
    code, regions, _ = ctx.req("GET", "/v1/regions")
    if code != 200 or not isinstance(regions, list):
        raise Fail(f"GET /v1/regions -> HTTP {code}: {str(regions)[:200]}")
    return sorted({r["region"] for r in regions if isinstance(r, dict) and isinstance(r.get("region"), str)})


def _me(ctx):
    code, me, _ = ctx.req("GET", "/v1/me")
    if code != 200 or not isinstance(me, dict) or not me.get("orgId"):
        raise Fail(f"GET /v1/me -> HTTP {code}: {str(me)[:200]}")
    return me


@check("sdk.create_region", "meta", kind="correctness", cost="light")
def create_region(ctx):
    """GET /v1/me's create_region (and browser_create_region) name a region GET /v1/regions lists, and a
    region-less create of the default template lands in create_region."""
    listed = _listed(ctx)
    if not listed:
        raise Skip("GET /v1/regions lists no region (no placeable host here): nothing to compare a region with")
    first, second = _me(ctx), _me(ctx)
    region = first.get("create_region")
    if region != second.get("create_region"):
        raise Fail(f"two reads of GET /v1/me disagree: create_region {region!r} then {second.get('create_region')!r}")
    if region is None:
        if len(listed) > 1:
            raise Fail(f"GET /v1/me names no create_region on an API that lists {listed}: the SDK cannot steer a first burst")
        ctx.note(f"single region ({listed}): GET /v1/me leaves create_region out, the SDK sends creates as before")
        return
    for field in ("create_region", "browser_create_region"):
        value = first.get(field)
        if value is None:
            continue
        if not isinstance(value, str) or value not in listed:
            # A region whose hosts are all busy this second drops out of the listing: read it once more.
            time.sleep(2)
            listed = _listed(ctx)
            if value not in listed:
                raise Fail(f"GET /v1/me {field} {value!r} is not a region GET /v1/regions lists ({listed})")
    ctx.metric("create_region", region)
    if ctx.t.template.strip().lower() != DEFAULT_ALIAS:
        ctx.note(f"create_region {region} is listed ({listed}); the target's template {ctx.t.template} is not the "
                 f"default alias, so no create compares it with a landing")
        return
    cpu, ram, disk = ctx.t.shape
    ctx.reserve()
    code, b, ms = ctx.req("POST", "/v1/sandboxes", {"template": ctx.t.template, "cpu": cpu, "ram_mb": ram, "disk_gb": disk,
                                                    "metadata": {"giga_run": ctx.run_id}}, timeout=180)
    if code not in (200, 201) or not isinstance(b, dict) or not b.get("id"):
        raise Fail(f"region-less create of {ctx.t.template} -> HTTP {code}: {str(b)[:200]}")
    ctx.adopt(b["id"])
    ctx.time("create_region_create_api", ms)
    if b.get("region") != region:
        raise Fail(f"GET /v1/me said region-less creates land in {region!r}; one landed in {b.get('region')!r}: "
                   f"the SDK would send them to the wrong region")
    ctx.note(f"create_region {region} (listed {listed}); a region-less create of {ctx.t.template} landed there")
