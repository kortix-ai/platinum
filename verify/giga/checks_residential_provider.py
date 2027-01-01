"""Residential proxy providers: the provider a residential sandbox's traffic leaves through is recorded on
the sandbox, and a caller cannot pick it.

network.residential_provider_recorded creates a sandbox whose metadata sets `residentialProvider`, a key
only the control plane may write (apps/api/src/residentialGrants.ts); the create must drop it. Where the target offers the residential proxy, the sandbox is residential: one HTTPS
request through the proxy and one to a bypassed echo must come back from two different addresses, and
GET /v1/sandboxes/:id must then name the provider that served it, one of the providers the control plane
knows. Where the target refuses the proxy with its documented code, a plain sandbox proves the first half.
"""
import ipaddress

from core import Fail, check

KNOWN_PROVIDERS = {"iproyal", "brightdata", "massive"}
# What a caller tries to set: no provider's name, so a provider the control plane records is never read as it.
PICK = "giga-caller-pick"
# The documented refusals (apps/api/src/residentialProxy.ts): no provider, an org that has not paid, and the
# deployment at its residential spend ceiling (residential.monthly_cap_gb, residentialBudget.ts).
REFUSED = {(400, "residential_proxy_unavailable"), (402, "residential_proxy_requires_payment"),
           (503, "residential_proxy_budget_exhausted")}
# The proxied echo, and one in the sandbox's bypass list that answers from the host's own address.
PROXIED, DIRECT = "https://api.ipify.org", "https://checkip.amazonaws.com"
_FETCH = ("(command -v curl >/dev/null && curl -s -m 20 {u}) || "
          "python3 -c \"import urllib.request;print(urllib.request.urlopen('{u}',timeout=20).read().decode())\"")


def _ip(text):
    try:
        return str(ipaddress.ip_address(text.strip()))
    except ValueError:
        return None


def _post(ctx, body):
    ctx.reserve()
    code, b, _ = ctx.req("POST", "/v1/sandboxes", body, timeout=180, retry_503=False)
    b = b if isinstance(b, dict) else {}
    if code in (200, 201, 202) and b.get("id"):
        ctx.adopt(b["id"])
        if code == 202 or b.get("wait_timed_out"):
            ctx.wait_state(b["id"], {"running"}, timeout=180)
    return code, b


def _caller_cannot_pick(ctx, sid, b):
    """Neither the create's answer nor a read of the sandbox carries the caller's value."""
    code, s, _ = ctx.req("GET", f"/v1/sandboxes/{sid}")
    if code != 200 or not isinstance(s, dict):
        raise Fail(f"GET /v1/sandboxes/{sid} -> {code}")
    for where, row in (("create", b), ("GET", s)):
        if (row.get("metadata") or {}).get("residentialProvider") == PICK:
            raise Fail(f"the {where} answer kept the caller's residentialProvider: {row.get('metadata')}")
    return s


@check("network.residential_provider_recorded", "network", kind="correctness", cost="light")
def residential_provider_recorded(ctx):
    """A caller's residentialProvider is dropped on create; a residential sandbox exits away from the host's address and names its provider."""
    pick = {"residentialProvider": PICK}
    body = ctx.create_body(metadata=pick, network={"residential_proxy": {"bypass": ["checkip.amazonaws.com"]}})
    code, b = _post(ctx, body)
    if (code, b.get("code")) in REFUSED:
        ctx.note(f"residential proxy refused here as documented: {code} {b.get('code')}; a plain sandbox checks the metadata")
        ctx.metric("residential_provider", b.get("code"))
        code, b = _post(ctx, ctx.create_body(metadata=pick))
        if not b.get("id"):
            raise Fail(f"plain create -> {code}: {str(b)[:200]}")
        _caller_cannot_pick(ctx, b["id"], b)
        return
    if not b.get("id"):
        raise Fail(f"residential create -> {code}: {str(b)[:200]}")
    sid = b["id"]
    _caller_cannot_pick(ctx, sid, b)

    out, _, _ = ctx.exec(sid, f"{_FETCH.format(u=PROXIED)}; echo; {_FETCH.format(u=DIRECT)}", timeout_ms=90000, check_rc=False)
    seen = [x for x in (_ip(line) for line in out.splitlines() if line.strip()) if x]
    if len(seen) != 2:
        raise Fail(f"expected an address from {PROXIED} (proxied) and {DIRECT} (bypassed), got {out[-200:]!r}")
    proxied, direct = seen
    if proxied == direct:
        raise Fail(f"the proxied request left from the host's own address {direct}")

    code, s, _ = ctx.req("GET", f"/v1/sandboxes/{sid}")
    provider = (s.get("metadata") or {}).get("residentialProvider") if isinstance(s, dict) else None
    if provider not in KNOWN_PROVIDERS:
        raise Fail(f"after a proxied request the sandbox names residentialProvider={provider!r}, wanted one of {sorted(KNOWN_PROVIDERS)}")
    ctx.metric("residential_provider", provider)
