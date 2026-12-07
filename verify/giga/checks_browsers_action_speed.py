"""Browser action speed (flags.browser_action_speed, org override `browserActionSpeed`): a browser created
with it runs its CDP proxy with PT_BROWSER_ACTION_SPEED=1, and a client's PNG Page.captureScreenshot that
names no optimizeForSpeed is encoded with Chromium's fast setting (guest/cdp-proxy.cjs part 8): the bytes
of a capture that asks for optimizeForSpeed itself, the pixels of the default encoder's. A capture that
names optimizeForSpeed false keeps the default encoder. On a restricted browser the answer comes through
the filter as it came (cdp-filter.cjs answerPassesAsIs).

browsers.action_speed turns the org's `browserActionSpeed` override on with the target's operator
credential (without one it checks whatever the org has, either way), creates a full and a restricted
browser on the managed proxy, and on each: reads the CDP proxy's environment, draws a fixed page (a seeded
pattern on a canvas, and text) and captures it three ways (plain, optimizeForSpeed true, false). On: the
plain capture is the fast one byte for byte and not the default one, and the page decodes the plain and
the default capture to the same RGBA. Off: the plain capture is the default one. The override is put
back as it was.
"""
import base64
import os
import time
import urllib.parse

from core import Fail, Skip, check
from checks_browsers import _Cdp, _PROXY_PID, browsers_on, failure_metric

SETTLE_S = 60  # app_config refreshes every 20 s on every control-plane node (config.ts REFRESH_MS)
REFUSED = ((400, "residential_proxy_unavailable"), (402, "residential_proxy_requires_payment"))
ENV = "PT_BROWSER_ACTION_SPEED=1"

# A fixed picture: a canvas over the viewport with a seeded pattern (16 colours in 4x4 cells: the
# encoders' settings show in the bytes) and a line of text. Nothing on it moves.
DRAW = r"""(() => {
  document.open(); document.write('<!doctype html><body style="margin:0;background:#fff"><canvas id=c></canvas>'
    + '<p style="position:absolute;left:24px;top:24px;font:28px sans-serif;margin:0">pt action speed 0123456789</p>'); document.close();
  const c = document.getElementById('c'), w = c.width = innerWidth, h = c.height = innerHeight, g = c.getContext('2d');
  let s = 12345;
  for (let y = 0; y < h; y += 4) for (let x = 0; x < w; x += 4) {
    s = (s * 1103515245 + 12345) >>> 0;
    g.fillStyle = 'hsl(' + ((s >>> 20) % 16) * 22 + ',60%,' + (40 + ((s >>> 8) % 4) * 10) + '%)';
    g.fillRect(x, y, 4, 4);
  }
  return new Promise((r) => requestAnimationFrame(() => setTimeout(() => r(w + 'x' + h), 0)));
})()"""

# In the page: how many RGBA bytes differ between two base64 PNGs (-1: other sizes).
DIFF = r"""(async (a, b) => {
  const px = async (d) => {
    const bm = await createImageBitmap(new Blob([Uint8Array.from(atob(d), (ch) => ch.charCodeAt(0))], { type: 'image/png' }));
    const cv = new OffscreenCanvas(bm.width, bm.height), g = cv.getContext('2d');
    g.drawImage(bm, 0, 0);
    return { w: bm.width, h: bm.height, p: g.getImageData(0, 0, bm.width, bm.height).data };
  };
  const x = await px(a), y = await px(b);
  if (x.w !== y.w || x.h !== y.h) return -1;
  let n = 0;
  for (let i = 0; i < x.p.length; i++) if (x.p[i] !== y.p[i]) n++;
  return n;
})"""


def verdict(on, plain, fast, slow, rgba_diff):
    """What is wrong with three captures of the fixed page (base64 PNGs) for a browser with action speed
    `on`, or None. rgba_diff: the RGBA bytes that differ between the plain and the default capture."""
    if not (plain and fast and slow):
        return "a capture came back empty"
    if fast == slow:
        return "Chromium encoded optimizeForSpeed true and false to the same bytes: the page shows no difference"
    if on:
        if plain != fast:
            return (f"a plain PNG capture is not the fast one ({len(base64.b64decode(plain))} bytes; fast "
                    f"{len(base64.b64decode(fast))}, default {len(base64.b64decode(slow))})")
        if rgba_diff != 0:
            return f"the fast and the default capture decode to different pixels ({rgba_diff} RGBA bytes differ)"
        return None
    if plain != slow:
        return "without action speed a plain PNG capture is not the default encoder's"
    return None


def shots(cdp_url):
    """The fixed page captured plain, fast and default, and the RGBA bytes plain and default differ by."""
    cdp = _Cdp(cdp_url, timeout=60)
    try:
        tid = (cdp.call("Target.createTarget", {"url": "about:blank"}) or {}).get("targetId")
        ses = tid and (cdp.call("Target.attachToTarget", {"targetId": tid, "flatten": True}) or {}).get("sessionId")
        if not ses:
            raise Fail("could not open and attach a tab")
        try:
            size = ((cdp.call("Runtime.evaluate", {"expression": DRAW, "awaitPromise": True, "returnByValue": True},
                              session=ses, timeout=30) or {}).get("result") or {}).get("value")
            if not size:
                raise Fail("the fixed page was not drawn")
            got = {}
            for name, params in (("plain", {}), ("fast", {"optimizeForSpeed": True}), ("slow", {"optimizeForSpeed": False})):
                r = cdp.call("Page.captureScreenshot", params, session=ses, timeout=60, error=True) or {}
                if "error" in r:
                    raise Fail(f"Page.captureScreenshot {params} -> {str(r['error'])[:160]}")
                got[name] = r.get("data")
            d = ((cdp.call("Runtime.evaluate", {"expression": f"{DIFF}({got['plain']!r}, {got['slow']!r})",
                                                "awaitPromise": True, "returnByValue": True},
                           session=ses, timeout=60) or {}).get("result") or {}).get("value")
            return {"size": size, **got, "rgba_diff": d}
        finally:
            cdp.call("Target.closeTarget", {"targetId": tid}, timeout=10)
    finally:
        cdp.close()


def _operator_key(ctx):
    p = ctx.t.meta.get("admin_key_file")
    if not p or not os.path.exists(os.path.expanduser(p)):
        return None
    return open(os.path.expanduser(p)).read().strip() or None


def _patch(ctx, admin, org, body):
    code, b, _ = ctx.req("PATCH", f"/internal/admin/org-overrides/{org}", body, retry_503=False,
                         headers={"Authorization": f"Bearer {admin}"})
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"PATCH /internal/admin/org-overrides/{org} {body} -> {code}: {str(b)[:200]}")
    return b


def _browser(ctx, cdp_access, want=None):
    """Create a managed-proxy browser and check its captures against what its CDP proxy runs with
    (and that against `want` when given); None when the target refuses managed proxies."""
    code, b, _ = ctx.req("POST", "/v1/browsers", {"name": "giga-action-speed", "cdp_access": cdp_access,
                                                  "proxy": {"type": "managed", "country": "US"}},
                         timeout=240, retry_503=False)
    if (code, (b or {}).get("code")) in REFUSED:
        return None
    if code != 201 or not isinstance(b, dict) or b.get("status") != "running":
        raise Fail(f"{cdp_access} managed browser create -> {code}: {str(b)[:200]}")
    try:
        pids = ctx.exec(b["sandbox_id"], _PROXY_PID, check_rc=False)[0].split()
        if not pids:
            raise Fail(f"{cdp_access}: no CDP proxy process in the guest")
        env = ctx.exec(b["sandbox_id"], f"tr '\\0' '\\n' </proc/{pids[0]}/environ | grep -x '{ENV}'; true", check_rc=False)[0].strip()
        on = env == ENV
        if want is not None and on != want:
            raise Fail(f"{cdp_access}: the CDP proxy's environment {'lacks' if want else 'has'} {ENV}")
        s = shots(b["cdp_url"])
        bad = verdict(on, s["plain"], s["fast"], s["slow"], s["rgba_diff"])
        if bad:
            raise Fail(f"{cdp_access}: {bad}")
        n = lambda k: len(base64.b64decode(s[k]))
        return {"cdp_access": cdp_access, "on": on, "page": s["size"], "plain_bytes": n("plain"), "fast_bytes": n("fast"),
                "default_bytes": n("slow"), "rgba_diff": s["rgba_diff"]}
    finally:
        ctx.req("DELETE", f"/v1/browsers/{b['id']}", timeout=120)


@check("browsers.action_speed", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_action_speed(ctx):
    """A full and a restricted browser of an org with action speed: the proxy has the flag, a plain PNG capture
    is the fast encoder's bytes with the default encoder's pixels, and a capture that names optimizeForSpeed keeps it."""
    with browsers_on(ctx), failure_metric(ctx):
        admin = _operator_key(ctx)
        code, me, _ = ctx.req("GET", "/v1/auth/me", retry_503=False)
        org = (me or {}).get("orgId") if code == 200 and isinstance(me, dict) else None
        if not org:
            raise Fail(f"GET /v1/auth/me -> {code}: {str(me)[:160]}")
        if not admin:
            # No operator credential: each browser against what its own proxy runs with.
            seen = []
            for access in ("full", "restricted"):
                r = _browser(ctx, access)
                if r is None:
                    raise Skip("managed proxies are refused on this target")
                seen.append(r)
            ctx.metric("action_speed", seen)
            ctx.note("no operator credential: checked the org's current setting only")
            return
        old = None
        try:
            old = _patch(ctx, admin, org, {"set": {"browserActionSpeed": True}}).get("old") or {}
            time.sleep(SETTLE_S)
            seen = []
            for access in ("full", "restricted"):
                r = _browser(ctx, access, want=True)
                if r is None:
                    raise Skip("managed proxies are refused on this target")
                seen.append(r)
            ctx.metric("action_speed", seen)
        finally:
            if isinstance(old, dict):
                if isinstance(old.get("browserActionSpeed"), bool):
                    _patch(ctx, admin, org, {"set": {"browserActionSpeed": old["browserActionSpeed"]}})
                else:
                    _patch(ctx, admin, org, {"unset": ["browserActionSpeed"]})


# A page whose main thread stays busy for a while after its commit, in 40 ms tasks: what a page still loading
# does to every CDP read that runs on that thread (cdp-proxy.cjs readFrame).
BUSY_PAGE = "data:text/html," + urllib.parse.quote(
    "<!doctype html><title>pt contexts</title><h1 id=h>pt contexts</h1><script>"
    "const t0 = Date.now(); (function spin() { const e = Date.now() + 40; while (Date.now() < e); "
    "if (Date.now() - t0 < 1500) setTimeout(spin, 0); })();</script>")
WORLD = "giga_util"


def contexts_order(cdp_url):
    """Runtime on through the proxy (which answers it, part 4) with a named world for every new document (a
    client's utility world), then a navigation to BUSY_PAGE: the new document's contexts as the client hears of
    them, [name, isDefault, ms after Page.navigate was sent (to one CDP round trip: an event is timed by the
    answer it came with)], and whether each runs code there."""
    cdp = _Cdp(cdp_url, timeout=60)
    try:
        tid = (cdp.call("Target.createTarget", {"url": "about:blank"}) or {}).get("targetId")
        ses = tid and (cdp.call("Target.attachToTarget", {"targetId": tid, "flatten": True}) or {}).get("sessionId")
        if not ses:
            raise Fail("could not open and attach a tab")
        try:
            for method, params in (("Page.enable", {}), ("Page.addScriptToEvaluateOnNewDocument", {"source": "", "worldName": WORLD}),
                                   ("Runtime.enable", {})):
                if cdp.call(method, params, session=ses, timeout=30) is None:
                    raise Fail(f"{method} got no answer")
            # From before the navigation is sent: the proxy may tell a context before Chromium answers it.
            t0, seen, told = time.monotonic(), len(cdp.events), []
            nav = cdp.call("Page.navigate", {"url": BUSY_PAGE}, session=ses, timeout=30) or {}
            if not nav.get("frameId"):
                raise Fail(f"Page.navigate -> {nav}")
            while time.monotonic() - t0 < 10 and len([c for c in told if c[0] in ("", WORLD)]) < 2:
                cdp.call("Browser.getVersion", timeout=10)
                now = round((time.monotonic() - t0) * 1000)
                for e in cdp.events[seen:]:
                    if e.get("sessionId") != ses:
                        continue
                    # A document before BUSY_PAGE's (the tab's about:blank committing late): the proxy clears
                    # the frame's contexts before each new top-level document, so only those told after count.
                    if e.get("method") == "Runtime.executionContextsCleared":
                        told = []
                        continue
                    p = (e.get("params") or {}).get("context") or {}
                    aux = p.get("auxData") or {}
                    if e.get("method") == "Runtime.executionContextCreated" and aux.get("frameId") == nav.get("frameId"):
                        told.append([p.get("name"), bool(aux.get("isDefault")), now, p.get("id")])
                seen = len(cdp.events)
                time.sleep(0.005)
            runs = {}
            for name, _, _, cid in told:
                r = cdp.call("Runtime.evaluate", {"expression": "document.getElementById('h') && document.title", "contextId": cid,
                                                  "returnByValue": True}, session=ses, timeout=30) or {}
                runs[name or "main"] = (r.get("result") or {}).get("value")
            return {"told": [t[:3] for t in told], "runs": runs}
        finally:
            cdp.call("Target.closeTarget", {"targetId": tid}, timeout=10)
    finally:
        cdp.close()


def contexts_verdict(on, got):
    """What is wrong with the contexts a client heard of (contexts_order) for a proxy with action speed `on`, or None."""
    told = got["told"]
    names = [t[0] for t in told]
    if sorted(names) != sorted(["", WORLD]) or [t[1] for t in told if t[0] == ""] != [True]:
        return f"want the new document's main world and {WORLD} told once each, got {told}"
    if any(got["runs"].get(k) != "pt contexts" for k in ("main", WORLD)):
        return f"a context told does not run code in the new document: {got['runs']}"
    want = [WORLD, ""] if on else ["", WORLD]
    if names != want:
        return f"{'with' if on else 'without'} action speed the client hears of {names}, want {want}"
    return None


# A live image's proxy keeps its builder's env and reads the create's setting from the release's live-opts
# (cdp-proxy.cjs liveOpts, image.ts LIVE_SH): either names it.
LIVE_OPTS = "/run/pt-browser/live-opts"


def _contexts_browser(ctx, want=None):
    code, b, _ = ctx.req("POST", "/v1/browsers", {"name": "giga-action-speed-contexts"}, timeout=240, retry_503=False)
    if code != 201 or not isinstance(b, dict):
        raise Fail(f"browser create -> {code}: {str(b)[:200]}")
    try:
        if b.get("status") != "running":
            raise Fail(f"browser create -> {code}, status {b.get('status')!r}: {str(b)[:200]}")
        pids = ctx.exec(b["sandbox_id"], _PROXY_PID, check_rc=False)[0].split()
        if not pids:
            raise Fail("no CDP proxy process in the guest")
        env = ctx.exec(b["sandbox_id"], f"{{ tr '\\0' '\\n' </proc/{pids[0]}/environ; cat {LIVE_OPTS} 2>/dev/null; }} | grep -x -m1 '{ENV}'; true",
                       check_rc=False)[0].strip()
        on = env == ENV
        if want is not None and on != want:
            raise Fail(f"the CDP proxy's environment {'lacks' if want else 'has'} {ENV}")
        got = contexts_order(b["cdp_url"])
        bad = contexts_verdict(on, got)
        if bad:
            raise Fail(bad)
        at = {t[0] or "main": t[2] for t in got["told"]}
        return {"on": on, "told_ms": at, "named_ahead_ms": at.get("main", 0) - at.get(WORLD, 0)}
    finally:
        ctx.req("DELETE", f"/v1/browsers/{b['id']}", timeout=120)


@check("browsers.action_speed_contexts", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_action_speed_contexts(ctx):
    """An org with action speed: a new document's named world (a client's utility world) is told before its main
    world, which the proxy reads behind the page's busy main thread, and both run code in that document."""
    with browsers_on(ctx), failure_metric(ctx):
        admin = _operator_key(ctx)
        code, me, _ = ctx.req("GET", "/v1/auth/me", retry_503=False)
        org = (me or {}).get("orgId") if code == 200 and isinstance(me, dict) else None
        if not org:
            raise Fail(f"GET /v1/auth/me -> {code}: {str(me)[:160]}")
        if not admin:
            ctx.metric("action_speed_contexts", _contexts_browser(ctx))
            ctx.note("no operator credential: checked the org's current setting only")
            return
        old = None
        try:
            old = _patch(ctx, admin, org, {"set": {"browserActionSpeed": True}}).get("old") or {}
            time.sleep(SETTLE_S)
            ctx.metric("action_speed_contexts", _contexts_browser(ctx, want=True))
        finally:
            if isinstance(old, dict):
                if isinstance(old.get("browserActionSpeed"), bool):
                    _patch(ctx, admin, org, {"set": {"browserActionSpeed": old["browserActionSpeed"]}})
                else:
                    _patch(ctx, admin, org, {"unset": ["browserActionSpeed"]})
