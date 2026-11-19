"""Errors and read-only surfaces: bad input is a 4xx with a machine code, never a 500
(verify/e2e-deep.sh A/B, 45-47; e2e-30 7-8; feature-matrix read-only surfaces)."""
from __future__ import annotations

import json

import gutil as g
from core import Fail, Skip, check


def _create_code(ctx, body_bytes):
    code, body = g.raw(ctx, "POST", "/v1/sandboxes", data=body_bytes, headers={"Content-Type": "application/json"})
    return code, g.jbody(body)


@check("errors.spec_validation_400", "errors")
def spec_validation(ctx):
    """cpu=0/999/-1, ram_mb=64, disk_gb=9999, malformed JSON, empty body -> 400 with a code (e2e-deep 4-10)."""
    tpl = ctx.t.template
    cases = {
        "cpu=0": {"template": tpl, "cpu": 0, "ram_mb": 1024, "disk_gb": 4},
        "cpu=999": {"template": tpl, "cpu": 999, "ram_mb": 1024, "disk_gb": 4},
        "cpu=-1": {"template": tpl, "cpu": -1, "ram_mb": 1024, "disk_gb": 4},
        "ram_mb=64": {"template": tpl, "cpu": 1, "ram_mb": 64, "disk_gb": 4},
        "disk_gb=9999": {"template": tpl, "cpu": 1, "ram_mb": 1024, "disk_gb": 9999},
        "metadata>16KiB": {"template": tpl, "cpu": 1, "ram_mb": 1024, "disk_gb": 4, "metadata": {"x": "y" * 17000}},
    }
    bad = []
    for name, body in cases.items():
        code, b = _create_code(ctx, json.dumps(body).encode())
        if code != 400:
            bad.append(f"{name} -> {code}")
            if isinstance(b, dict) and b.get("id"):
                ctx.sandboxes.append(b["id"])
        elif not (isinstance(b, dict) and (b.get("code") or b.get("error"))):
            bad.append(f"{name} -> 400 without code/error: {str(b)[:80]}")
    for name, data in (("malformed JSON", b"{not json at all"), ("no body", b"")):
        code, b = _create_code(ctx, data)
        if code != 400:
            bad.append(f"{name} -> {code}")
    if bad:
        raise Fail("; ".join(bad))


@check("errors.invalid_template_and_region", "errors")
def invalid_template_region(ctx):
    """An unknown template is a 404; an unknown region is refused with a 4xx/503, never a 500 (e2e-30 7-8)."""
    code, b = _create_code(ctx, json.dumps({"template": "giga-no-such-template-zz", "cpu": 1, "ram_mb": 1024, "disk_gb": 4}).encode())
    if isinstance(b, dict) and b.get("id"):
        ctx.sandboxes.append(b["id"])
    if code != 404:
        raise Fail(f"unknown template -> {code}: {str(b)[:160]}")
    code, b = _create_code(ctx, json.dumps({"template": ctx.t.template, "cpu": 1, "ram_mb": 1024, "disk_gb": 4,
                                            "region": "giga-nowhere-1"}).encode())
    if isinstance(b, dict) and b.get("id"):
        ctx.sandboxes.append(b["id"])
        raise Fail(f"unknown region created a sandbox ({b['id']})")
    if code >= 500 and code != 503:
        raise Fail(f"unknown region -> {code}: {str(b)[:160]}")
    ctx.metric("unknown_region_code", code)


@check("errors.capacity_refusal_names_resource", "errors")
def capacity_refusal_names_resource(ctx):
    """A create no host can place is a 503 with code `capacity` and a `resource` naming what ran
    out, and a message that matches it. A GPU no host has is the one shortage a single light
    request can provoke without filling the target, so it asks for one only when
    /v1/gpu/capacity reports none free."""
    code, b = g.raw(ctx, "GET", "/v1/gpu/capacity")
    gp = g.jbody(b)
    if code != 200 or not isinstance(gp, dict):
        raise Fail(f"GET /v1/gpu/capacity -> {code}: {str(gp)[:160]}")
    if gp.get("gpuFree"):
        raise Skip(f"{gp['gpuFree']} GPU free here: a GPU create would be placed, not refused")
    cpu, ram, disk = ctx.t.shape
    code, b = _create_code(ctx, json.dumps({"template": ctx.t.template, "cpu": cpu, "ram_mb": ram, "disk_gb": disk,
                                            "gpus": 1, "metadata": {"giga_run": ctx.run_id}}).encode())
    if isinstance(b, dict) and b.get("id"):
        ctx.sandboxes.append(b["id"])
        raise Fail(f"a 1-GPU create was placed ({b['id']}) while /v1/gpu/capacity reported 0 free")
    if code == 403 and isinstance(b, dict) and b.get("code") == "gpu_not_enabled":
        raise Skip("this org has no GPU access, so the create stops at 403 before placement")
    if code != 503 or not isinstance(b, dict):
        raise Fail(f"1-GPU create with 0 GPUs free -> {code}: {str(b)[:160]}")
    if b.get("code") != "capacity":
        raise Fail(f"503 code {b.get('code')!r}, expected 'capacity': {str(b)[:160]}")
    if b.get("resource") != "gpu":
        raise Fail(f"503 resource {b.get('resource')!r}, expected 'gpu' (error: {str(b.get('error'))[:100]})")
    if "GPU" not in str(b.get("error")):
        raise Fail(f"resource is gpu but the message does not say so: {str(b.get('error'))[:120]}")


@check("errors.query_injection_no_500", "errors")
def query_injection(ctx):
    """A SQL-shaped search query answers 200|400, never 500 (e2e-deep 46)."""
    import urllib.parse
    qs = urllib.parse.urlencode({"paginated": "true", "limit": "5", "q": "' OR 1=1; DROP TABLE sandboxes; --"})
    code, b, _ = ctx.req("GET", f"/v1/sandboxes?{qs}", retry_503=False)
    if code not in (200, 400):
        raise Fail(f"injection-shaped query -> {code}: {str(b)[:160]}")


@check("errors.metadata_special_chars_roundtrip", "errors")
def metadata_roundtrip(ctx):
    """Metadata with emoji, quotes and slashes round-trips byte-for-byte (e2e-deep 45)."""
    meta = {"name": "giga-special", "emoji": "🚀", "quote": 'she said "hi"', "path": "/a/b/c"}
    sid, _ = ctx.create(metadata=meta)
    code, b, _ = ctx.req("GET", f"/v1/sandboxes/{sid}")
    got = (b or {}).get("metadata") or {}
    miss = [k for k, v in meta.items() if got.get(k) != v]
    if miss:
        raise Fail(f"metadata keys changed: {miss} -> {json.dumps({k: got.get(k) for k in miss}, ensure_ascii=False)[:160]}")


@check("errors.read_only_surfaces", "errors")
def read_only_surfaces(ctx):
    """/health, /status.json, /v1/regions, /v1/runtimes, /v1/templates, /v1/auth/me, /v1/auth/api-keys answer 200 (feature-matrix)."""
    bad = []
    for path, must in (("/health", None), ("/status.json", "overall"), ("/v1/regions", None), ("/v1/runtimes", "microvm"),
                       ("/v1/templates", None), ("/v1/auth/me", "org"), ("/v1/auth/api-keys", None)):
        code, body = g.raw(ctx, "GET", path, timeout=30)
        if code != 200:
            bad.append(f"{path} -> {code}")
        elif must and must.encode() not in body:
            bad.append(f"{path}: no {must!r} in body")
    if bad:
        raise Fail("; ".join(bad))
