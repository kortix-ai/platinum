"""Managed proxy targeting: a browser's residential exit by ISO 3166-2 state, city, ASN or the mobile pool.

browsers.proxy_targeting walks what a caller sees (apps/api/src/residentialTargeting.ts):

- A malformed state, a city with no country and a malformed ASN are 400 proxy_invalid before any
  sandbox exists, each naming the field's rule.
- A browser created with state US-CA reads the state back and runs in America/Los_Angeles from the
  start: the page's Intl timezone, read in the guest through Chromium, is the state's zone.
- A browser created with a city reports where the exit lookup placed the exit, and the page's
  timezone is the one the proxy reports (the fingerprint follows the exit).
- PER PROVIDER (each of iproyal, brightdata and massive this deployment serves): a one-word city, a
  state and an ASN each land where asked: `exit_in_target` must be true, and the sandbox must name
  the provider that served it. residential.targeting_enabled must not be turned on anywhere before
  this passes there (OPS.md). IPRoyal's multi-word cities are unverified (OPS.md) and not asked here;
  IPRoyal has no ASN targeting.
- A sandbox with a targeted network.residential_proxy is looked up by the control plane before it is
  made: an ASN target reads `residential_exit.in_target` true.
- The mobile pool either starts (network reads "mobile") or is refused with
  residential_targeting_unsupported, whose message names each provider's limit.

Targeting is turned on for the check's own org only (limits.org_overrides[org].residentialTargeting,
PATCH /internal/admin/org-overrides), never the deployment's flag, and handed back after; the provider
is pinned the same way (residentialProvider). Without an operator credential the check asserts what
the deployment's own provider choice serves. Where the target refuses the managed proxy itself (no
provider, an org that has not paid, the monthly ceiling), the refusal must be one of the documented
codes; the 400s above are checked either way.
"""
import contextlib
import json
import time

from core import Fail, check
from checks_browsers import browsers_on, failure_metric, _operator_key
from checks_browser_proxy import _MEASURE_JS, _put

# Targeting waits for this flag (apps/api/src/config.ts), or the org's own override of it.
TARGETING_FLAG = "residential.targeting_enabled"
TARGETING_OVERRIDE = "residentialTargeting"
PROVIDER_OVERRIDE = "residentialProvider"
SETTLE_S = 25  # app_config refreshes every 20 s on every control-plane node (config.ts REFRESH_MS)
FLAG_OPEN_S = 90

# The managed proxy's own documented refusals (docs/browsers.md, Errors).
REFUSED = {(400, "residential_proxy_unavailable"), (402, "residential_proxy_requires_payment"),
           (503, "residential_proxy_budget_exhausted")}
TARGETING_REFUSED = (400, "residential_targeting_unsupported")

PROVIDERS = ("iproyal", "brightdata", "massive")
# What each provider is held to. A one-word city: IPRoyal's multi-word names are unverified (OPS.md).
# AS7922 is Comcast, the largest US residential network.
CASES = (("city", {"type": "managed", "country": "US", "city": "Chicago"}),
         ("state", {"type": "managed", "state": "US-CA"}),
         ("asn", {"type": "managed", "country": "US", "asn": 7922}))
NO_ASN = {"iproyal"}


def _page_view(ctx, sid):
    """What a page in the browser sees: its timezone and language (checks_browser_proxy._MEASURE_JS)."""
    out, _, _ = ctx.exec(sid, f"{_put('/tmp/pt-measure.js', _MEASURE_JS)} && node /tmp/pt-measure.js", timeout_ms=60000, check_rc=False)
    try:
        seen = json.loads(out.strip().splitlines()[-1])
    except (ValueError, IndexError):
        raise Fail(f"the in-guest measurement printed {out[-200:]!r}")
    if seen.get("error"):
        raise Fail(f"the in-guest measurement: {seen['error']}")
    return seen


def _create(ctx, name, proxy):
    ctx.reserve()
    code, b, ms = ctx.req("POST", "/v1/browsers", {"name": name, "proxy": proxy}, timeout=240, retry_503=False)
    b = b if isinstance(b, dict) else {}
    if code == 201 and b.get("sandbox_id"):
        ctx.adopt(b["sandbox_id"])
    return code, b, ms


def _switched_off(code, b):
    return code == 400 and b.get("code") == "residential_targeting_unsupported" and TARGETING_FLAG in str(b.get("error"))


def _org(ctx):
    code, me, _ = ctx.req("GET", "/v1/me")
    org = me.get("orgId") if code == 200 and isinstance(me, dict) else None
    if not org:
        raise Fail(f"GET /v1/me -> {code}: names no orgId")
    return org


def _patch(ctx, key, org, body):
    code, b, _ = ctx.req("PATCH", f"/internal/admin/org-overrides/{org}", body, retry_503=False,
                         headers={"Authorization": f"Bearer {key}"})
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"PATCH /internal/admin/org-overrides/{org} {body} -> {code}: {str(b)[:160]}")
    return b


@contextlib.contextmanager
def org_override(ctx, key, org, field, value):
    """limits.org_overrides[org][field] = value for the block, and back to what it was after: the
    org's old value set again, or the field unset when it had none."""
    old = (_patch(ctx, key, org, {"set": {field: value}}).get("old") or {}).get(field)
    try:
        yield
    finally:
        _patch(ctx, key, org, {"set": {field: old}} if old is not None else {"unset": [field]})


@contextlib.contextmanager
def targeting_on(ctx, probe):
    """Targeting on for this check's org alone (its residentialTargeting override) when the target gives
    an operator credential, and back as it was after; `probe()` is a create that answers the flag's
    refusal while it is off. Yields False when it is off and cannot be switched on. The deployment's
    flag is never written."""
    code, b, _ = probe()
    if not _switched_off(code, b):
        yield (code, b)
        return
    key = _operator_key(ctx)
    if not key:
        ctx.note(f"{TARGETING_FLAG} is off on this target and it gives no operator credential: the off refusal is the contract")
        yield False
        return
    with org_override(ctx, key, _org(ctx), TARGETING_OVERRIDE, True):
        end = time.monotonic() + FLAG_OPEN_S
        while True:
            code, b, _ = probe()
            if not _switched_off(code, b):
                break
            if time.monotonic() > end:
                raise Fail(f"the org's {TARGETING_OVERRIDE} override is on but creates still answer the flag's refusal after {FLAG_OPEN_S} s")
            time.sleep(3)
        yield (code, b)


# Each malformed field is a 400 proxy_invalid that names the field and the rule, before any sandbox exists: what a
# connector's settings page (a state and a city) shows its user.
MALFORMED = (({"type": "managed", "country": "US", "state": "US-ZZ"}, "state US-ZZ is not an ISO 3166-2 subdivision of US"),
             ({"type": "managed", "country": "US", "state": "California"}, "state must be an ISO 3166-2 subdivision code"),
             ({"type": "managed", "country": "FR", "state": "US-CA"}, "is not in country FR"),
             ({"type": "managed", "city": "Paris"}, "city needs a country"),
             ({"type": "managed", "country": "US", "asn": "ASX"}, "autonomous system number"),
             ({"type": "managed", "country": "US", "strict_target": True}, "strict_target needs a state or a city"),
             ({"type": "managed", "country": "FR", "city": "P\u0430ris"}, "mixes Latin and Cyrillic letters"))


def _malformed(ctx):
    made = []
    try:
        for bad, says in MALFORMED:
            code, b, _ = ctx.req("POST", "/v1/browsers", {"proxy": bad}, timeout=60, retry_503=False)
            b = b if isinstance(b, dict) else {}
            if code in (200, 201):
                made.append(b.get("id"))
            if (code, b.get("code")) != (400, "proxy_invalid") or says not in str(b.get("error")):
                raise Fail(f"malformed targeting {bad} -> {code} {b.get('code')}: {str(b.get('error'))[:160]}")
    finally:
        for bid in made:
            ctx.req("DELETE", f"/v1/browsers/{bid}", retry_503=False)


@check("browsers.proxy_targeting_contract", "browsers", kind="correctness", cost="light", serial=True)
def browsers_proxy_targeting_contract(ctx):
    """A managed proxy's targeting is validated and gated as documented, and no browser is made: every malformed state,
    city, ASN and strict_target answers 400 proxy_invalid naming its field and rule, and where targeting is off a
    targeted proxy answers 400 residential_targeting_unsupported naming residential.targeting_enabled."""
    with browsers_on(ctx, template=False), failure_metric(ctx):
        _malformed(ctx)
        code, b, _ = ctx.req("POST", "/v1/browsers", {"proxy": {"type": "managed", "country": "US", "city": "Austin"}}, timeout=60, retry_503=False)
        b = b if isinstance(b, dict) else {}
        if code in (200, 201):
            ctx.req("DELETE", f"/v1/browsers/{b.get('id')}", retry_503=False)
            ctx.note("targeting is on for this target: the malformed fields are the contract here")
        elif not _switched_off(code, b):
            if (code, b.get("code")) not in REFUSED:
                raise Fail(f"a targeted proxy with targeting on or off -> {code} {b.get('code')}: {str(b.get('error'))[:160]}")
            ctx.note(f"the managed proxy itself is refused here ({b.get('code')}): the malformed fields are the contract")
        else:
            ctx.note("targeting is off for this target: refused naming residential.targeting_enabled")


@check("browsers.proxy_targeting", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_proxy_targeting(ctx):
    """A managed proxy targeted by state, city, ASN or mobile: validated, honoured where served, refused clearly where not."""
    with browsers_on(ctx), failure_metric(ctx):
        _targeting(ctx)


def _targeting(ctx):
    # Malformed targeting: 400 proxy_invalid before anything is made, naming the rule.
    _malformed(ctx)

    # A state: read back, and the page runs in the state's zone from the start. Targeting waits for
    # its flag: switched on here for the check where the target allows it.
    t0 = time.monotonic()
    with targeting_on(ctx, lambda: _create(ctx, "giga-proxy-state", {"type": "managed", "state": "US-CA"})) as first:
        if first is False:
            ctx.metric("proxy_targeting", "switched off")
            return
        if _targeted(ctx, *first, int((time.monotonic() - t0) * 1000)):
            _per_provider(ctx)
            _sandbox_exit(ctx)


def _targeted(ctx, code, b, ms):
    if (code, b.get("code")) in REFUSED:
        ctx.note(f"managed proxy refused here as documented: {code} {b.get('code')}")
        ctx.metric("proxy_targeting", b.get("code"))
        return False
    if code != 201:
        raise Fail(f"managed proxy with state US-CA -> {code}: {str(b)[:200]}")
    try:
        p = b.get("proxy") or {}
        if (p.get("type"), p.get("country"), p.get("state"), p.get("network")) != ("managed", "US", "US-CA", "residential"):
            raise Fail(f"a state-targeted proxy reads {p}")
        ctx.time("managed_proxy_state_create", ms)
        ctx.metric("state_exit", {k: p.get(k) for k in ("exit_ip", "exit_city", "exit_region", "exit_in_target")})
        seen = _page_view(ctx, b["sandbox_id"])
        if seen.get("tz") != "America/Los_Angeles":
            raise Fail(f"a browser targeted at US-CA runs in {seen.get('tz')!r}, wanted America/Los_Angeles")
    finally:
        ctx.req("DELETE", f"/v1/browsers/{b['id']}", timeout=120)

    # A city: the exit's place is reported, and the page's zone is the one the proxy reports.
    code, b, ms = _create(ctx, "giga-proxy-city", {"type": "managed", "country": "US", "city": "New York"})
    if code != 201:
        raise Fail(f"managed proxy with city New York -> {code}: {str(b)[:200]}")
    try:
        p = b.get("proxy") or {}
        if (p.get("city"), p.get("country")) != ("New York", "US") or "exit_in_target" not in p:
            raise Fail(f"a city-targeted proxy reads {p}")
        ctx.time("managed_proxy_city_create", ms)
        ctx.metric("city_exit", {k: p.get(k) for k in ("exit_ip", "exit_city", "exit_region", "exit_in_target", "timezone")})
        if p.get("exit_ip") and p.get("timezone"):
            seen = _page_view(ctx, b["sandbox_id"])
            if seen.get("tz") != p["timezone"]:
                raise Fail(f"a city-targeted browser runs in {seen.get('tz')!r} while its proxy reports {p['timezone']!r}")
    finally:
        ctx.req("DELETE", f"/v1/browsers/{b['id']}", timeout=120)

    # A city with no Latin form: never sent as an empty city, refused naming why.
    code, b, _ = _create(ctx, "giga-proxy-moscow", {"type": "managed", "country": "RU", "city": "Москва"})
    if code == 201:
        ctx.req("DELETE", f"/v1/browsers/{b['id']}", timeout=120)
        raise Fail(f"a managed proxy with city Москва was served: {str(b.get('proxy'))[:200]}")
    if (code, b.get("code")) != TARGETING_REFUSED or "Latin letters" not in str(b.get("error")):
        raise Fail(f"a managed proxy with city Москва -> {code}: {str(b)[:200]}")

    # The mobile pool: served, or refused naming each provider's limit.
    code, b, _ = _create(ctx, "giga-proxy-mobile", {"type": "managed", "country": "US", "network": "mobile"})
    if code == 201:
        try:
            if (b.get("proxy") or {}).get("network") != "mobile":
                raise Fail(f"a mobile proxy reads {b.get('proxy')}")
            ctx.metric("mobile", "served")
        finally:
            ctx.req("DELETE", f"/v1/browsers/{b['id']}", timeout=120)
    elif (code, b.get("code")) == TARGETING_REFUSED:
        if "no residential provider on this deployment can target" not in str(b.get("error")):
            raise Fail(f"the mobile refusal does not say why: {str(b.get('error'))[:200]}")
        ctx.metric("mobile", "refused: " + str(b.get("error"))[:200])
    else:
        raise Fail(f"managed proxy with network mobile -> {code}: {str(b)[:200]}")
    return True


def _provider_of(ctx, sid):
    """The provider the control plane recorded for the sandbox's residential session."""
    code, s, _ = ctx.req("GET", f"/v1/sandboxes/{sid}")
    return (s.get("metadata") or {}).get(PROVIDER_OVERRIDE) if code == 200 and isinstance(s, dict) else None


def _held(ctx, provider, case, proxy):
    """One targeted browser: (served by `provider`?, its proxy view). Fails on a refusal or an exit
    the lookup placed outside what was asked."""
    code, b, ms = _create(ctx, f"giga-proxy-{provider or 'any'}-{case}", proxy)
    if code != 201:
        raise Fail(f"{provider or 'the deployment'}: managed proxy {proxy} -> {code}: {str(b)[:200]}")
    try:
        p = b.get("proxy") or {}
        got = _provider_of(ctx, b["sandbox_id"])
        if provider and got != provider:
            return False, p, got
        ctx.time(f"managed_proxy_{case}_create", ms)
        seen = {k: p.get(k) for k in ("exit_ip", "exit_city", "exit_region", "exit_asn", "exit_in_target")}
        ctx.metric(f"{got or 'any'}_{case}", seen)
        if p.get("exit_in_target") is not True:
            raise Fail(f"{got or 'the deployment'}: {case} {proxy} landed outside it: {seen}")
        if case == "asn" and p.get("exit_asn") != proxy["asn"]:
            raise Fail(f"{got or 'the deployment'}: asn {proxy['asn']} exit reads AS{p.get('exit_asn')}")
        return True, p, got
    finally:
        ctx.req("DELETE", f"/v1/browsers/{b['id']}", timeout=120)


def _per_provider(ctx):
    """A city, a state and an ASN, each with exit_in_target true, through every provider this deployment
    serves: pinned one at a time with the org's residentialProvider override."""
    key = _operator_key(ctx)
    if not key:
        for case, proxy in CASES:
            _held(ctx, None, case, proxy)
        ctx.metric("per_provider", "the deployment's own choice only: no operator credential to pin a provider")
        return
    org, held = _org(ctx), []
    for provider in PROVIDERS:
        with org_override(ctx, key, org, PROVIDER_OVERRIDE, provider):
            time.sleep(SETTLE_S)
            for case, proxy in CASES:
                if case == "asn" and provider in NO_ASN:
                    continue
                served, _, got = _held(ctx, provider, case, proxy)
                if not served:
                    if case != CASES[0][0]:
                        raise Fail(f"{provider} served the {CASES[0][0]} but the {case} went to {got}")
                    ctx.note(f"{provider} does not serve this deployment (the city went to {got}): not asserted")
                    break
            else:
                held.append(provider)
    if not held:
        raise Fail(f"no provider of {PROVIDERS} could be pinned: exit_in_target is asserted for none")
    ctx.metric("per_provider", held)


def _sandbox_exit(ctx):
    """A sandbox's targeted residential proxy is looked up by the control plane before it is made."""
    ctx.reserve()
    body = ctx.create_body(network={"residential_proxy": {"country": "us", "asn": 7922}})
    code, b, _ = ctx.req("POST", "/v1/sandboxes", body, timeout=180, retry_503=False)
    b = b if isinstance(b, dict) else {}
    if b.get("id"):
        ctx.adopt(b["id"])
    if (code, b.get("code")) == TARGETING_REFUSED:
        ctx.metric("sandbox_exit", "refused: " + str(b.get("error"))[:200])
        return
    if code not in (200, 201, 202) or not b.get("id"):
        raise Fail(f"a sandbox with residential_proxy asn 7922 -> {code}: {str(b)[:200]}")
    exit_ = b.get("residential_exit") or {}
    ctx.metric("sandbox_exit", exit_)
    if exit_.get("asn") != 7922 or exit_.get("in_target") is not True:
        raise Fail(f"a sandbox with residential_proxy asn 7922 reads residential_exit {exit_}")
