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

sdk.create_region_every_host, raw HTTP: the SDK asks GET /v1/me of every host of its region map at once (the
default host, the hosted API's seed hosts, and each GET /v1/regions api_url regionalHost() accepts) and the first
answer naming a create region releases the creates, so every one of those hosts must answer the same create_region
and browser_create_region for the same key. On a single-region API the map is the default host alone: one read, the
same as before. A field one host leaves out (its template read took over 500 ms) is filled from another host's
answer in the SDK, never contradicted, so only two values that differ fail; they are read again after a config
refresh first (each control plane reloads settings every 20 s). A regional host that cannot be reached is noted, not
failed: the SDK marks it down and skips it.
"""
from __future__ import annotations

import re
import time
from urllib.parse import urlsplit

from core import Fail, Skip, check, request_pause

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


# The shape of a region name the SDK accepts from GET /v1/me (packages/sdk-ts/src/regional.ts REGION_NAME).
_REGION_NAME = re.compile(r"^[a-z][a-z0-9-]{1,31}$")
_FIELDS = ("create_region", "browser_create_region", "image_create_region")
# The hosted API's seed (packages/sdk-ts/src/regional.ts KNOWN_REGIONAL_HOSTS): in the SDK's map whether or not
# GET /v1/regions lists the region (it leaves out a region without a placeable host that second).
_SEED = {"https://api.platinum.dev": ("https://us-east.api.platinum.dev",)}
# app_config reloads every 20 s on each control-plane node (apps/api/src/config.ts REFRESH_MS).
_SETTLE_S = 25


def _loopback(host):
    return host == "localhost" or host.endswith(".localhost") or host == "::1" or bool(re.match(r"^127(\.\d{1,3}){3}$", host))


def _sdk_host(home, origin):
    """The origin when the TypeScript SDK puts it in a client's region map (regional.ts regionalHost(), which
    starts from origin.ts pinnableOrigin()), else None: https, or http only for a loopback host or an http
    default host; no userinfo; the default host itself or a name under it on the scheme's own port, or any
    loopback origin for a loopback default host."""
    o = (origin or "").strip().rstrip("/")
    try:
        h, t = urlsplit(home), urlsplit(o)
        port = t.port
    except ValueError:
        return None
    hh, th = (h.hostname or "").lower(), (t.hostname or "").lower()
    if not th or t.username or t.password or t.path or t.query:
        return None
    if t.scheme == "http":
        if not _loopback(th) and h.scheme != "http":
            return None
    elif t.scheme != "https":
        return None
    if _loopback(th) and _loopback(hh):
        return o
    if port is not None and port != {"https": 443, "http": 80}[t.scheme]:
        return None
    return o if th == hh or th.endswith("." + hh) else None


def _create_regions(ctx, origin):
    """GET /v1/me on one host with the target's key: (its organization, its answer's create regions, ms), or None
    when a regional host could not be reached twice (the SDK marks such a host down and skips it)."""
    home = ctx.t.api.rstrip("/")
    for attempt in range(2):
        if origin == home:
            code, me, ms = ctx.req("GET", "/v1/me")
        else:
            # The bearer goes to this host on purpose (Ctx.req's base_url rule is for foreign endpoints): it is a host
            # of the SDK's own region map, which sends the same credential there.
            code, me, ms = ctx.req("GET", "/v1/me", base_url=origin, headers={"Authorization": f"Bearer {ctx.t.key}"})
        if code != 0 or origin == home:
            break
        if attempt == 0:
            request_pause(ctx, 2)
    else:
        return None
    if code != 200 or not isinstance(me, dict) or not me.get("orgId"):
        raise Fail(f"GET {origin}/v1/me -> HTTP {code}: {str(me)[:200]}")
    for f in _FIELDS:
        v = me.get(f)
        if v is not None and not (isinstance(v, str) and _REGION_NAME.match(v)):
            raise Fail(f"GET {origin}/v1/me names {f} {v!r}, which is not a region name: the SDK ignores it")
    return me["orgId"], {f: me.get(f) for f in _FIELDS}, ms


def _disagree(answers):
    """{field: {origin: value}} for each field two hosts name differently."""
    out = {}
    for f in _FIELDS:
        named = {o: a[f] for o, a in answers.items() if a[f] is not None}
        if len(set(named.values())) > 1:
            out[f] = named
    return out


@check("sdk.create_region_every_host", "meta", kind="correctness", cost="light")
def create_region_every_host(ctx):
    """Every host the TypeScript SDK asks GET /v1/me of before a region-less create (the default host and each
    GET /v1/regions api_url it accepts) answers the same create_region and browser_create_region for one key."""
    home = ctx.t.api.rstrip("/")
    code, regions, _ = ctx.req("GET", "/v1/regions")
    if code != 200 or not isinstance(regions, list):
        raise Fail(f"GET /v1/regions -> HTTP {code}: {str(regions)[:200]}")
    hosts, refused, unreached = [home], [], []
    for o in _SEED.get(home, ()):
        hosts.append(o)
    for r in regions:
        url = r.get("api_url") if isinstance(r, dict) else None
        if not isinstance(url, str) or url.strip().rstrip("/") == home:
            continue
        o = _sdk_host(home, url)
        if o is None:
            refused.append(url)
        elif o not in hosts:
            hosts.append(o)
    answers, org = {}, None
    for attempt in range(3):
        for o in list(hosts):
            got = _create_regions(ctx, o)
            if got is None:
                hosts.remove(o)
                unreached.append(o)
                continue
            got_org, answers[o], ms = got
            if org is not None and got_org != org:
                raise Fail(f"{o} answered GET /v1/me for org {got_org}, {hosts[0]} for {org}: not the same caller")
            org = got_org
            ctx.time("create_region_read_" + (urlsplit(o).hostname or o).split(".")[0], ms)
        if not _disagree(answers):
            break
        if attempt < 2:
            request_pause(ctx, _SETTLE_S)   # a setting changed between two reads: read every host again
    bad = _disagree(answers)
    if bad:
        raise Fail(f"hosts of the region map answer GET /v1/me differently: {bad}; the SDK takes the first answer, "
                   f"so a region-less create would go wherever the fastest host says")
    ctx.metric("create_region_hosts", len(hosts))
    for f in _FIELDS:
        named = {a[f] for a in answers.values()} - {None}
        if named:
            ctx.metric(f, named.pop())
    if refused:
        ctx.note(f"GET /v1/regions names {refused}, which the SDK never sends a credential to (not under {home})")
    if unreached:
        ctx.note(f"{unreached} could not be reached twice: the SDK marks such a host down and asks the others")
    if len(hosts) == 1:
        ctx.note(f"one host in the SDK's region map ({home}): the lookup reads GET /v1/me there alone, as before; "
                 f"it answered {answers[home]}")
    else:
        ctx.note(f"{len(hosts)} hosts answered the same create regions: {answers}")
