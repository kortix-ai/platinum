"""Browsers: a CDP client's Runtime domain, hidden from the page unless the browser asked for console events.

Playwright and Puppeteer enable the Runtime domain on every page, and Chromium then serializes every
console call for them, which a page times: on Dev, 20 console.debug calls of a 200k-element array took
547-566 ms with either client attached and 1 ms with none, and Fingerprint's demo said "Developer
Tools: yes". The guest's CDP proxy (apps/api/src/browsers/guest/cdp-proxy.cjs part 4) now answers a
client's Runtime.enable itself and reports the page's execution contexts. The heavy check creates a
browser as a customer does, enables Runtime on a page over its CDP URL as those clients do, and
asserts that the page's console costs what it costs with no client, that the reported main world is
the page's own (it sees the page's globals) and that no console message arrives; then the same with
`console_events: true`, where the client hears the page's console call. Both browsers are deleted.
"""
import os
import time
import urllib.parse

from checks_browsers import _Cdp, _resolves, browsers_on, failure_metric
from core import Fail, Skip, check

# The page: a global the main world has, and a console call made as it loads.
PAGE = "data:text/html," + urllib.parse.quote(
    "<title>giga-console</title><script>window.giga = 42; console.log('giga console ' + window.giga)</script>")
# The console cost a page times (with a client's Runtime on, Chromium serializes every argument).
PROBE = ("(() => { const big = Array.from({ length: 200000 }, (_, i) => ({ i, s: 'x' + i }));"
         " const t0 = performance.now(); for (let i = 0; i < 20; i++) console.debug(big); return performance.now() - t0; })()")
# No client: about 1 ms on Dev; with Runtime reaching Chromium: 500-1000 ms.
HIDDEN_MAX_MS = 100
# The guest proxy that hides Runtime.enable carries this name (kept by the minifier: a string).
_HIDES = "grep -c Runtime.executionContextsCleared /run/pt-browser/cdp-proxy.js 2>/dev/null; true"


def _create(ctx, extra):
    """A running browser with these create options, its sandbox adopted at once: the create's answer."""
    ctx.reserve()
    code, made, _ = ctx.req("POST", "/v1/browsers", {"name": f"giga-console-{os.urandom(4).hex()}", **extra},
                            timeout=240, retry_503=False)
    if code == 503 and isinstance(made, dict) and made.get("code") == "browser_template_unavailable":
        raise Skip("the browser template is not built on this target")
    sid = made.get("sandbox_id") if isinstance(made, dict) else None
    if sid:
        ctx.adopt(sid)
    if code != 201 or not isinstance(made, dict) or made.get("status") != "running" or not sid:
        raise Fail(f"create {extra} -> {code}: {str(made.get('code') if isinstance(made, dict) else made)[:160]}")
    return made


def _page_with_runtime(ctx, made):
    """A tab on PAGE with the Runtime domain enabled as Playwright does: (cdp, session, main world id, probe ms)."""
    url = made.get("cdp_url") or ""
    if not url.startswith(("wss://", "ws://")):
        raise Fail(f"create returned cdp_url={url[:24]!r}")
    if not _resolves(url):
        raise Skip("the browser's preview host does not resolve from this runner")
    cdp = _Cdp(url)
    tid = (cdp.call("Target.createTarget", {"url": "about:blank"}) or {}).get("targetId")
    ses = tid and (cdp.call("Target.attachToTarget", {"targetId": tid, "flatten": True}) or {}).get("sessionId")
    if not ses:
        raise Fail("could not open and attach a tab")
    cdp.call("Page.enable", session=ses)
    if cdp.call("Runtime.enable", session=ses) is None:
        raise Fail("Runtime.enable got no answer")
    seen = len(cdp.events)
    cdp.call("Page.navigate", {"url": PAGE}, session=ses)
    main = None
    end = time.monotonic() + 30
    while main is None and time.monotonic() < end:
        for e in cdp.events[seen:]:
            c = (e.get("params") or {}).get("context") or {}
            if e.get("method") == "Runtime.executionContextCreated" and e.get("sessionId") == ses \
                    and (c.get("auxData") or {}).get("isDefault") and (c.get("auxData") or {}).get("frameId") == tid:
                main = c.get("id")
        if main is None:
            cdp.call("Runtime.evaluate", {"expression": "1"}, session=ses, timeout=2)  # reads events meanwhile
    if main is None:
        raise Fail("no main-world execution context was reported after the navigation")
    r = cdp.call("Runtime.evaluate", {"expression": "window.giga", "contextId": main, "returnByValue": True}, session=ses)
    if (r or {}).get("result", {}).get("value") != 42:
        raise Fail(f"the reported main world is not the page's (window.giga -> {str(r)[:120]})")
    ms = (cdp.call("Runtime.evaluate", {"expression": PROBE, "contextId": main, "returnByValue": True}, session=ses,
                   timeout=60) or {}).get("result", {}).get("value")
    if not isinstance(ms, (int, float)):
        raise Fail("the console probe got no answer")
    return cdp, ses, main, ms


def _logged(cdp, ses):
    cdp.call("Runtime.evaluate", {"expression": "1"}, session=ses, timeout=5)
    return [e for e in cdp.events if e.get("method") == "Runtime.consoleAPICalled" and e.get("sessionId") == ses]


@check("browsers.console_events", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_console_events(ctx):
    """A client that enables Runtime costs the page nothing on console calls and hears none of them by
    default; with console_events: true it hears the page's console call."""
    with browsers_on(ctx), failure_metric(ctx):
        made = []
        try:
            made.append(_create(ctx, {}))
            if ctx.exec(made[0]["sandbox_id"], _HIDES)[0].strip() in ("", "0"):
                raise Skip("the browser runs a template from before Runtime.enable was hidden (the current one is building)")
            if made[0].get("console_events") is not False:
                raise Fail(f"the create's answer says console_events={made[0].get('console_events')!r}, want false")
            cdp, ses, _, ms = _page_with_runtime(ctx, made[0])
            ctx.metric("console_probe_hidden_ms", round(ms, 1))
            if ms > HIDDEN_MAX_MS:
                raise Fail(f"20 console.debug calls of a 200k-element array took {ms:.0f} ms with a client's Runtime on, "
                           f"want under {HIDDEN_MAX_MS} ms (as with no client)")
            if _logged(cdp, ses):
                raise Fail("a console message reached the client of a browser created without console_events")
            cdp.close()

            made.append(_create(ctx, {"console_events": True}))
            if made[1].get("console_events") is not True:
                raise Fail(f"the create's answer says console_events={made[1].get('console_events')!r}, want true")
            cdp, ses, _, ms = _page_with_runtime(ctx, made[1])
            ctx.metric("console_probe_console_events_ms", round(ms, 1))
            texts = [str(((e.get("params") or {}).get("args") or [{}])[0].get("value")) for e in _logged(cdp, ses)]
            if "giga console 42" not in texts:
                raise Fail(f"with console_events the page's console call did not reach the client (got {texts[:4]})")
            cdp.close()
        finally:
            for m in made:
                code, b, _ = ctx.req("DELETE", f"/v1/browsers/{m['id']}", timeout=120)
                if code not in (200, 404):
                    raise Fail(f"delete -> {code}: {str(b)[:160]}")
