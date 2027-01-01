"""A live link limited to origins (POST /v1/browsers/:id/live-url {allowed_origins, allow_subdomains}).

While such a link is connected, every top-level page in the browser stays on its origins, enforced in
the guest (apps/api/src/browsers/guest/origin-guard.cjs) and, for the link's own commands, by the
control plane's relay (liveScope.ts policyFor). The agent's own CDP connection is not limited.

The light check asserts the request contract without making a browser. The heavy check makes one
browser, opens example.com from the agent, and mints a drive link limited to https://example.com:
  - Platinum.getLiveInfo on the link names its rules;
  - the link's own Page.navigate to another origin is refused, to the allowed one goes;
  - a navigation the page starts (the agent sets location.href) to another origin is stopped in the
    browser: the tab stays on example.com and the link hears Platinum.navigationBlocked;
  - the agent's own Page.navigate goes anywhere;
  - once the link is closed, the page's own navigation goes again (nothing stays paused).
"""
import os
import time

from checks_browsers import _Cdp, browsers_on, failure_metric
from checks_browsers_restricted import _namespace_on
from core import Fail, check

ALLOWED = "https://example.com"
OTHER = "https://www.iana.org/help/example-domains"


@check("browsers.live_origins_contract", "browsers", kind="correctness", cost="light", serial=True)
def browsers_live_origins_contract(ctx):
    """allowed_origins is refused on a view link, without origins, off the public web or as a path."""
    with _namespace_on(ctx), failure_metric(ctx):
        nobody = "brw_01KX0000000000000000000000"
        path = f"/v1/browsers/{nobody}/live-url"
        bad = {
            "view link": ({"mode": "view", "allowed_origins": [ALLOWED]}, "a view link cannot navigate"),
            "subdomains alone": ({"mode": "drive", "allow_subdomains": True}, "needs allowed_origins"),
            "a path": ({"mode": "drive", "allowed_origins": [ALLOWED + "/login"]}, "is not an origin"),
            "loopback": ({"mode": "drive", "allowed_origins": ["http://127.0.0.1:9222"]}, "not on the public web"),
            "a public suffix": ({"mode": "drive", "allowed_origins": ["https://github.io"], "allow_subdomains": True}, "public suffix"),
            "data:": ({"mode": "control", "allowed_origins": ["data:text/html,x"]}, "not an http(s) origin"),
        }
        got = {}
        for name, (body, why) in bad.items():
            code, b, _ = ctx.req("POST", path, body, retry_503=False)
            got[name] = code
            if code != 400 or why not in str((b or {}).get("error")):
                raise Fail(f"{name}: POST {path} {body} -> {code}: {str(b)[:160]} (want 400 naming {why!r})")
        code, b, _ = ctx.req("POST", path, {"mode": "drive", "allowed_origins": [ALLOWED]}, retry_503=False)
        got["good body, unknown browser"] = code
        if code != 404:
            raise Fail(f"a good limited link for an unknown browser -> {code}: {str(b)[:160]} (want 404)")
        ctx.metric("contract", got)


def _create(ctx):
    ctx.reserve()
    end = time.monotonic() + 600
    while True:
        code, made, _ = ctx.req("POST", "/v1/browsers", {"name": f"giga-origins-{os.urandom(4).hex()}"}, timeout=240, retry_503=False)
        if code == 503 and isinstance(made, dict) and made.get("code") == "browser_template_unavailable" and time.monotonic() < end:
            time.sleep(15)
            continue
        break
    sid = made.get("sandbox_id") if isinstance(made, dict) else None
    if sid:
        ctx.adopt(sid)
    if code != 201 or not isinstance(made, dict) or made.get("status") != "running" or not sid:
        raise Fail(f"create -> {code}: {str(made.get('code') if isinstance(made, dict) else made)[:160]}")
    return made


def _href(agent, session):
    r = agent.call("Runtime.evaluate", {"expression": "location.href", "returnByValue": True}, session=session) or {}
    return (r.get("result") or {}).get("value")


def _settle(agent, session, want, s=10):
    """The tab's URL once it is `want` (or after s seconds: what it is then)."""
    end, href = time.monotonic() + s, None
    while time.monotonic() < end:
        href = _href(agent, session)
        if href == want:
            return href
        time.sleep(0.5)
    return href


@check("browsers.live_allowed_origins", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_live_allowed_origins(ctx):
    """A drive link limited to example.com: its own and the page's navigations elsewhere stop in the browser; the agent's go."""
    with browsers_on(ctx), failure_metric(ctx):
        made = _create(ctx)
        bid = made["id"]
        try:
            agent = _Cdp(made["cdp_url"])
            page = agent.call("Target.createTarget", {"url": ALLOWED + "/"})
            if not page:
                raise Fail("the agent's Target.createTarget got no answer")
            a = (agent.call("Target.attachToTarget", {"targetId": page["targetId"], "flatten": True}) or {}).get("sessionId")
            if _settle(agent, a, ALLOWED + "/", 20) != ALLOWED + "/":
                raise Fail(f"the agent's tab did not load {ALLOWED}: {_href(agent, a)!r}")

            code, link, _ = ctx.req("POST", f"/v1/browsers/{bid}/live-url", {"mode": "drive", "ttl_seconds": 600, "allowed_origins": [ALLOWED]})
            if code != 200 or not isinstance(link, dict) or link.get("origin_rules") != [ALLOWED]:
                raise Fail(f"live-url drive allowed_origins -> {code}: {str(link)[:200]}")
            v = _Cdp(link["cdp_url"])
            info = ((v.call("Platinum.getLiveInfo") or {}) or {})
            if info.get("origin_rules") != [ALLOWED]:
                raise Fail(f"Platinum.getLiveInfo on the link -> {str(info)[:200]}, wanted origin_rules [{ALLOWED}]")
            vs = (v.call("Target.attachToTarget", {"targetId": page["targetId"], "flatten": True}) or {}).get("sessionId")
            if not vs:
                raise Fail("the limited link could not attach to the allowed tab")

            # The link's own navigation: elsewhere refused, the allowed origin goes.
            off = v.call("Page.navigate", {"url": OTHER}, session=vs, error=True)
            if "allowed origins" not in str(((off or {}).get("error") or {}).get("message", "")):
                raise Fail(f"the link's Page.navigate to {OTHER} -> {str(off)[:200]}, wanted a refusal naming its allowed origins")
            on = v.call("Page.navigate", {"url": ALLOWED + "/?giga=1"}, session=vs, error=True)
            if not isinstance(on, dict) or on.get("error") or _settle(agent, a, ALLOWED + "/?giga=1") != ALLOWED + "/?giga=1":
                raise Fail(f"the link's Page.navigate to its allowed origin -> {str(on)[:200]}, tab on {_href(agent, a)!r}")

            # A navigation the page starts: stopped in the browser while the link is connected.
            v.events.clear()
            agent.call("Runtime.evaluate", {"expression": f"location.href = {OTHER!r}; 1", "returnByValue": True}, session=a)
            time.sleep(4)
            v.call("Browser.getVersion", timeout=5)   # reads the link's events meanwhile
            stayed = _href(agent, a)
            told = [e for e in v.events if e.get("method") == "Platinum.navigationBlocked"]
            ctx.metric("page_navigation_while_limited", {"tab": stayed, "link_told": len(told)})
            if stayed != ALLOWED + "/?giga=1" or not told:
                raise Fail(f"a page-started navigation to {OTHER} while the link was connected: tab on {stayed!r}, "
                           f"Platinum.navigationBlocked {len(told)}x")

            # The agent is not limited.
            agent.call("Page.navigate", {"url": OTHER}, session=a)
            went = _settle(agent, a, OTHER, 20)
            ctx.metric("agent_navigation_while_limited", went)
            if went != OTHER:
                raise Fail(f"the agent's own Page.navigate to {OTHER} while the link was connected: tab on {went!r}")

            # Once the link is gone, nothing stays paused.
            v.close()
            agent.call("Page.navigate", {"url": ALLOWED + "/"}, session=a)
            _settle(agent, a, ALLOWED + "/", 20)
            time.sleep(1)
            agent.call("Runtime.evaluate", {"expression": f"location.href = {OTHER!r}; 1", "returnByValue": True}, session=a)
            after = _settle(agent, a, OTHER, 20)
            ctx.metric("page_navigation_after_link_closed", after)
            if after != OTHER:
                raise Fail(f"after the limited link closed, a page-started navigation to {OTHER}: tab on {after!r}")
        finally:
            code, b, _ = ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)
        if code != 200:
            raise Fail(f"delete -> {code}: {str(b)[:160]}")
