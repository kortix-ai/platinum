"""Chromium's back/forward cache (flags.browser_bfcache, org override `browserBackForwardCache`; image.ts BFCACHE_ENV,
its list step): a browser of a granted org starts Chromium without --disable-back-forward-cache, and a back to a page
restores that page from memory, through the guest's CDP proxy; without the grant, Chromium keeps the switch and a back
loads the page again.

browsers.bfcache grants `browserBackForwardCache` to its own org with the target's operator credential (Skip without
one), waits for the config to reach the control plane, and then, in a fresh browser:
  - the browser process's own command line (read in the guest) has no --disable-back-forward-cache;
  - over CDP (the proxy's client path): https://example.com/ marks its window, a navigation to another URL of the site,
    then history.back(): the page is the first one again, its mark kept (the same document, restored), its navigation
    entry still "navigate", Chromium told a BackForwardCacheRestore, and navigator.webdriver still false;
then, with the grant put back, a fresh browser: the switch is there and the back loads the page again (no mark).
Each browser is deleted and the grant is put back as it was.
"""
import json
import time

from core import Fail, check
from checks_browsers import _Cdp, browsers_on, failure_metric
from checks_browsers_camouflage import wave3_granted

SETTLE_S = 60  # app_config refreshes every 20 s on every control-plane node (config.ts REFRESH_MS)
SWITCH = "--disable-back-forward-cache"  # image.ts BFCACHE_OFF_SWITCH
GRANT = "browserBackForwardCache"
FIRST, SECOND = "https://example.com/", "https://example.com/?giga-bfcache"
# The browser process's own command line, one switch a line (a child's has --type= somewhere: its argv is one string).
GUEST = ("for d in /proc/[0-9]*; do n=; read -r n <$d/comm 2>/dev/null; case $n in chrom*) "
         "c=$(tr '\\0' '\\n' <$d/cmdline 2>/dev/null); printf '%s\\n' \"$c\" | grep -q -- '--type=' && continue; "
         "printf '%s\\n' \"$c\" | grep -x -- '--disable-back-forward-cache'; echo main;; esac; done")
READ = ("JSON.stringify({url: location.href, mark: window.__gigaBf || null, ready: document.readyState, "
        "nav: (performance.getEntriesByType('navigation')[0] || {}).type || null, webdriver: navigator.webdriver})")


def switch_verdict(label, want_on, out):
    """None when the browser process runs as it must: without the switch when the cache is on, with it when off."""
    if "main" not in out.split():
        return f"{label}: no Chromium browser process in the guest"
    has = SWITCH in out.split()
    if want_on and has:
        return f"{label}: Chromium runs with {SWITCH}"
    if not want_on and not has:
        return f"{label}: Chromium runs without {SWITCH}"
    return None


def back_verdict(label, want_on, after, restored_events):
    """None when the back landed on the first page and was (or, off, was not) a restore from the cache."""
    if not isinstance(after, dict) or after.get("url") != FIRST or after.get("ready") != "complete":
        return f"{label}: after history.back() the page read {after}"
    if after.get("webdriver") is not False:
        return f"{label}: after the back, navigator.webdriver is {after.get('webdriver')!r}"
    kept = after.get("mark") == "kept" and after.get("nav") == "navigate" and restored_events > 0
    if want_on and not kept:
        return f"{label}: the back was not a restore from the cache ({after}, {restored_events} BackForwardCacheRestore)"
    if not want_on and (after.get("mark") is not None or restored_events):
        return f"{label}: the back restored the page with the cache off ({after}, {restored_events} BackForwardCacheRestore)"
    return None


def _read(cdp, ses, want_url, timeout=30):
    end = time.monotonic() + timeout
    r = None
    while time.monotonic() < end:
        ans = cdp.call("Runtime.evaluate", {"expression": READ, "returnByValue": True}, session=ses, timeout=10) or {}
        v = (ans.get("result") or {}).get("value")
        if isinstance(v, str):
            r = json.loads(v)
            if r.get("url") == want_url and r.get("ready") == "complete":
                return r
        time.sleep(0.25)
    return r


def _back(cdp_url):
    """(what the first page reads after history.back(), how many main-frame BackForwardCacheRestore Chromium sent)."""
    cdp = _Cdp(cdp_url)
    try:
        tid = (cdp.call("Target.createTarget", {"url": "about:blank"}) or {}).get("targetId")
        ses = tid and (cdp.call("Target.attachToTarget", {"targetId": tid, "flatten": True}) or {}).get("sessionId")
        if not ses:
            raise Fail("could not open and attach a tab")
        cdp.call("Page.enable", session=ses)
        cdp.call("Page.navigate", {"url": FIRST}, session=ses, timeout=30)
        if not _read(cdp, ses, FIRST):
            raise Fail(f"{FIRST} did not load")
        cdp.call("Runtime.evaluate", {"expression": "window.__gigaBf = 'kept'"}, session=ses)
        cdp.call("Page.navigate", {"url": SECOND}, session=ses, timeout=30)
        if not _read(cdp, ses, SECOND):
            raise Fail(f"{SECOND} did not load")
        cdp.events.clear()
        cdp.call("Runtime.evaluate", {"expression": "history.back()"}, session=ses)
        after = _read(cdp, ses, FIRST)
        restored = sum(1 for e in cdp.events if e.get("method") == "Page.frameNavigated" and e.get("sessionId") == ses
                       and not (e.get("params") or {}).get("frame", {}).get("parentId")
                       and (e.get("params") or {}).get("type") == "BackForwardCacheRestore")
        return after, restored
    finally:
        cdp.close()


def _browser(ctx, label, want_on):
    code, b, _ = ctx.req("POST", "/v1/browsers", {"name": f"giga-bfcache-{label}"}, timeout=240, retry_503=False)
    if code != 201 or not isinstance(b, dict) or b.get("status") != "running":
        raise Fail(f"{label} browser create -> {code}: {str(b)[:200]}")
    try:
        bad = switch_verdict(label, want_on, ctx.exec(b["sandbox_id"], GUEST, check_rc=False)[0])
        if bad:
            raise Fail(bad)
        after, restored = _back(b["cdp_url"])
        bad = back_verdict(label, want_on, after, restored)
        if bad:
            raise Fail(bad)
        return {"browser": label, "bfcache": want_on, "restored": restored}
    finally:
        ctx.req("DELETE", f"/v1/browsers/{b['id']}", timeout=120)


@check("browsers.bfcache", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_bfcache(ctx):
    """A browser of an org granted browserBackForwardCache restores a page from Chromium's back/forward cache on a back,
    through the guest's CDP proxy; without the grant, Chromium keeps the cache off and a back loads the page again."""
    with browsers_on(ctx), failure_metric(ctx):
        seen = []
        with wave3_granted(ctx, GRANT):
            time.sleep(SETTLE_S)
            seen.append(_browser(ctx, "on", True))
        time.sleep(SETTLE_S)
        seen.append(_browser(ctx, "off", False))
        ctx.metric("bfcache", seen)
