"""A digital humanoid's day on Platinum Browsers, end to end.

What an agent platform does for each of its agents, timed per step: an identity (a saved profile),
a headful browser on it, eyes and hands over CDP (a page, a screenshot, the fingerprint a site
sees), a login kept in the profile, a pause and a resume, and the next day's browser, which must
start already signed in. Then headful creates without a profile, the warm path every agent takes
all day: each is classified restored or cold boot from the guest's uptime (create_phases), two
must restore the template's memory image, and those two copies of one image must not share random
state (crypto.getRandomValues, Math.random), the bug the capture hold exists for (2026-11-24).

It fails on what an agent must never meet: a create that answers "not built" for longer than a
template build takes (the template builds itself), a headless tell in a headful browser, a lost
login, warm creates that cold-boot, or two browsers with the same random numbers. The rest are
timings in the lane report.

No step reaches the internet: the page is set in place and the cookie is set on its origin, so the
timings are the platform's own.
"""
import json
import os
import time

from checks_browsers import _Cdp, _operator_key, _read_create_phases, _resolves, browsers_on, failure_metric
from core import Fail, Skip, check

TEMPLATE_WAIT_S = 600       # a template that builds itself is ready within one build (~4 min on Dev)
CREATE_TIMEOUT_S = 240
WARM_TRIES = 12             # the baker captures a new recipe's image within a minute or two of its build
WARM_GAP_S = 10             # after a cold boot, before the next try
RANDOM = "JSON.stringify([Array.from(crypto.getRandomValues(new Uint32Array(4))), Math.random()])"
SCREEN = [1920, 1080]
FP = ("JSON.stringify({ua:navigator.userAgent,webdriver:navigator.webdriver,screen:[screen.width,screen.height],"
      "langs:navigator.languages,tz:Intl.DateTimeFormat().resolvedOptions().timeZone})")
PAGE = "<!doctype html><title>humanoid</title><h1>a page an agent reads</h1>" + "<p>text</p>" * 200


def clock():
    return time.monotonic()


def _ms(t0):
    return round((clock() - t0) * 1000)


def _create(ctx, body, what):
    """POST /v1/browsers. A 503 browser_template_unavailable is waited out: the template builds
    itself. Returns (browser, ms of the create that answered, s spent waiting for the template)."""
    end = clock() + TEMPLATE_WAIT_S
    waited = clock()
    while True:
        ctx.reserve()
        t0 = clock()
        code, b, _ = ctx.req("POST", "/v1/browsers", body, timeout=CREATE_TIMEOUT_S, retry_503=False)
        ms = _ms(t0)
        sid = b.get("sandbox_id") if isinstance(b, dict) else None
        if sid:
            ctx.adopt(sid)
        if code == 503 and isinstance(b, dict) and b.get("code") == "browser_template_unavailable":
            if clock() > end:
                raise Fail(f"{what}: still {b.get('code')} after {TEMPLATE_WAIT_S} s: {str(b.get('error'))[:160]}")
            time.sleep(10)
            continue
        if code != 201 or not isinstance(b, dict) or b.get("status") != "running":
            raise Fail(f"{what} -> {code}: {str(b)[:200]}")
        return b, ms, round(clock() - waited - ms / 1000, 1)


def _delete(ctx, bid):
    if bid:
        ctx.req("DELETE", f"/v1/browsers/{bid}", retry_503=False)


def _tab(cdp):
    """A new tab with the page set in place, attached: its session id."""
    tid = (cdp.call("Target.createTarget", {"url": "about:blank"}) or {}).get("targetId")
    ses = tid and (cdp.call("Target.attachToTarget", {"targetId": tid, "flatten": True}) or {}).get("sessionId")
    if not ses:
        raise Fail("could not open and attach a tab")
    frame = ((cdp.call("Page.getFrameTree", session=ses) or {}).get("frameTree") or {}).get("frame", {}).get("id")
    cdp.call("Page.setDocumentContent", {"frameId": frame, "html": PAGE}, session=ses, timeout=30)
    return ses


@check("browsers.humanoid_day", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_humanoid_day(ctx):
    with browsers_on(ctx), failure_metric(ctx):
        _day(ctx)


def _kick_headful(ctx):
    """Start the headful template's build with the target's operator credential, if it gives one, as
    browsers_on does for the headless one: a target whose API does not build templates by itself
    would otherwise answer every headful create 503 for good. A no-op once it is built or building."""
    key = _operator_key(ctx)
    if key:
        code, b, _ = ctx.req("POST", "/v1/browsers/template", {"headful": True}, retry_503=False,
                             headers={"Authorization": f"Bearer {key}"})
        ctx.note(f"headful template: POST /v1/browsers/template -> {code} {str(b.get('state') if isinstance(b, dict) else b)[:40]}")


def _day(ctx):
    tag = f"giga-humanoid-{os.urandom(3).hex()}"
    _kick_headful(ctx)
    bid = bid2 = pid = None
    cdp = None
    try:
        t0 = clock()
        code, prof, _ = ctx.req("POST", "/v1/browsers/profiles", {"name": tag}, retry_503=False)
        if code >= 300 or not isinstance(prof, dict) or not prof.get("id"):
            raise Fail(f"profile create -> {code}: {str(prof)[:160]}")
        pid = prof["id"]
        ctx.time("humanoid_profile_create", _ms(t0))

        b, ms, waited = _create(ctx, {"name": tag, "headful": True, "profile_id": pid}, "headful create from a profile")
        bid = b["id"]
        ctx.time("humanoid_create_headful_profile", ms)
        ctx.metric("humanoid_template_wait_s", waited)
        if not b.get("headful"):
            raise Fail(f"a headful create reads headful={b.get('headful')!r}")
        url = b.get("cdp_url") or ""
        if not url.startswith(("wss://", "ws://")):
            raise Fail(f"create returned cdp_url={url[:24]!r}")
        if not _resolves(url):
            raise Skip("the browser's preview host does not resolve from this runner")

        t0 = clock()
        cdp = _Cdp(url)
        ctx.time("humanoid_cdp_connect", _ms(t0))
        rtts = []
        for _ in range(10):
            t0 = clock()
            if cdp.call("Browser.getVersion") is None:
                raise Fail("Browser.getVersion got no answer")
            rtts.append(_ms(t0))
        ctx.time("humanoid_cdp_rtt_p50", sorted(rtts)[5])
        t0 = clock()
        ses = _tab(cdp)
        ctx.time("humanoid_tab_open", _ms(t0))
        t0 = clock()
        shot = cdp.call("Page.captureScreenshot", {"format": "png"}, session=ses, timeout=30)
        if not shot or not shot.get("data"):
            raise Fail("Page.captureScreenshot gave no image")
        ctx.time("humanoid_screenshot", _ms(t0))
        fp = json.loads(((cdp.call("Runtime.evaluate", {"expression": FP, "returnByValue": True}, session=ses) or {})
                          .get("result") or {}).get("value") or "{}")
        ctx.metric("humanoid_fingerprint", {k: fp.get(k) for k in ("screen", "tz", "langs")})
        if fp.get("webdriver") is True or "Headless" in str(fp.get("ua")) or fp.get("screen") != SCREEN:
            raise Fail(f"a headful browser shows a tell: webdriver={fp.get('webdriver')!r} screen={fp.get('screen')} "
                       f"ua={str(fp.get('ua'))[:80]!r}")
        # A login the profile must carry to the next day: a persistent cookie on a real origin.
        cookie = os.urandom(6).hex()
        ok = cdp.call("Network.setCookie", {"name": "humanoid", "value": cookie, "url": "https://example.com/",
                                            "secure": True, "expires": int(time.time()) + 86400}, session=ses)
        if not ok or not ok.get("success"):
            raise Fail(f"Network.setCookie -> {ok}")
        cdp.close()
        cdp = None

        for step, path, body in (("save_profile", f"/v1/browsers/{bid}/save-profile", {"profile_id": pid}),
                                 ("pause", f"/v1/browsers/{bid}/pause", None),
                                 ("resume", f"/v1/browsers/{bid}/resume", None)):
            t0 = clock()
            code, r, _ = ctx.req("POST", path, body, timeout=CREATE_TIMEOUT_S, retry_503=False)
            if code >= 300 or not isinstance(r, dict):
                raise Fail(f"{step} -> {code}: {str(r)[:160]}")
            ctx.time(f"humanoid_{step}", _ms(t0))
        t0 = clock()
        cdp = _Cdp(r.get("cdp_url") or url)
        _tab(cdp)
        ctx.time("humanoid_resume_connect_tab", _ms(t0))
        cdp.close()
        cdp = None
        _delete(ctx, bid)
        bid = None

        b2, ms, _ = _create(ctx, {"name": f"{tag}-day2", "headful": True, "profile_id": pid}, "next day's create from the profile")
        bid2 = b2["id"]
        ctx.time("humanoid_day2_create_from_profile", ms)
        cdp = _Cdp(b2["cdp_url"])
        ses = _tab(cdp)
        got = (cdp.call("Network.getCookies", {"urls": ["https://example.com/"]}, session=ses) or {}).get("cookies") or []
        if not any(c.get("name") == "humanoid" and c.get("value") == cookie for c in got):
            raise Fail(f"the next day's browser lost the login: cookies {[c.get('name') for c in got]}")
        cdp.close()
        cdp = None
        _delete(ctx, bid2)
        bid2 = None

        _warm(ctx, tag)
    finally:
        if cdp:
            cdp.close()
        _delete(ctx, bid)
        _delete(ctx, bid2)
        if pid:
            ctx.req("DELETE", f"/v1/browsers/profiles/{pid}", retry_503=False)


def _warm(ctx, tag):
    """Headful creates without a profile until two restored the SAME captured image (or WARM_TRIES),
    then the random state of those two. Each create is classified from the guest's uptime against the
    sandbox row (create_phases: a restored guest booted before its row). Each host captures its own
    image, so two restores are copies of one image only when their kernel boot_id matches: values
    from two hosts' images differ even if the 2026-11-24 bug came back."""
    restored, tries = [], []
    pair = None
    try:
        for i in range(WARM_TRIES):
            sent = time.time()
            b, ms, _ = _create(ctx, {"name": f"{tag}-warm{i}", "headful": True}, "warm headful create")
            ph = _read_create_phases(ctx, b["sandbox_id"], sent, time.time())
            warm = bool(ph and ph.get("warm"))
            tries.append([ms, warm])
            if not warm:
                _delete(ctx, b["id"])
                time.sleep(WARM_GAP_S)
                continue
            boot = ctx.exec(b["sandbox_id"], "cat /proc/sys/kernel/random/boot_id", check_rc=False)[0].strip()
            twin = next((r for r in restored if boot and r[3] == boot), None)
            restored.append((b["id"], b["cdp_url"], ms, boot))
            if twin:
                pair = (twin, restored[-1])
                break
        ctx.metric("humanoid_warm_tries_ms_restored", tries)
        if restored:
            ctx.time("humanoid_create_headful_warm", min(r[2] for r in restored))
        if len(restored) < 2:
            raise Fail(f"{len(restored)} of {len(tries)} headful creates restored a warm image ({tries} [ms, restored]): "
                       "the rest cold-booted")
        if not pair:
            raise Fail(f"{len(restored)} headful creates restored, but no two from the same captured image "
                       f"(boot ids {sorted({r[3][:8] for r in restored})}): their random state was not compared")
        seen = []
        for _, url, _, _ in pair:
            cdp = _Cdp(url)
            try:
                ses = _tab(cdp)
                v = ((cdp.call("Runtime.evaluate", {"expression": RANDOM, "returnByValue": True}, session=ses) or {})
                     .get("result") or {}).get("value")
            finally:
                cdp.close()
            if not v:
                raise Fail("a restored browser gave no random values")
            seen.append(json.loads(v))
        if seen[0][0] == seen[1][0] or seen[0][1] == seen[1][1]:
            raise Fail(f"two headful browsers restored from one image share random state: {seen}")
        ctx.metric("humanoid_restored_random_distinct", True)
    finally:
        for bid, _, _, _ in restored:
            _delete(ctx, bid)
