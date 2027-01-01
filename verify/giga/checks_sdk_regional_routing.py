"""Regional routing in the SDKs, against a live API.

The SDKs send a create that names a region, and every later call about a sandbox
or browser there, to the API host that serves the region, instead of through the
default host, which forwards them. They learn that host from the API itself:
`api_url` on each GET /v1/regions row and on each sandbox row.

sdk.regions_api_url holds the region map, with no sandbox: every row names an
origin the SDKs accept, and every origin named answers GET /v1/regions with the
same credential and the same regions, so an SDK is never sent to a host that is
down or is not this API.

sdk.regional_routing drives the Python SDK with routing switched on (the lane is
not the hosted default URL, where it is on by itself): it creates naming a region
another host serves when there is one (Prod: us-east), runs a command through the
handle, reads and deletes the sandbox BY BARE ID from a client made for that one
call, and holds every request to the host the sandbox row names (its api_url, which
/v1/regions must agree with where it names one), each answered. On a single-region
deployment that host is the default one: the check then proves routing changes
nothing there.
"""
from __future__ import annotations

import os
import re
import sys

from core import Fail, check

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "packages", "sdk-py"))

_ORIGIN = re.compile(r"^https?://[^/?#]+$")


def _region_hosts(ctx):
    """GET /v1/regions as {region: api_url}; Fail unless every row names an http(s) origin."""
    code, regions, _ = ctx.req("GET", "/v1/regions")
    if code != 200 or not isinstance(regions, list) or not regions:
        raise Fail(f"GET /v1/regions -> HTTP {code}: {str(regions)[:200]}")
    bad = [r for r in regions if not (isinstance(r, dict) and isinstance(r.get("api_url"), str) and _ORIGIN.match(r["api_url"]))]
    if bad:
        raise Fail(f"/v1/regions rows without an api_url origin: {str(bad[:3])[:300]}")
    return {r["region"]: r["api_url"].rstrip("/") for r in regions}


@check("sdk.regions_api_url", "meta", cost="light")
def regions_api_url(ctx):
    """Every region names its API host, and every host named is this API: same key, same regions."""
    from platinum import _pinnable_origin

    hosts = _region_hosts(ctx)
    for region, origin in sorted(hosts.items()):
        # The SDKs hand their bearer only to an origin this rule accepts; so does this check.
        if _pinnable_origin(ctx.t.api, origin) is None:
            raise Fail(f"{region}'s api_url {origin} is one the SDKs refuse to send a credential to (from {ctx.t.api})")
        code, theirs, _ = ctx.req("GET", "/v1/regions", base_url=origin, headers={"Authorization": f"Bearer {ctx.t.key}"})
        if code != 200 or not isinstance(theirs, list):
            raise Fail(f"{region}'s api_url {origin} answered GET /v1/regions with HTTP {code}: {str(theirs)[:200]}")
        if sorted(r.get("region") for r in theirs if isinstance(r, dict)) != sorted(hosts):
            raise Fail(f"{origin} lists regions {sorted(r.get('region') for r in theirs if isinstance(r, dict))}, the API {sorted(hosts)}")
    ctx.note(f"api_url per region: {hosts}")


@check("sdk.regional_routing", "meta", cost="light")
def regional_routing(ctx):
    """Calls about a sandbox go to the host the API names for it (its api_url), and are served there."""
    import httpx
    from platinum import Platinum

    code, regions, _ = ctx.req("GET", "/v1/regions")
    if code != 200 or not isinstance(regions, list) or not regions:
        raise Fail(f"GET /v1/regions -> HTTP {code}: {str(regions)[:200]}")
    rows = [r for r in regions if isinstance(r, dict) and isinstance(r.get("region"), str)]
    # The routed path, where there is one: a region another host serves (api_url), else a
    # sibling region (the serving control plane lists its own region first), else the only one.
    own = ctx.t.api.rstrip("/")
    other = [r for r in rows if isinstance(r.get("api_url"), str) and r["api_url"].rstrip("/") != own]
    region = (other or rows[1:] or rows)[0]["region"]

    sent: list[tuple[str, str, str, int]] = []

    class Recording(httpx.HTTPTransport):
        def handle_request(self, request):
            response = super().handle_request(request)
            sent.append((request.method, f"{request.url.scheme}://{request.url.netloc.decode()}", request.url.path, response.status_code))
            return response

    def client():
        return Platinum(token=ctx.t.key, api_url=ctx.t.api, transport=Recording(), regional_routing=True)

    cpu, ram, disk = ctx.t.shape
    ctx.reserve()
    pt = client()   # the handle shares its HTTP session: open until the end
    try:
        sbx = pt.sandboxes.create(template=ctx.t.template, region=region, cpu=cpu, ram_mb=ram, disk_gb=disk,
                                  metadata={"giga_run": ctx.run_id}, wait_for_running=True, wait_timeout_ms=120_000)
        ctx.adopt(sbx.id)
        _drive(ctx, sbx, client, rows, region, own, sent)
    finally:
        pt.close()


def _drive(ctx, sbx, client, rows, region, own, sent):
    """The calls a caller makes about the sandbox, then where each one went."""
    from platinum import _pinnable_origin

    code, row, _ = ctx.req("GET", f"/v1/sandboxes/{sbx.id}")
    if code != 200 or not isinstance(row, dict) or row.get("region") != region:
        raise Fail(f"sandbox {sbx.id} created naming {region}: HTTP {code}, region {(row or {}).get('region')!r}")
    want = _pinnable_origin(ctx.t.api, row.get("api_url") or "") or own
    named = {r["region"]: r["api_url"].rstrip("/") for r in rows if isinstance(r.get("api_url"), str)}
    if region in named and named[region] != want:
        raise Fail(f"{region}: /v1/regions names {named[region]}, the sandbox row {row.get('api_url')!r}")

    out = sbx.exec(["echo", "routed"])
    if "routed" not in (getattr(out, "stdout", None) or str(out)):
        raise Fail(f"exec through the handle answered {str(out)[:200]}")
    with client() as fresh:
        got = fresh.sandboxes.get(sbx.id)
    if got.get("id") != sbx.id:
        raise Fail(f"get by id from a fresh client answered {str(got)[:200]}")
    with client() as fresh:
        fresh.sandboxes.delete(sbx.id)

    calls = [(m, o, p, s) for (m, o, p, s) in sent if p != "/v1/regions"]
    wrong = [c for c in calls if c[1] != want]
    if wrong:
        raise Fail(f"{len(wrong)} of {len(calls)} SDK calls about a {region} sandbox went elsewhere than {want}: {wrong[:4]}")
    failed = [c for c in calls if c[3] >= 400]
    if failed:
        raise Fail(f"SDK calls refused on {want}: {failed[:4]}")
    for m, p in (("POST", "/v1/sandboxes"), ("GET", f"/v1/sandboxes/{sbx.id}"), ("DELETE", f"/v1/sandboxes/{sbx.id}")):
        if not any(c[0] == m and c[2] == p for c in calls):
            raise Fail(f"the SDK never sent {m} {p}: {calls[:8]}")
    ctx.note(f"{len(calls)} SDK calls about a {region} sandbox, all on {want}")
