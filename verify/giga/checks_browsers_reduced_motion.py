"""Reduced motion (flags.browser_reduced_motion, org override `browserReducedMotion`): a browser created with it runs its
CDP proxy with PT_BROWSER_REDUCED_MOTION=1, and every page reads prefers-reduced-motion: reduce (guest/cdp-proxy.cjs part
11), so a page whose CSS honours it runs no endless animation: on Dev, Wikipedia's pulsating dot kept an idle 2 vCPU
browser's Chromium at 14.5% of a vCPU (2.65% with it). Chromium keeps one value of the feature per page, the last any
session set, and clears a session's own when it goes; Playwright sets no-preference on every page it attaches to. So
the proxy's own session sets it and a client's value of it never reaches Chromium.

browsers.reduced_motion turns the org's `browserReducedMotion` override on with the target's operator credential
(without one it checks whatever the org has), creates a browser, reads the CDP proxy's environment, and opens a page
with an endless animation under `@media (prefers-reduced-motion: no-preference)` on a connection that first sends
Playwright's own Emulation.setEmulatedMedia (prefers-reduced-motion: no-preference); then reads the same tab again
from a second connection after the first has gone. On: both reads say reduce, with no animation running. Off: the first
says no-preference, with the animation running. The override is put back as it was.
"""
import time
import urllib.parse

from core import Fail, Skip, check
from checks_browsers import _Cdp, _PROXY_PID, browsers_on, failure_metric
from checks_browsers_action_speed import _operator_key, _patch

SETTLE_S = 60  # app_config refreshes every 20 s on every control-plane node (config.ts REFRESH_MS)
ENV = "PT_BROWSER_REDUCED_MOTION=1"
# A live image's proxy keeps its builder's env and reads the create's setting from the release's live-opts.
LIVE_OPTS = "/run/pt-browser/live-opts"
GRANT = "browserReducedMotion"
# An endless animation only where the page may move (as Wikipedia's dot is written).
PAGE = "data:text/html," + urllib.parse.quote(
    "<!doctype html><title>pt motion</title><style>@keyframes pt-pulse{from{opacity:1}to{opacity:.2}}"
    "@media (prefers-reduced-motion: no-preference){#d{animation:pt-pulse 1s infinite alternate}}</style>"
    "<div id=d style='width:20px;height:20px;background:#36c'></div>")
READ = ("({reduce: matchMedia('(prefers-reduced-motion: reduce)').matches,"
        " running: document.getAnimations().filter((a) => a.playState === 'running').length})")
# What Playwright sends to every page it attaches to (its connectOverCDP without noDefaults).
PLAYWRIGHT_MEDIA = {"media": "", "features": [
    {"name": "prefers-color-scheme", "value": "light"}, {"name": "prefers-reduced-motion", "value": "no-preference"},
    {"name": "forced-colors", "value": "none"}, {"name": "prefers-contrast", "value": "no-preference"}]}


def verdict(on, first, again):
    """What is wrong with the page's reads (first: on Playwright's connection; again: on a second connection after the
    first went) for a browser with reduced motion `on`, or None."""
    if not isinstance(first, dict):
        return f"the page gave no reads ({first!r})"
    if on:
        if not isinstance(again, dict):
            return f"the page gave no reads on the second connection ({again!r})"
        if first != {"reduce": True, "running": 0}:
            return f"with reduced motion, after Playwright's own emulateMedia the page read {first}, want reduce and no animation"
        if again != {"reduce": True, "running": 0}:
            return f"with reduced motion, after Playwright's connection went the page read {again}, want reduce and no animation"
        return None
    if first != {"reduce": False, "running": 1}:
        return f"without reduced motion the page read {first}, want no-preference and its animation running"
    return None


def _read(cdp, ses):
    """The page's READ, once its document answers (a tab just made may not have one yet)."""
    for _ in range(20):
        v = ((cdp.call("Runtime.evaluate", {"expression": READ, "returnByValue": True}, session=ses) or {}).get("result") or {}).get("value")
        if isinstance(v, dict):
            return v
        time.sleep(0.25)
    return None


def reads(cdp_url):
    """PAGE in a new tab: its reads on a connection that sent Playwright's emulateMedia first, then on a second
    connection after the first is gone."""
    cdp = _Cdp(cdp_url, timeout=60)
    tid = None
    try:
        tid = (cdp.call("Target.createTarget", {"url": PAGE}) or {}).get("targetId")
        ses = tid and (cdp.call("Target.attachToTarget", {"targetId": tid, "flatten": True}) or {}).get("sessionId")
        if not ses:
            raise Fail("could not open and attach a tab")
        cdp.call("Emulation.setEmulatedMedia", PLAYWRIGHT_MEDIA, session=ses)
        time.sleep(0.5)
        first = _read(cdp, ses)
    finally:
        cdp.close()
    time.sleep(1)
    cdp = _Cdp(cdp_url, timeout=60)
    try:
        ses = (cdp.call("Target.attachToTarget", {"targetId": tid, "flatten": True}) or {}).get("sessionId")
        again = ses and _read(cdp, ses)
        cdp.call("Target.closeTarget", {"targetId": tid}, timeout=10)
        return first, again
    finally:
        cdp.close()


def _browser(ctx, want=None):
    """Create a browser and check its page's reads against what its CDP proxy runs with (and that against `want`)."""
    code, b, _ = ctx.req("POST", "/v1/browsers", {"name": "giga-reduced-motion"}, timeout=240, retry_503=False)
    if code == 503 and isinstance(b, dict) and b.get("code") == "browser_template_unavailable":
        raise Skip("the browser template is not built on this target")
    if code != 201 or not isinstance(b, dict) or b.get("status") != "running":
        raise Fail(f"browser create -> {code}: {str(b)[:200]}")
    try:
        ctx.adopt(b["sandbox_id"])
        pids = ctx.exec(b["sandbox_id"], _PROXY_PID, check_rc=False)[0].split()
        if not pids:
            raise Fail("no CDP proxy process in the guest")
        env = ctx.exec(b["sandbox_id"], f"{{ tr '\\0' '\\n' </proc/{pids[0]}/environ; cat {LIVE_OPTS} 2>/dev/null; }} | grep -x -m1 '{ENV}'; true",
                       check_rc=False)[0].strip()
        on = env == ENV
        if want is not None and on != want:
            raise Fail(f"the CDP proxy's environment and live-opts {'lack' if want else 'have'} {ENV}")
        first, again = reads(b["cdp_url"])
        bad = verdict(on, first, again)
        if bad:
            raise Fail(bad)
        return {"on": on, "first": first, "again": again}
    finally:
        ctx.req("DELETE", f"/v1/browsers/{b['id']}", timeout=120)


@check("browsers.reduced_motion", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_reduced_motion(ctx):
    """An org with reduced motion: its browser's pages read prefers-reduced-motion: reduce and run no endless animation,
    after Playwright's own emulateMedia and after its connection has gone."""
    with browsers_on(ctx), failure_metric(ctx):
        ctx.reserve()
        admin = _operator_key(ctx)
        code, me, _ = ctx.req("GET", "/v1/auth/me", retry_503=False)
        org = (me or {}).get("orgId") if code == 200 and isinstance(me, dict) else None
        if not org:
            raise Fail(f"GET /v1/auth/me -> {code}: {str(me)[:160]}")
        if not admin:
            ctx.metric("reduced_motion", _browser(ctx))
            ctx.note("no operator credential: checked the org's current setting only")
            return
        old = None
        try:
            old = _patch(ctx, admin, org, {"set": {GRANT: True}}).get("old") or {}
            time.sleep(SETTLE_S)
            ctx.metric("reduced_motion", _browser(ctx, want=True))
        finally:
            if isinstance(old, dict):
                _patch(ctx, admin, org, {"set": {GRANT: old[GRANT]}} if isinstance(old.get(GRANT), bool) else {"unset": [GRANT]})
