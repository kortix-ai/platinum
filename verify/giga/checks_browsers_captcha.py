"""Browser CAPTCHA solving: off unless the org is granted, and what a grant shows.

`browsers.captcha_contract` drives the create and read routes of `captcha: {solve}` the way a user
sees them. A body that is not a mode is 400 whatever the org. For an org without the per-org grant
(limits.org_overrides[org].captchaSolving) a create asking for solving is 403
captcha_solving_not_enabled and makes no browser. For a granted org it makes a browser whose
reads show the mode, `GET /v1/browsers/:id/captcha` answers empty totals, a manual pass over pages
with no CAPTCHA answers an empty list and bills nothing, and `web_bot_auth` together with it is 400.
The paid solves themselves are proven in the PR's evidence (a real solver, a spend cap), not on the lane.
"""
from checks_browsers import browsers_on, failure_metric
from core import Fail, Skip, check


@check("browsers.captcha_contract", "browsers", kind="correctness", cost="light", serial=True)
def browsers_captcha_contract(ctx):
    """captcha is refused unless granted; granted, it reads, reports and solves nothing on a page with no CAPTCHA."""
    with browsers_on(ctx), failure_metric(ctx):
        code, b, _ = ctx.req("POST", "/v1/browsers", {"captcha": {"solve": "sometimes"}}, retry_503=False)
        if code != 400:
            raise Fail(f"captcha.solve 'sometimes' -> {code}: {str(b)[:200]}")
        code, b, _ = ctx.req("POST", "/v1/browsers", {"captcha": {"solve": "auto"}}, retry_503=False)
        if code == 400 and "Unrecognized key" in str(b):
            raise Skip("this target runs a control plane without CAPTCHA solving (it does not know the captcha field)")
        if code == 403:
            if not isinstance(b, dict) or b.get("code") != "captcha_solving_not_enabled":
                raise Fail(f"ungranted create -> 403 without captcha_solving_not_enabled: {str(b)[:200]}")
            ctx.metric("browsers_captcha_off", "refused 403 captcha_solving_not_enabled")
            return
        if code == 503 and isinstance(b, dict) and b.get("code") == "captcha_solving_unavailable":
            ctx.metric("browsers_captcha_off", "granted, no solver on this installation: 503 captcha_solving_unavailable")
            return
        if code not in (200, 201):
            raise Fail(f"granted create -> {code}: {str(b)[:200]}")
        bid = b["id"]
        try:
            if (b.get("captcha") or {}).get("solve") != "auto":
                raise Fail(f"create did not show captcha.solve auto: {str(b.get('captcha'))[:200]}")
            code, rep, _ = ctx.req("GET", f"/v1/browsers/{bid}/captcha")
            if code != 200 or rep.get("totals", {}).get("solved") != 0 or rep.get("totals", {}).get("spend_usd") != 0:
                raise Fail(f"GET captcha -> {code}: {str(rep)[:200]}")
            code, r, _ = ctx.req("POST", f"/v1/browsers/{bid}/captcha/solve", {})
            if code != 200 or r.get("captchas") != []:
                raise Fail(f"manual pass over a page with no CAPTCHA -> {code}: {str(r)[:200]}")
            code, w, _ = ctx.req("POST", "/v1/browsers", {"captcha": {"solve": "auto"}, "web_bot_auth": True}, retry_503=False)
            if code != 400:
                raise Fail(f"captcha with web_bot_auth -> {code}: {str(w)[:200]}")
        finally:
            ctx.req("DELETE", f"/v1/browsers/{bid}")
