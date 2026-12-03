"""ISP mode for browsers: one static ISP IP per saved profile (apps/api/src/ispPool.ts).

browsers.isp_ip_per_profile first checks the half every target can answer: a caller's
POST /v1/sandboxes cannot set browser_isp_claim, the reserved key that puts a browser's sandbox on a
claimed IP. Then, with browsers on, it creates a profile and two browsers from it with
proxy {type: "isp", country}. Where the target has an ISP pool, both browsers must show the same
static IP in proxy.ip, the profile must show it in isp, the exit lookup must have seen it, and the
owner's release must give it back once (released true, then false). Where the target refuses ISP
with one of its documented codes (400 isp_unavailable, 402 isp_requires_payment, 409
isp_claim_limit, 503 isp_pool_exhausted), the refusal must leave no browser and no IP on the
profile behind.

GIGA_ISP_COUNTRY picks the country (default US).
"""
import ipaddress
import os

from core import Fail, check
from checks_browsers import browsers_on

COUNTRY = (os.environ.get("GIGA_ISP_COUNTRY") or "US").upper()
REFUSED = {(400, "isp_unavailable"), (402, "isp_requires_payment"), (409, "isp_claim_limit"), (503, "isp_pool_exhausted")}
FORGED = "ispc_01KZ0000000000000000000GIG"


def _ipv4(v):
    try:
        return isinstance(v, str) and ipaddress.ip_address(v).version == 4
    except ValueError:
        return False


def _caller_cannot_claim(ctx):
    ctx.reserve()
    code, b, _ = ctx.req("POST", "/v1/sandboxes", ctx.create_body(metadata={"browser_isp_claim": FORGED}), timeout=180, retry_503=False)
    if code not in (200, 201, 202) or not isinstance(b, dict) or not b.get("id"):
        raise Fail(f"plain create -> {code}: {str(b)[:200]}")
    ctx.adopt(b["id"])
    code, s, _ = ctx.req("GET", f"/v1/sandboxes/{b['id']}")
    for where, row in (("create", b), ("GET", s if isinstance(s, dict) else {})):
        if (row.get("metadata") or {}).get("browser_isp_claim") == FORGED:
            raise Fail(f"the {where} answer kept the caller's browser_isp_claim: {row.get('metadata')}")


def _create(ctx, profile_id):
    ctx.reserve()
    code, b, _ = ctx.req("POST", "/v1/browsers", {"profile_id": profile_id, "proxy": {"type": "isp", "country": COUNTRY}},
                         timeout=240, retry_503=False)
    b = b if isinstance(b, dict) else {}
    if b.get("sandbox_id"):
        ctx.adopt(b["sandbox_id"])
    return code, b


@check("browsers.isp_ip_per_profile", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_isp_ip_per_profile(ctx):
    """Two browsers from one profile with proxy isp leave from one static IP, shown on both and on the profile; a release gives it back once."""
    _caller_cannot_claim(ctx)
    with browsers_on(ctx):
        _isp(ctx)


def _isp(ctx):
    code, p, _ = ctx.req("POST", "/v1/browsers/profiles", {"name": f"giga-isp-{os.urandom(4).hex()}"})
    if code != 201 or not str((p or {}).get("id", "")).startswith("bpf_"):
        raise Fail(f"create profile -> {code}: {str(p)[:200]}")
    pid, made = p["id"], []
    try:
        code, a = _create(ctx, pid)
        if (code, a.get("code")) in REFUSED:
            ctx.note(f"ISP refused here as documented: {code} {a.get('code')}")
            ctx.metric("isp", a.get("code"))
            if a.get("id"):
                raise Fail(f"a refused ISP create still made browser {a['id']}")
            code, prof, _ = ctx.req("GET", f"/v1/browsers/profiles/{pid}")
            if code != 200 or (prof or {}).get("isp") is not None:
                raise Fail(f"after a refusal the profile reads {code}: isp={(prof or {}).get('isp')!r}")
            return
        if code != 201 or a.get("status") != "running":
            raise Fail(f"ISP create -> {code}: {str(a)[:200]}")
        made.append(a["id"])
        proxy = a.get("proxy") or {}
        ip = proxy.get("ip")
        if proxy.get("type") != "isp" or not _ipv4(ip) or proxy.get("country") != COUNTRY:
            raise Fail(f"the browser's proxy reads {proxy}: wanted type isp, country {COUNTRY} and an IPv4 ip")
        if proxy.get("exit_ip") not in (None, ip):
            raise Fail(f"the exit lookup through the ISP IP saw {proxy.get('exit_ip')}, not {ip}")

        code, b = _create(ctx, pid)
        if code != 201:
            raise Fail(f"second ISP create from the profile -> {code}: {str(b)[:200]}")
        made.append(b["id"])
        if (b.get("proxy") or {}).get("ip") != ip:
            raise Fail(f"two browsers from one profile left from {ip} and {(b.get('proxy') or {}).get('ip')}")
        code, got, _ = ctx.req("GET", f"/v1/browsers/{a['id']}")
        if code != 200 or (got.get("proxy") or {}).get("ip") != ip:
            raise Fail(f"GET /v1/browsers/{a['id']} -> {code}: proxy {(got or {}).get('proxy')}")
        code, prof, _ = ctx.req("GET", f"/v1/browsers/profiles/{pid}")
        if code != 200 or ((prof or {}).get("isp") or {}).get("ip") != ip:
            raise Fail(f"the profile reads {code}: isp={(prof or {}).get('isp')!r}, wanted ip {ip}")
        ctx.metric("isp_distinct_ips_per_profile", len({ip, (b.get("proxy") or {}).get("ip")}))

        code, r, _ = ctx.req("DELETE", f"/v1/browsers/profiles/{pid}/isp-ip")
        if code != 200 or r != {"profile_id": pid, "released": True, "ip": ip}:
            raise Fail(f"release -> {code}: {r}")
        code, r, _ = ctx.req("DELETE", f"/v1/browsers/profiles/{pid}/isp-ip")
        if code != 200 or (r or {}).get("released") is not False:
            raise Fail(f"a second release -> {code}: {r}")
        ctx.metric("isp", "claimed")
    finally:
        for bid in made:
            ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)
        ctx.req("DELETE", f"/v1/browsers/profiles/{pid}")
