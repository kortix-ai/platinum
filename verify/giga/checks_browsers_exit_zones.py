"""The exit race's zone preference (apps/api/src/browsers/exitRace.ts startExitRace; per org
limits.org_overrides[org].browserExitZones, the zones per country in app_config; the default US list in apps/api/src/browsers/exitZones.ts).

A first-page block recovery switch keeps the page's UTC offset, and the managed US pool has few exits west of the Central
zone: a blocked West-coast browser often gets no other exit. With the preference on, an untargeted managed exit outside the
country's preferred zones (the United States' Eastern and Central zones by default) is held back in the exit race and wins
only when nothing else answered.

`browsers.exit_zone_create`: with the exit race and the zone preference on for the org, a managed-proxy browser (US) is
created and runs (the preference never fails a create: a held-back exit wins when nothing else answered), and the zone its
create reports for its exit is one of the preferred zones read from this checkout's default. When every exit the race saw
was outside them (rare: about one US exit in seven is, Prod us-east 2026-12-23 to 12-25, and the race tries four), the
check skips and says so. A target with no residential provider, or no operator credential, skips. The check proves a
create on the grant still works and lands in a preferred zone; a single create does not prove the hold-back itself (about
six creates in seven land in those zones without it): that is exitRace.test.ts's, which fails without the change.
"""
import os
import re
import time

import gutil as g
from checks_browsers import _operator_key, browsers_on, failure_metric
from core import Fail, Skip, check

_ZONES = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "apps", "api", "src", "browsers", "exitZones.ts")


def preferred_us_zones():
    """The default US list, as this checkout has it (apps/api/src/browsers/exitZones.ts)."""
    with open(_ZONES) as f:
        return set(re.findall(r"'(America/[A-Za-z_/]+)'", f.read()))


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


@check("browsers.exit_zone_create", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_exit_zone_create(ctx):
    """With the exit race's zone preference on, a managed US browser is created and runs, on an exit in a preferred zone."""
    admin = _operator_key(ctx)
    if not admin:
        raise Skip("no operator credential for this target: the zone preference is turned on per org by an override")
    zones = preferred_us_zones()
    if not {"America/New_York", "America/Chicago"} <= zones:
        raise Fail(f"the preferred US zones read from this checkout are {sorted(zones)[:6]}: the default's shape changed")
    with browsers_on(ctx), failure_metric(ctx):
        org = _org(ctx)
        code, r = _patch(ctx, admin, org, {"set": {"browserExitRace": True, "browserExitZones": True}})
        if code != 200 or not r.get("ok"):
            raise Fail(f"PATCH org-overrides {{set: {{browserExitRace: true, browserExitZones: true}}}} -> {code}: {str(r)[:200]}")
        old = {"browserExitRace": (r.get("old") or {}).get("browserExitRace"), "browserExitZones": (r.get("old") or {}).get("browserExitZones")}
        bid = None
        try:
            time.sleep(25)  # app_config refreshes every ~20 s on every control-plane node
            code, b, ms = ctx.req("POST", "/v1/browsers", {"name": f"giga-exit-zone-{os.urandom(4).hex()}", "proxy": {"type": "managed", "country": "US"},
                                                           "max_duration_minutes": 10}, timeout=240, retry_503=False)
            if (code, (b or {}).get("code") if isinstance(b, dict) else None) in (
                    (400, "residential_proxy_unavailable"), (402, "residential_proxy_requires_payment")):
                raise Skip(f"no managed proxy for this org here: {code} {b.get('code')}")
            if code != 201 or not isinstance(b, dict) or b.get("status") != "running":
                raise Fail(f"a managed create with the zone preference on -> {code}: {str(b)[:200]}")
            bid = b["id"]
            ctx.adopt(b["sandbox_id"])
            ctx.time("exit_zone_create", ms)
            tz = ((b.get("proxy") or {}).get("timezone")) or ""
            if not tz:
                code, rb, _ = ctx.req("GET", f"/v1/browsers/{bid}")
                tz = (((rb or {}).get("proxy") or {}).get("timezone") if isinstance(rb, dict) else "") or ""
            if not tz:
                raise Skip("the browser's create reported no zone for its exit (its exit check named none)")
            ctx.metric("exit_zone", tz)
            if tz not in zones:
                raise Skip(f"the browser runs on an exit in {tz}: every exit the race saw was outside the preferred zones, and it kept one (it never fails a create)")
        finally:
            if bid:
                ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)
            keep = {k: v for k, v in old.items() if isinstance(v, bool)}
            gone = [k for k, v in old.items() if not isinstance(v, bool)]
            failed = []
            for body in ([{"set": keep}] if keep else []) + ([{"unset": gone}] if gone else []):
                c, back = _patch(ctx, admin, org, body)
                if c != 200 or not back.get("ok"):
                    failed.append(f"{body} -> {c} {str(back)[:160]}")
            if failed:
                raise Fail(f"the org overrides browserExitRace and browserExitZones were not restored: {failed}")


@check("browsers.exit_zones_switch", "browsers", kind="correctness", cost="light", serial=True)
def browsers_exit_zones_switch(ctx):
    """The zone preference's per-org switch: browserExitZones is set and read back, a non-boolean is refused, the old value comes back."""
    admin = _operator_key(ctx)
    if not admin:
        raise Skip("no operator credential for this target: the zone preference is turned on per org by an override")
    org = _org(ctx)
    code, r = _patch(ctx, admin, org, {"set": {"browserExitZones": True}})
    if code != 200 or not r.get("ok"):
        raise Fail(f"PATCH org-overrides {{set: {{browserExitZones: true}}}} -> {code}: {str(r)[:200]}")
    old = (r.get("old") or {}).get("browserExitZones")
    try:
        if (r.get("entry") or {}).get("browserExitZones") is not True:
            raise Fail(f"the org's override entry does not read browserExitZones true after the PATCH: {str(r.get('entry'))[:200]}")
        code, bad = _patch(ctx, admin, org, {"set": {"browserExitZones": "yes"}})
        if code != 400:
            raise Fail(f"a non-boolean browserExitZones was not refused: {code} {str(bad)[:200]}")
    finally:
        patch = {"set": {"browserExitZones": old}} if isinstance(old, bool) else {"unset": ["browserExitZones"]}
        code, back = _patch(ctx, admin, org, patch)
        if code != 200 or not back.get("ok"):
            raise Fail(f"the org override browserExitZones was not restored: {code} {str(back)[:200]}")
        if (back.get("entry") or {}).get("browserExitZones") != (old if isinstance(old, bool) else None):
            raise Fail(f"after the restore the org reads browserExitZones={(back.get('entry') or {}).get('browserExitZones')!r}, not {old!r}")
