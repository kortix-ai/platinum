"""Browser mode "auto": off unless the org is granted, and what a grant shows.

`browsers.auto_mode_contract` drives the create and read routes of `mode` the way a user sees them.
A mode that is not one is 400 whatever the org. For an org without the per-org grant
(limits.org_overrides[org].browserAuto) a create with mode "auto" is 403 auto_mode_not_enabled and
makes no browser. For a granted org it makes a browser whose reads show mode "auto" and an egress
of "direct" with no change made (a browser that has loaded nothing has moved nowhere: the zero-cost
start), a create that also gives a proxy shows the egress "fixed", and one from a saved profile is
400 auto_mode_profile (a profile keeps its egress for life). The moves themselves need
sites that block a datacenter address, which the lane does not reach; they are proven in the PR's
evidence on Dev (real sites) and in apps/api/src/browsers/guest/auto-egress.e2e.test.ts.
"""
from checks_browsers import browsers_on, failure_metric
from core import Fail, Skip, check


@check("browsers.auto_mode_contract", "browsers", kind="correctness", cost="light", serial=True)
def browsers_auto_mode_contract(ctx):
    """mode auto is refused unless granted; granted, it starts direct with no change, and a proxy fixes it."""
    with browsers_on(ctx), failure_metric(ctx):
        code, b, _ = ctx.req("POST", "/v1/browsers", {"mode": "sometimes"}, retry_503=False)
        if code != 400:
            raise Fail(f"mode 'sometimes' -> {code}: {str(b)[:200]}")
        code, b, _ = ctx.req("POST", "/v1/browsers", {"mode": "auto"}, retry_503=False)
        if code == 400 and "Unrecognized key" in str(b):
            raise Skip("this target runs a control plane without mode auto (it does not know the mode field)")
        if code == 403:
            if not isinstance(b, dict) or b.get("code") != "auto_mode_not_enabled":
                raise Fail(f"ungranted create -> 403 without auto_mode_not_enabled: {str(b)[:200]}")
            ctx.metric("browsers_auto_off", "refused 403 auto_mode_not_enabled")
            return
        if code not in (200, 201):
            raise Fail(f"granted create -> {code}: {str(b)[:200]}")
        made = [b["id"]]
        try:
            if b.get("mode") != "auto" or (b.get("auto") or {}).get("egress") != "direct" or (b.get("auto") or {}).get("changes") != 0:
                raise Fail(f"create did not show mode auto, egress direct, no change: {str({k: b.get(k) for k in ('mode', 'auto', 'proxy')})[:240]}")
            if b.get("proxy") is not None:
                raise Fail(f"an auto browser that loaded nothing has a proxy: {str(b.get('proxy'))[:200]}")
            code, g, _ = ctx.req("GET", f"/v1/browsers/{b['id']}")
            if code != 200 or (g.get("auto") or {}).get("egress") != "direct":
                raise Fail(f"GET -> {code}: {str(g.get('auto') if isinstance(g, dict) else g)[:200]}")
            code, f, _ = ctx.req("POST", "/v1/browsers", {"mode": "auto", "proxy": {"type": "custom", "server": "http://203.0.113.1:3128"}}, retry_503=False)
            if isinstance(f, dict) and f.get("id"):
                made.append(f["id"])
            # A custom proxy that does not answer fails the create (502); a create that got far enough
            # to answer shows the egress it was given as fixed.
            if code in (200, 201) and (f.get("auto") or {}).get("egress") != "fixed":
                raise Fail(f"mode auto with a proxy did not show egress fixed: {str(f.get('auto'))[:200]}")
            # A browser from a saved profile is never auto: its egress is the profile's for life.
            code, prof, _ = ctx.req("POST", "/v1/browsers/profiles", {"name": f"giga-auto-{bid[-8:]}"}, retry_503=False)
            if code in (200, 201) and isinstance(prof, dict) and prof.get("id"):
                try:
                    code, pb, _ = ctx.req("POST", "/v1/browsers", {"mode": "auto", "profile_id": prof["id"]}, retry_503=False)
                    if isinstance(pb, dict) and pb.get("id"):
                        made.append(pb["id"])
                    if code != 400 or not isinstance(pb, dict) or pb.get("code") != "auto_mode_profile":
                        raise Fail(f"mode auto with a profile -> {code}: {str(pb)[:200]}")
                finally:
                    ctx.req("DELETE", f"/v1/browsers/profiles/{prof['id']}")
            ctx.metric("browsers_auto_on", "granted: starts direct, 0 changes; a proxy fixes the egress; a profile is refused")
        finally:
            for bid in made:
                ctx.req("DELETE", f"/v1/browsers/{bid}")
