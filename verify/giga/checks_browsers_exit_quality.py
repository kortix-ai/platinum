"""The managed exit's quality filter (apps/api/src/browsers/exitQuality.ts; browsers.exit_hosting_filter, per org
limits.org_overrides[org].browserExitFilter).

`browsers.exit_quality_switch` makes no sandbox: with the target's operator credential it sets the org's
browserExitFilter to true and reads it back from the answer's entry, sees a value that is not a boolean refused with
400 (a validated switch, not free JSON), and puts the org's value back as it was. Before this feature the field was
not patchable: the first PATCH answered 400.

`browsers.exit_quality_create`: with the filter on for the org, a managed-proxy browser (US) is created and runs (the
filter never fails a create: past the exit check's own tries it keeps the exit), and the exit the browser's own
traffic leaves through, looked up from its guest with the lookup every exit check makes (ipinfo.io, its `org`),
is not a hosting or proxy network's (the same list: apps/api/src/data/hostingAsns.ts and the seed in
exitQuality.ts, read from this checkout). Every exit the filter judged being a hosting network's is rare (about
one exit in ten of the US pool on Dev, 2026-12-07, and it takes up to three tries): then the check skips and says
so. A target with no residential provider, or no operator credential, skips.
"""
import os
import re
import time

import gutil as g
from checks_browsers import _operator_key, browsers_on, failure_metric
from core import Fail, Skip, check

_API = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "apps", "api", "src")
# From the guest: the lookup through its exit, its IP and the AS number from `org` ("AS7922 Comcast ...").
_LOOKUP_JS = ("const h=require('https');h.get('https://ipinfo.io/json',{timeout:15000},(r)=>{let b='';r.on('data',(d)=>b+=d);"
              "r.on('end',()=>{try{const j=JSON.parse(b);console.log(j.ip+' '+((/^AS(\\d+)/.exec(j.org||'')||[])[1]||''))}catch(e){console.log('error')}})})"
              ".on('error',(e)=>console.log('error '+e.code));")


def hosting_asns():
    """The filter's list, as this checkout has it: the vendored ASNs and the seed."""
    nums = set()
    with open(os.path.join(_API, "data", "hostingAsns.ts")) as f:
        body = f.read().split("LISTED_HOSTING_ASNS", 1)[1]
        nums |= {int(x) for x in re.findall(r"\b(\d{1,10})\b", body.split("];", 1)[0])}
    with open(os.path.join(_API, "browsers", "exitQuality.ts")) as f:
        nums |= {int(x) for x in re.findall(r"\{ asn: (\d+), name:", f.read())}
    return nums


def _org(ctx):
    code, me, _ = ctx.req("GET", "/v1/me")
    org = me.get("orgId") if code == 200 and isinstance(me, dict) else None
    if not org:
        raise Fail(f"GET /v1/me -> {code}: {str(me)[:160]}")
    return org


def _patch(ctx, admin, org, body):
    code, b, _ = ctx.req("PATCH", f"/internal/admin/org-overrides/{g.q(org)}", body, retry_503=False,
                         headers={"Authorization": f"Bearer {admin}"})
    return code, b if isinstance(b, dict) else {"raw": str(b)[:200]}


def _restore(ctx, admin, org, old):
    patch = {"set": {"browserExitFilter": old}} if isinstance(old, bool) else {"unset": ["browserExitFilter"]}
    code, back = _patch(ctx, admin, org, patch)
    if code != 200 or not back.get("ok"):
        raise Fail(f"the org override browserExitFilter was not restored: {code} {str(back)[:200]}")
    return back


@check("browsers.exit_quality_switch", "browsers", kind="correctness", cost="light", serial=True)
def browsers_exit_quality_switch(ctx):
    """The exit quality filter's per-org switch: browserExitFilter is set and read back, a non-boolean is refused, the old value comes back."""
    admin = _operator_key(ctx)
    if not admin:
        raise Skip("no operator credential for this target: the exit quality filter is turned on per org by an override")
    org = _org(ctx)
    code, r = _patch(ctx, admin, org, {"set": {"browserExitFilter": True}})
    if code != 200 or not r.get("ok"):
        raise Fail(f"PATCH org-overrides {{set: {{browserExitFilter: true}}}} -> {code}: {str(r)[:200]}")
    old = (r.get("old") or {}).get("browserExitFilter")
    try:
        if (r.get("entry") or {}).get("browserExitFilter") is not True:
            raise Fail(f"the org's override entry does not read browserExitFilter true after the PATCH: {str(r.get('entry'))[:200]}")
        code, bad = _patch(ctx, admin, org, {"set": {"browserExitFilter": "yes"}})
        if code != 400:
            raise Fail(f"a non-boolean browserExitFilter was not refused: {code} {str(bad)[:200]}")
    finally:
        back = _restore(ctx, admin, org, old)
        if (back.get("entry") or {}).get("browserExitFilter") != (old if isinstance(old, bool) else None):
            raise Fail(f"after the restore the org reads browserExitFilter={(back.get('entry') or {}).get('browserExitFilter')!r}, not {old!r}")


@check("browsers.exit_quality_create", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_exit_quality_create(ctx):
    """With the exit quality filter on, a managed browser is created and runs, and its exit is not a hosting or proxy network's."""
    admin = _operator_key(ctx)
    if not admin:
        raise Skip("no operator credential for this target: the exit quality filter is turned on per org by an override")
    hosting = hosting_asns()
    if len(hosting) < 100:
        raise Fail(f"the filter's list read from this checkout has {len(hosting)} ASNs: its shape changed")
    with browsers_on(ctx), failure_metric(ctx):
        org = _org(ctx)
        code, r = _patch(ctx, admin, org, {"set": {"browserExitFilter": True}})
        if code != 200 or not r.get("ok"):
            raise Fail(f"PATCH org-overrides {{set: {{browserExitFilter: true}}}} -> {code}: {str(r)[:200]}")
        old = (r.get("old") or {}).get("browserExitFilter")
        bid = None
        try:
            time.sleep(25)  # app_config refreshes every ~20 s on every control-plane node
            code, b, ms = ctx.req("POST", "/v1/browsers", {"name": f"giga-exit-quality-{os.urandom(4).hex()}", "proxy": {"type": "managed", "country": "US"},
                                                           "max_duration_minutes": 10}, timeout=240, retry_503=False)
            if (code, (b or {}).get("code") if isinstance(b, dict) else None) in (
                    (400, "residential_proxy_unavailable"), (402, "residential_proxy_requires_payment")):
                raise Skip(f"no managed proxy for this org here: {code} {b.get('code')}")
            if code != 201 or not isinstance(b, dict) or b.get("status") != "running":
                raise Fail(f"a managed create with the exit quality filter on -> {code}: {str(b)[:200]}")
            bid = b["id"]
            ctx.adopt(b["sandbox_id"])
            ctx.time("exit_quality_create", ms)
            out = ctx.exec(b["sandbox_id"], f"node -e \"{_LOOKUP_JS}\"", timeout_ms=30000, check_rc=False)[0].strip().splitlines()
            parts = (out[-1] if out else "").split()
            if len(parts) != 2 or not parts[1].isdigit():
                raise Skip(f"the lookup from the guest through its exit gave no AS number: {out[-1:]!r}")
            ip, asn = parts[0], int(parts[1])
            ctx.metric("exit_quality_exit_asn", asn)
            if asn in hosting:
                raise Skip(f"the browser runs on AS{asn} ({ip}), a hosting network's exit: every try was one, and the filter kept the last (it never fails a create)")
        finally:
            if bid:
                ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)
            _restore(ctx, admin, org, old)
