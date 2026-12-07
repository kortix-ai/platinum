"""Regional routing in the SDKs, against a live API.

The SDKs send a create that names a region, and every later call about a sandbox
or browser there, to the API host that serves the region, instead of through the
default host, which forwards them. They learn that host from the API itself:
`api_url` on each GET /v1/regions row and on each sandbox row. This check holds the
API to that contract and drives the Python SDK through it with routing switched on
(the lane is not the hosted default URL, where it is on by itself):

  - every /v1/regions row names an http(s) origin in `api_url`;
  - a sandbox row's `api_url` is the one /v1/regions gives for its region;
  - the SDK creates in that region, runs a command through the handle, and reads
    and deletes the sandbox BY BARE ID from a client made for that one call, each
    request sent to the host /v1/regions named, each answered.

On a single-region deployment the host is the default one: the check then proves
the routing changes nothing there. On Prod it proves the us-east path.
"""
from __future__ import annotations

import os
import re
import sys

from core import Fail, check

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "packages", "sdk-py"))

_ORIGIN = re.compile(r"^https?://[^/?#]+$")


@check("sdk.regional_routing", "meta", cost="light")
def regional_routing(ctx):
    """Calls about a resource go to the host /v1/regions names for its region, and are served there."""
    import httpx
    from platinum import Platinum

    code, regions, _ = ctx.req("GET", "/v1/regions")
    if code != 200 or not isinstance(regions, list) or not regions:
        raise Fail(f"GET /v1/regions -> HTTP {code}: {str(regions)[:200]}")
    bad = [r for r in regions if not (isinstance(r, dict) and isinstance(r.get("api_url"), str) and _ORIGIN.match(r["api_url"]))]
    if bad:
        raise Fail(f"/v1/regions rows without an api_url origin: {str(bad[:3])[:300]}")
    hosts = {r["region"]: r["api_url"].rstrip("/") for r in regions}

    sent: list[tuple[str, str, str, int]] = []

    class Recording(httpx.HTTPTransport):
        def handle_request(self, request):
            response = super().handle_request(request)
            sent.append((request.method, f"{request.url.scheme}://{request.url.netloc.decode()}", request.url.path, response.status_code))
            return response

    def client():
        return Platinum(token=ctx.t.key, api_url=ctx.t.api, transport=Recording(), regional_routing=True)

    # The region a plain create lands in here, then a create that names it, through the SDK.
    probe, _ = ctx.create()
    code, row, _ = ctx.req("GET", f"/v1/sandboxes/{probe}")
    region = row.get("region") if isinstance(row, dict) else None
    if code != 200 or region not in hosts:
        raise Fail(f"sandbox {probe}: HTTP {code}, region {region!r} not among /v1/regions {sorted(hosts)}")
    if (row.get("api_url") or "").rstrip("/") != hosts[region]:
        raise Fail(f"sandbox {probe} in {region}: api_url {row.get('api_url')!r}, /v1/regions says {hosts[region]!r}")
    want = hosts[region]

    cpu, ram, disk = ctx.t.shape
    ctx.reserve()
    with client() as pt:
        sbx = pt.sandboxes.create(template=ctx.t.template, region=region, cpu=cpu, ram_mb=ram, disk_gb=disk,
                                  metadata={"giga_run": ctx.run_id}, wait_for_running=True, wait_timeout_ms=120_000)
    ctx.adopt(sbx.id)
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
