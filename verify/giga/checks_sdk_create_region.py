"""Where this caller's region-less creates land, as GET /v1/me says (apps/api/src/createRegion.ts).

The TypeScript SDK reads GET /v1/me once before its first create that names no region
(packages/sdk-ts/src/regional.ts CREATE REGION LOOKUP) and sends the whole first burst to the host of
`create_region` (sandboxes) or `browser_create_region` (browsers), naming it. So the field must name a region
the API serves, and a region-less create must land where it says.

sdk.create_region, raw HTTP (it runs wherever verify/giga does; the release gate stages verify/giga, not
packages/sdk-ts):
1. GET /v1/me with the target key, up to READS times while create_region is missing: every read that names
   one names the same region. The API leaves the field out when its template read takes over 500 ms, so one
   missing answer is not a failure. Missing in every read: on an API that lists at most one region (nothing
   to steer to) the check passes; on one that lists more it skips (an API before the field).
2. create_region and browser_create_region are regions GET /v1/regions lists, read again once after a pause
   (a region whose hosts are all busy that second drops out of the listing).
3. When the target's template is the default alias (pt-base: the same create as one naming no template):
   one create of it naming no region, sent to the default host as the SDK did before, lands in create_region.
   This is the assertion the SDK's routing rests on. Without it (another template), a create_region GET
   /v1/regions does not list skips instead of failing: capacity, not the feature, can hide a region.
"""
from __future__ import annotations

import time

from core import Fail, Skip, check

DEFAULT_ALIAS = "pt-base"
READS = 3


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
    answers = []
    for i in range(READS):
        answers.append(_me(ctx))
        if answers[-1].get("create_region") is not None and len(answers) >= 2:
            break
        if i < READS - 1:
            time.sleep(1)
    named = {a.get("create_region") for a in answers} - {None}
    if len(named) > 1:
        raise Fail(f"reads of GET /v1/me disagree: create_region {sorted(named)}")
    if not named:
        if len(listed) > 1:
            raise Skip(f"GET /v1/me named no create_region in {READS} reads on an API that lists {listed}: "
                       "an API before the field")
        ctx.note(f"single region ({listed}): GET /v1/me leaves create_region out, the SDK sends creates as before")
        return
    region = named.pop()
    browser = next((a.get("browser_create_region") for a in answers if a.get("browser_create_region") is not None), None)
    for value in (region, browser):
        if value is not None and not isinstance(value, str):
            raise Fail(f"GET /v1/me named a region that is not a string: {value!r}")
    unlisted = [v for v in (region, browser) if v is not None and v not in listed]
    if unlisted:
        time.sleep(2)
        listed = _listed(ctx)
        unlisted = [v for v in unlisted if v not in listed]
    ctx.metric("create_region", region)
    if ctx.t.template.strip().lower() != DEFAULT_ALIAS:
        if unlisted:
            raise Skip(f"GET /v1/me names {unlisted}, which GET /v1/regions does not list now ({listed}), and the "
                       f"target's template {ctx.t.template} is not the default alias: no create can settle it here")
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
    if browser is not None and browser in unlisted:
        ctx.note(f"browser_create_region {browser} is not listed by GET /v1/regions now ({listed})")
    ctx.note(f"create_region {region} (listed {listed}); a region-less create of {ctx.t.template} landed there")
