"""Learned creates in the TypeScript SDK, against a live API.

A create that names no region goes to the default host until one such create
has shown where creates of its shape land (the answer's `region`); later ones go
to that region's API host (its api_url on GET /v1/regions) with the region named,
which is where the default host would have sent them (packages/sdk-ts/src/regional.ts,
LEARNED CREATES).

sdk.learned_create_region runs the repo's own SDK source under bun, with routing
on (the lane is not the hosted default URL, where it is on by itself), and a fetch
that records every request: two sandbox creates from the target template, naming
no region, then a delete of each by bare id. The first create must go to the
default host as the caller wrote it (or, for a default-template create the SDK
steered by GET /v1/me's create_region, to the host of the region it landed in,
naming it: checks_sdk_create_region.py); the second to the host GET /v1/regions names
for the first one's region, naming that region only when that host is not the
default one; both must land in the same region. On a single-region deployment
both stay on the default host, region-less: the check then proves the change
moves nothing there. Needs bun and packages/sdk-ts next to verify/ (Skip without).
"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import tempfile

from core import Fail, Skip, check

HERE = os.path.dirname(os.path.abspath(__file__))
SDK_SRC = os.path.normpath(os.path.join(HERE, "..", "..", "packages", "sdk-ts", "src", "index.ts"))

# The flow, run by bun. The key arrives in the environment, never in argv or output.
FLOW = r"""
import { Platinum } from %(sdk)s;
const env = process.env;
const sent = [];
const recording = async (url, init) => {
  const u = new URL(String(url));
  const method = init?.method ?? 'GET';
  let region = null;
  if (method === 'POST' && typeof init?.body === 'string') { try { region = JSON.parse(init.body).region ?? null; } catch {} }
  const res = await fetch(url, init);
  sent.push({ method, origin: u.origin, path: u.pathname, region, status: res.status });
  return res;
};
const client = () => new Platinum({ token: env.GIGA_KEY, apiUrl: env.GIGA_API, regionalRouting: true, retries: 0, fetch: recording });
const spec = JSON.parse(env.GIGA_SPEC);
const ids = [];
const out = { creates: [] };
try {
  for (let i = 0; i < 2; i++) {
    const sbx = await client().sandboxes.create({ ...spec, name: `giga-learned-create-${i}` });
    ids.push(sbx.id);
    console.log('SANDBOX ' + sbx.id);
    const row = await client().sandboxes.get(sbx.id);
    out.creates.push({ id: sbx.id, region: row.region ?? null, api_url: row.api_url ?? null });
  }
} catch (e) {
  out.error = String(e?.message ?? e).slice(0, 400);
} finally {
  for (const id of ids) { try { await client().sandboxes.delete(id); } catch (e) { out.cleanup = String(e?.message ?? e).slice(0, 200); } }
}
out.sent = sent;
console.log('RESULT ' + JSON.stringify(out));
"""


@check("sdk.learned_create_region", "meta", cost="light")
def learned_create_region(ctx):
    """A second region-less create goes to the host of the region the first landed in, naming it; the same region either way."""
    if not shutil.which("bun"):
        raise Skip("needs bun")
    if not os.path.exists(SDK_SRC):
        raise Skip(f"no TypeScript SDK source at {SDK_SRC}")
    code, regions, _ = ctx.req("GET", "/v1/regions")
    if code != 200 or not isinstance(regions, list) or not regions:
        raise Fail(f"GET /v1/regions -> HTTP {code}: {str(regions)[:200]}")
    home = ctx.t.api.rstrip("/")
    hosts = {r["region"]: r["api_url"].rstrip("/") for r in regions
             if isinstance(r, dict) and isinstance(r.get("region"), str) and isinstance(r.get("api_url"), str)}

    cpu, ram, disk = ctx.t.shape
    spec = {"template": ctx.t.template, "cpu": cpu, "ram_mb": ram, "disk_gb": disk, "metadata": {"giga_run": ctx.run_id}}
    ctx.reserve(2)
    with tempfile.TemporaryDirectory(prefix="giga-learned-") as d:
        flow = os.path.join(d, "flow.mjs")
        with open(flow, "w") as f:
            f.write(FLOW % {"sdk": json.dumps(SDK_SRC)})
        env = {k: v for k, v in os.environ.items() if not k.startswith(("PLATINUM_", "PT_"))}
        env.update(GIGA_KEY=ctx.t.key, GIGA_API=home, GIGA_SPEC=json.dumps(spec))
        p = subprocess.run(["bun", flow], capture_output=True, text=True, timeout=600, cwd=d, env=env)
    result = None
    for line in p.stdout.splitlines():
        if line.startswith("SANDBOX "):
            ctx.adopt(line.split()[1])
        elif line.startswith("RESULT "):
            result = json.loads(line[len("RESULT "):])
    if result is None:
        raise Fail(f"the flow printed no result (exit {p.returncode}): {(p.stderr or p.stdout)[-400:]}")
    if result.get("error"):
        raise Fail(f"the flow failed: {result['error']}")
    creates = result.get("creates") or []
    posts = [s for s in result.get("sent", []) if s["method"] == "POST" and s["path"] == "/v1/sandboxes"]
    if len(creates) != 2 or len(posts) != 2:
        raise Fail(f"expected 2 creates and 2 POST /v1/sandboxes, got {len(creates)} and {posts}")
    first, second = posts
    landed = creates[0]["region"]
    if not landed:
        raise Fail(f"the first create's sandbox has no region: {creates[0]}")
    if first["origin"] != home:
        # Steered by GET /v1/me's create_region (CREATE REGION LOOKUP, a default-template create): to the host
        # GET /v1/regions names for the region it landed in, naming it, after that read.
        if first["origin"] != hosts.get(landed) or first["region"] != landed:
            raise Fail(f"the first region-less create went to {first['origin']} naming {first['region']!r}, "
                       f"neither {home} as written nor {hosts.get(landed)} naming {landed}")
        if not any(s["path"] == "/v1/me" for s in result.get("sent", [])):
            raise Fail(f"the first create went to {first['origin']} without a GET /v1/me read to steer it")
    elif first["region"] is not None:
        raise Fail(f"the first region-less create went to {home} naming {first['region']!r}: it must go as written")
    if creates[1]["region"] != landed:
        raise Fail(f"the two creates landed in {landed} and {creates[1]['region']}: a learned create must land where the default host would put it")
    want = hosts.get(landed, home)
    if second["origin"] != want:
        raise Fail(f"the second create went to {second['origin']}, not {want} ({landed}'s api_url)")
    if want != home and second["region"] != landed:
        raise Fail(f"the second create went to {want} naming {second['region']!r}, not {landed}")
    if want == home and second["region"] is not None:
        raise Fail(f"the second create stayed on the default host but named {second['region']!r}: it must go as written")
    refused = [s for s in result.get("sent", []) if s["status"] >= 400]
    if refused:
        raise Fail(f"SDK calls refused: {refused[:4]}")
    if result.get("cleanup"):
        raise Fail(f"delete failed: {result['cleanup']}")
    ctx.note(f"region-less creates of {ctx.t.template} land in {landed}: first on {home}, second on {want}"
             + (f" naming {landed}" if want != home else " as written"))


@check("sdk.learned_create_contract", "meta", cost="light")
def learned_create_contract(ctx):
    """What a learned create relies on, at the API: a create that names the region a region-less one landed
    in, sent to that region's host, lands there too with the same api_url. Raw HTTP, no SDK: it runs
    wherever verify/giga does (the release gate stages verify/giga and packages/sdk-py, not packages/sdk-ts,
    so sdk.learned_create_region, which drives the TypeScript SDK, skips on the lane)."""
    code, regions, _ = ctx.req("GET", "/v1/regions")
    if code != 200 or not isinstance(regions, list) or not regions:
        raise Fail(f"GET /v1/regions -> HTTP {code}: {str(regions)[:200]}")
    home = ctx.t.api.rstrip("/")
    hosts = {r["region"]: r["api_url"].rstrip("/") for r in regions
             if isinstance(r, dict) and isinstance(r.get("region"), str) and isinstance(r.get("api_url"), str)}
    cpu, ram, disk = ctx.t.shape
    body = {"template": ctx.t.template, "cpu": cpu, "ram_mb": ram, "disk_gb": disk, "metadata": {"giga_run": ctx.run_id}}
    ctx.reserve(2)
    # 1. What the SDK sends first: the create as written, to the default host.
    code, first, _ = ctx.req("POST", "/v1/sandboxes", body)
    if code not in (200, 201) or not isinstance(first, dict) or not first.get("id"):
        raise Fail(f"region-less create on {home} -> HTTP {code}: {str(first)[:200]}")
    ctx.adopt(first["id"])
    landed = first.get("region")
    if not isinstance(landed, str) or not landed:
        raise Fail(f"the region-less create's answer names no region (the SDK learns nothing from it): {str(first)[:200]}")
    # 2. What a learned create sends next: the same body naming that region, to that region's host.
    target = hosts.get(landed, home)
    code, second, _ = ctx.req("POST", "/v1/sandboxes", {**body, "region": landed}, base_url=target,
                              headers={"Authorization": f"Bearer {ctx.t.key}"})
    if code not in (200, 201) or not isinstance(second, dict) or not second.get("id"):
        raise Fail(f"the same create naming {landed}, sent to {target} -> HTTP {code}: {str(second)[:200]}")
    ctx.adopt(second["id"])
    if second.get("region") != landed:
        raise Fail(f"named {landed} on {target}, it landed in {second.get('region')!r}: a learned create would move the caller's sandboxes")
    if second.get("api_url") != first.get("api_url"):
        raise Fail(f"api_url differs: region-less {first.get('api_url')!r}, learned {second.get('api_url')!r}")
    ctx.note(f"region-less create on {home} landed in {landed}; the same body naming it on {target} landed there too, api_url {first.get('api_url')}")
