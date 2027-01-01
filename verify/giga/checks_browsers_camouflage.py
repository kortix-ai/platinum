"""Browsers: what a page reads of a browser is what it reads of Chrome (camouflage waves 3 and 4).

On Dev (2026-12-04) every browser gave itself away to a page's own script:
  - CreepJS counted 204 lies and named the browser "puppeteer-extra": Function.prototype.toString's
    error had lost the native frame "at Function.toString (<anonymous>)" (guest/stealth.cjs).
  - Five Chromium switches were page-visible: a popup and unmuted audio with no gesture, a 0 px
    scrollbar, no history rate limit, unpartitioned third-party storage; and WebMCPTesting put
    ModelContext and WebMCPEvent on every page (image.ts CHROMIUM_FLAGS).
  - WebGL reported SwiftShader's limits under a real GPU's name, and the cores were 4 to 16 on a
    2-vCPU guest.
Wave 3 ships off (browsers.camo_wave3); an org gets it with limits.org_overrides[org].camoWave3. The
check grants it to its own org with the target's operator credential (Skip without one), creates a
browser as a customer does (the default Linux fingerprint), opens a page whose own script reads each of
these with no gesture, then evaluates once as Playwright does (userGesture), and asserts the Chrome
answer for each. The browser is deleted and the org's grant put back as it was.
"""
import contextlib
import os
import time
import urllib.parse

from checks_browsers import FLAG_OPEN_S, _Cdp, _operator_key, _resolves, browsers_on, failure_metric
from core import Fail, Skip, check

GRANT = "camoWave3"

# The page's own script: no gesture, no client domain. Results in window.__pt (a promise: audio).
PAGE = "data:text/html," + urllib.parse.quote("""<title>giga-camo</title><body><script>
window.__pt = (async () => {
  const r = {};
  const line = (f) => { try { f(); return 'no error'; } catch (e) { return e.stack.split('\\n')[1].trim(); } };
  r.toStringFrame = line(() => Object.create(Math.max).toString());
  r.proxyFrame = line(() => Object.create(new Proxy(Math.max, {})).toString());
  // CreepJS's "failed object toString error" over the APIs it probes first: none may lie.
  const fns = [Function.prototype.toString, Math.max, Date.prototype.getTime, HTMLCanvasElement.prototype.toDataURL,
    WebGLRenderingContext.prototype.getParameter, ...['platform', 'hardwareConcurrency', 'userAgent', 'languages']
      .map((k) => Object.getOwnPropertyDescriptor(Navigator.prototype, k).get)];
  r.lies = fns.filter((f) => !/^at Function\\.toString /.test(line(() => Object.create(f).toString()))).length;
  const d = document.createElement('div'); d.style.cssText = 'width:100px;height:100px;overflow:scroll'; document.body.append(d);
  r.scrollbar = d.offsetWidth - d.clientWidth; d.remove();
  r.popup = window.open('about:blank', '', 'width=10,height=10') ? 'opened' : 'blocked';
  r.audio = await new Audio('data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEARKwAAIhYAQACABAAZGF0YQAAAAA=').play().then(() => 'played', (e) => e.name);
  r.webmcp = Object.getOwnPropertyNames(window).filter((k) => /ModelContext|WebMCP/.test(k));
  const gl = document.createElement('canvas').getContext('webgl');
  r.maxTexture = gl.getParameter(gl.MAX_TEXTURE_SIZE);
  r.mediumpBits = gl.getShaderPrecisionFormat(gl.FRAGMENT_SHADER, gl.MEDIUM_FLOAT).precision;
  r.renderer = gl.getParameter(gl.getExtension('WEBGL_debug_renderer_info').UNMASKED_RENDERER_WEBGL);
  r.cores = navigator.hardwareConcurrency;
  return r;
})();
</script>""")
# The guest of a template from before this change has no wave-3 switch list (image.ts chromium-camo3.flags).
_OLD_GUEST = "test -f /run/pt-browser/chromium-camo3.flags && echo 0 || echo 1"
# Whether the create passed the grant to the guest (browsers/image.ts CAMO_ENV).
_CAMO_ENV = "grep -c '^PT_BROWSER_CAMO=3$' /etc/pt-env 2>/dev/null; true"
# What Chrome answers: native toString frames, no lie, a blocked popup and autoplay, a 15 px headless
# scrollbar, no WebMCP globals, a real GPU's limit and precision, the drawn 4 cores (Linux default).
WANT = {"toStringFrame": "at Function.toString (<anonymous>)", "proxyFrame": "at Object.toString (<anonymous>)", "lies": 0,
        "scrollbar": 15, "popup": "blocked", "audio": "NotAllowedError", "webmcp": [], "maxTexture": 16384, "mediumpBits": 23,
        "cores": 4}


def probe(url):
    """PAGE's own reads in a new tab of the browser at this CDP URL, then window.open from an evaluate
    with userGesture (Playwright's): (reads, what that window.open gave)."""
    cdp = _Cdp(url)
    try:
        tid = (cdp.call("Target.createTarget", {"url": PAGE}) or {}).get("targetId")
        ses = tid and (cdp.call("Target.attachToTarget", {"targetId": tid, "flatten": True}) or {}).get("sessionId")
        if not ses:
            raise Fail("could not open and attach a tab")
        r = None
        for _ in range(20):
            ans = cdp.call("Runtime.evaluate", {"expression": "window.__pt", "awaitPromise": True, "returnByValue": True},
                           session=ses, timeout=20) or {}
            if ans.get("exceptionDetails"):
                raise Fail(f"the page's probe threw: {str(ans['exceptionDetails'].get('exception', {}).get('description'))[:200]}")
            r = (ans.get("result") or {}).get("value")
            if isinstance(r, dict):
                break
        if not isinstance(r, dict):
            raise Fail("the page's probe gave no answer")
        ans = cdp.call("Runtime.evaluate", {"expression": "window.open('about:blank', 'giga-popup') ? 'opened' : 'blocked'",
                                            "returnByValue": True, "userGesture": True}, session=ses) or {}
        return r, (ans.get("result") or {}).get("value")
    finally:
        cdp.close()


def problems(r, gesture_popup):
    """What the page read that Chrome would not answer, or None."""
    # A frame of the page's own names the whole data: URL: cut, so the message stays readable.
    bad = {k: (r.get(k)[:60] if isinstance(r.get(k), str) else r.get(k)) for k, v in WANT.items() if r.get(k) != v}
    if bad:
        return f"the page read {bad}, want {({k: WANT[k] for k in bad})}"
    if "SwiftShader" in str(r.get("renderer")):
        return f"WebGL names its renderer {r.get('renderer')!r}"
    if gesture_popup != "opened":
        return f"window.open from an evaluate with userGesture -> {gesture_popup!r}, want opened"
    return None


@contextlib.contextmanager
def wave3_granted(ctx, grant=GRANT):
    """The check's org has camouflage wave 3 (or the grant named) for the length of the check (its
    override set to true by the operator), and the override is put back as it was after. Skip without
    an operator credential."""
    key = _operator_key(ctx)
    if not key:
        raise Skip(f"no operator credential (meta.admin_key_file) to grant {grant} to the check's org")
    code, me, _ = ctx.req("GET", "/v1/me", retry_503=False)
    org = me.get("orgId") if code == 200 and isinstance(me, dict) else None
    if not org:
        raise Fail(f"GET /v1/me -> {code}: no orgId")
    auth = {"Authorization": f"Bearer {key}"}

    def patch(body):
        c, b, _ = ctx.req("PATCH", f"/internal/admin/org-overrides/{org}", body, retry_503=False, headers=auth)
        if c != 200 or not isinstance(b, dict):
            raise Fail(f"PATCH /internal/admin/org-overrides/{org} {body} -> {c}: {str(b)[:200]}")
        return b

    old = patch({"set": {grant: True}}).get("old")
    had = old.get(grant) if isinstance(old, dict) else None
    try:
        yield
    finally:
        patch({"set": {grant: had}} if isinstance(had, bool) else {"unset": [grant]})


@check("browsers.camouflage_page", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_camouflage_page(ctx):
    """With its org granted camouflage wave 3, a page's own script reads Chrome's answers: native toString
    frames, no lie, a blocked popup and autoplay, a 15 px scrollbar, no WebMCP globals, a real GPU's WebGL
    limits and precision, 4 cores; an evaluate with userGesture (Playwright's) still opens a popup."""
    with browsers_on(ctx), failure_metric(ctx), wave3_granted(ctx):
        ctx.reserve()
        made = []
        try:
            # A control plane reads the grant at its next config refresh (~20 s): a create it took before
            # that has no PT_BROWSER_CAMO, so it is deleted and made again.
            end = time.monotonic() + FLAG_OPEN_S
            while True:
                code, m, _ = ctx.req("POST", "/v1/browsers", {"name": f"giga-camo-{os.urandom(4).hex()}"}, timeout=240, retry_503=False)
                if code == 503 and isinstance(m, dict) and m.get("code") == "browser_template_unavailable":
                    raise Skip("the browser template is not built on this target")
                sid = m.get("sandbox_id") if isinstance(m, dict) else None
                if sid:
                    ctx.adopt(sid)
                if isinstance(m, dict) and m.get("id"):
                    made.append(m)
                if code != 201 or not isinstance(m, dict) or m.get("status") != "running" or not sid:
                    raise Fail(f"create -> {code}: {str(m.get('code') if isinstance(m, dict) else m)[:160]}")
                if ctx.exec(sid, _OLD_GUEST)[0].strip() not in ("", "0"):
                    raise Skip("the browser runs a template from before camouflage wave 3 (the current one is building)")
                if ctx.exec(sid, _CAMO_ENV)[0].strip() not in ("", "0"):
                    break
                if time.monotonic() > end:
                    raise Fail(f"{GRANT} granted but a create's env still has no PT_BROWSER_CAMO=3 after {FLAG_OPEN_S} s")
                _delete(ctx, made.pop())
                time.sleep(3)
            url = m.get("cdp_url") or ""
            if not url.startswith(("wss://", "ws://")):
                raise Fail(f"create returned cdp_url={url[:24]!r}")
            if not _resolves(url):
                raise Skip("the browser's preview host does not resolve from this runner")
            r, gesture_popup = probe(url)
            ctx.metric("toString_lies", r.get("lies"))
            why = problems(r, gesture_popup)
            if why:
                raise Fail(why)
        finally:
            for m in made:
                _delete(ctx, m)


def _delete(ctx, m):
    code, b, _ = ctx.req("DELETE", f"/v1/browsers/{m['id']}", timeout=120)
    if code not in (200, 404):
        raise Fail(f"delete -> {code}: {str(b)[:160]}")


# ── camouflage wave 4 ────────────────────────────────────────────────────────
# Wave 4 (browsers.camo_wave4, limits.org_overrides[org].camoWave4) is wave 3 and more:
#   - A client library's own names leave the code it has a page run (guest/cdp-proxy.cjs clientNames):
#     an error made under Playwright's evaluate had a frame "at UtilityScript.evaluate", one under
#     Puppeteer's a pptr: script URL, and rebrowser's bot detector names the library from them.
#   - A Windows or macOS fingerprint's gzip CompressionStream names that OS in its header (stealth.cjs
#     gzipOs): the guest's zlib wrote Unix (3) under a Windows user agent; fingerprint-scan.com reads it.
GRANT4 = "camoWave4"
_CAMO4_ENV = "grep -c '^PT_BROWSER_CAMO=4$' /etc/pt-env 2>/dev/null; true"
# A guest from before wave 4: its CDP proxy has no client-name rewrite.
_OLD_GUEST4 = "grep -q UtilityScript /run/pt-browser/cdp-proxy.js && echo 0 || echo 1"
# The page's own reads: the gzip header's OS byte, and a function a client's code calls whose stack the page keeps.
PAGE4 = "data:text/html," + urllib.parse.quote("""<title>giga-camo4</title><body><script>
window.__stack = () => new Error('probe').stack;
window.__pt = new Response(new Blob(['x']).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer()
  .then((b) => ({ gzipOs: new Uint8Array(b)[9], platform: navigator.platform }));
</script>""")
# The code a client sends, as Playwright's and Puppeteer's look to the page: a class named UtilityScript, a
# pptr: script URL. Each calls the page's function and returns the stack it read.
_PW_CODE = "(() => { var UtilityScript = class { run() { return window.__stack(); } }; return new UtilityScript().run(); })()"
_PP_CODE = "window.__stack()\n//# sourceURL=pptr:evaluate;file%3A%2F%2F%2Fagent.js%3A3%3A9"


def probe4(url):
    """PAGE4's reads in a new tab, and the stacks the page's function read under each client's code."""
    cdp = _Cdp(url)
    try:
        tid = (cdp.call("Target.createTarget", {"url": PAGE4}) or {}).get("targetId")
        ses = tid and (cdp.call("Target.attachToTarget", {"targetId": tid, "flatten": True}) or {}).get("sessionId")
        if not ses:
            raise Fail("could not open and attach a tab")
        r = None
        for _ in range(20):
            ans = cdp.call("Runtime.evaluate", {"expression": "window.__pt", "awaitPromise": True, "returnByValue": True},
                           session=ses, timeout=20) or {}
            r = (ans.get("result") or {}).get("value")
            if isinstance(r, dict):
                break
            time.sleep(0.5)
        if not isinstance(r, dict):
            raise Fail("the page's probe gave no answer")
        for k, code in (("pwStack", _PW_CODE), ("ppStack", _PP_CODE)):
            ans = cdp.call("Runtime.evaluate", {"expression": code, "returnByValue": True}, session=ses) or {}
            r[k] = str((ans.get("result") or {}).get("value"))
        return r
    finally:
        cdp.close()


def problems4(r):
    """What the page read that gives the client or the guest's OS away, or None."""
    bad = []
    if r.get("gzipOs") != 10:
        bad.append(f"gzip OS byte {r.get('gzipOs')} under navigator.platform {r.get('platform')!r}, want 10 (Windows)")
    for k in ("pwStack", "ppStack"):
        st = r.get(k) or ""
        if "UtilityScript" in st or "pptr:" in st:
            bad.append(f"{k}: the page's stack names the client: {st[:160]!r}")
        if "Error: probe" not in st:
            bad.append(f"{k}: the client's code did not run as sent: {st[:120]!r}")
    return "; ".join(bad) or None


@check("browsers.camouflage_wave4", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_camouflage_wave4(ctx):
    """With its org granted camouflage wave 4, a Windows-fingerprint browser's gzip CompressionStream says
    Windows (OS byte 10), and a page's function called from a client's code reads a stack with neither
    Playwright's UtilityScript nor a Puppeteer pptr: URL; the client's code still runs."""
    with browsers_on(ctx), failure_metric(ctx), wave3_granted(ctx, GRANT4):
        ctx.reserve()
        made = []
        try:
            end = time.monotonic() + FLAG_OPEN_S
            while True:
                code, m, _ = ctx.req("POST", "/v1/browsers", {"name": f"giga-camo4-{os.urandom(4).hex()}", "fingerprint": {"platform": "windows"}},
                                     timeout=240, retry_503=False)
                if code == 503 and isinstance(m, dict) and m.get("code") == "browser_template_unavailable":
                    raise Skip("the browser template is not built on this target")
                sid = m.get("sandbox_id") if isinstance(m, dict) else None
                if sid:
                    ctx.adopt(sid)
                if isinstance(m, dict) and m.get("id"):
                    made.append(m)
                if code != 201 or not isinstance(m, dict) or m.get("status") != "running" or not sid:
                    raise Fail(f"create -> {code}: {str(m.get('code') if isinstance(m, dict) else m)[:160]}")
                if ctx.exec(sid, _OLD_GUEST4)[0].strip() not in ("", "0"):
                    raise Skip("the browser runs a template from before camouflage wave 4 (the current one is building)")
                if ctx.exec(sid, _CAMO4_ENV)[0].strip() not in ("", "0"):
                    break
                if time.monotonic() > end:
                    raise Fail(f"{GRANT4} granted but a create's env still has no PT_BROWSER_CAMO=4 after {FLAG_OPEN_S} s")
                _delete(ctx, made.pop())
                time.sleep(3)
            url = m.get("cdp_url") or ""
            if not url.startswith(("wss://", "ws://")):
                raise Fail(f"create returned cdp_url={url[:24]!r}")
            if not _resolves(url):
                raise Skip("the browser's preview host does not resolve from this runner")
            r = probe4(url)
            ctx.metric("gzip_os_byte", r.get("gzipOs"))
            why = problems4(r)
            if why:
                raise Fail(why)
        finally:
            for m in made:
                _delete(ctx, m)
