"""The platform a browser presents, and a saved profile pinned to the machine it was saved from.

`browsers.platform_pin_contract` makes no sandbox. GET /v1/browsers/limits names the
`default_platform` a create presents when neither it nor its profile names one; a new profile reads
`fingerprint: null` (nothing pinned yet), and an upload pins nothing either (no browser behind it).

`browsers.platform_pin` drives it through real browsers. A Windows browser saves into a fresh
profile, which then reads `fingerprint: {"platform": "windows"}`; a browser started from the
profile with no platform of its own presents Windows; one that asks for mac presents mac and its
save leaves the pin alone; and a browser with neither presents the target's default_platform.
"""
import contextlib
import os

from checks_browsers import _Cdp, _create_running, browsers_on, failure_metric
from core import Fail, check

PLATFORMS = ("linux", "windows", "mac")
# What each platform's user agent says (apps/api/src/browsers/fingerprint.ts OS).
UA_OS = {"linux": "X11; Linux x86_64", "windows": "Windows NT 10.0; Win64; x64", "mac": "Macintosh; Intel Mac OS X 10_15_7"}

_STATE = {
    "cookies": [{"name": "giga_sid", "value": "s-pin", "domain": "pin.giga.example", "path": "/", "expires": -1,
                 "httpOnly": True, "secure": True, "sameSite": "Lax"}],
    "origins": [{"origin": "https://pin.giga.example", "localStorage": [{"name": "giga_token", "value": "t-pin"}]}],
}


def _default_platform(ctx):
    code, b, _ = ctx.req("GET", "/v1/browsers/limits")
    want = b.get("default_platform") if isinstance(b, dict) else None
    if code != 200 or want not in PLATFORMS:
        raise Fail(f"GET /v1/browsers/limits -> {code}: default_platform {want!r}, want one of {PLATFORMS}")
    return want


def _profile(ctx, name):
    code, p, _ = ctx.req("POST", "/v1/browsers/profiles", {"name": name})
    if code != 201 or not isinstance(p, dict) or not str(p.get("id", "")).startswith("bpf_"):
        raise Fail(f"create profile -> {code}: {str(p)[:200]}")
    return p


def _pin(ctx, pid):
    code, p, _ = ctx.req("GET", f"/v1/browsers/profiles/{pid}")
    if code != 200 or not isinstance(p, dict) or "fingerprint" not in p:
        raise Fail(f"GET profile -> {code}: no fingerprint field in {str(p)[:200]}")
    return p["fingerprint"]


@check("browsers.platform_pin_contract", "browsers", kind="correctness", cost="light", serial=True)
def browsers_platform_pin_contract(ctx):
    """GET /limits names the default platform; a new or uploaded profile is pinned to no machine."""
    # Profiles need no browser, so no browser template either.
    with browsers_on(ctx, template=False), failure_metric(ctx):
        _contract(ctx)


def _contract(ctx):
    ctx.metric("default_platform", _default_platform(ctx))
    tag = os.urandom(4).hex()
    pid = None
    try:
        p = _profile(ctx, f"giga-{tag}-pin")
        pid = p["id"]
        if "fingerprint" not in p or p["fingerprint"] is not None:
            raise Fail(f"a new profile reads fingerprint {p.get('fingerprint', 'missing')!r}, want null")
        code, up, _ = ctx.req("PUT", f"/v1/browsers/profiles/{pid}/state", _STATE)
        if code != 200 or not isinstance(up, dict) or up.get("cookie_count") != 1:
            raise Fail(f"upload -> {code}: {str(up)[:200]}")
        if up.get("fingerprint", "missing") is not None:
            raise Fail(f"an upload pinned the profile to {up.get('fingerprint')!r}: no browser saved into it")
        code, rows, _ = ctx.req("GET", "/v1/browsers/profiles?limit=200")
        row = next((r for r in (rows or {}).get("rows", []) if r.get("id") == pid), None) if isinstance(rows, dict) else None
        if code != 200 or row is None or "fingerprint" not in row:
            raise Fail(f"the profile list does not carry fingerprint for {pid} ({code})")
    finally:
        if pid:
            ctx.req("DELETE", f"/v1/browsers/profiles/{pid}")


def _user_agent(cdp_url):
    """navigator.userAgent in a new tab of the browser."""
    cdp = _Cdp(cdp_url)
    try:
        tid = (cdp.call("Target.createTarget", {"url": "about:blank"}) or {}).get("targetId")
        ses = tid and (cdp.call("Target.attachToTarget", {"targetId": tid, "flatten": True}) or {}).get("sessionId")
        if not ses:
            raise Fail("could not open and attach a tab")
        r = cdp.call("Runtime.evaluate", {"expression": "navigator.userAgent", "returnByValue": True}, session=ses, timeout=30)
        return str(((r or {}).get("result") or {}).get("value") or "")
    finally:
        cdp.close()


def _presents(ctx, cdp_url, platform, what):
    ua = _user_agent(cdp_url)
    if UA_OS[platform] not in ua:
        raise Fail(f"{what}: navigator.userAgent {ua[:120]!r}, want {platform} ({UA_OS[platform]})")


@check("browsers.platform_pin", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_platform_pin(ctx):
    """The first save pins a profile to the saving browser's platform; browsers from it present it unless their create names another."""
    with browsers_on(ctx), failure_metric(ctx):
        _platform_pin(ctx)


def _platform_pin(ctx):
    default = _default_platform(ctx)
    tag = os.urandom(4).hex()
    pid = None
    browsers = []

    def made(extra):
        bid, _, cdp_url = _create_running(ctx, extra)
        browsers.append(bid)
        return bid, cdp_url

    def gone(bid):
        ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)
        browsers.remove(bid)

    try:
        pid = _profile(ctx, f"giga-{tag}-pin")["id"]
        win, url = made({"fingerprint": {"platform": "windows"}})
        _presents(ctx, url, "windows", "a create with platform windows")
        code, p, _ = ctx.req("POST", f"/v1/browsers/{win}/save-profile", {"profile_id": pid}, timeout=120)
        if code != 200 or not isinstance(p, dict) or p.get("fingerprint") != {"platform": "windows"}:
            raise Fail(f"save-profile from a Windows browser -> {code}: fingerprint {str((p or {}).get('fingerprint', 'missing'))[:80]}")
        gone(win)

        again, url = made({"profile_id": pid})
        _presents(ctx, url, "windows", "a create from the pinned profile, naming no platform")
        gone(again)

        mac, url = made({"profile_id": pid, "fingerprint": {"platform": "mac"}})
        _presents(ctx, url, "mac", "a create from the pinned profile asking for mac")
        code, p, _ = ctx.req("POST", f"/v1/browsers/{mac}/save-profile", {"profile_id": pid}, timeout=120)
        if code != 200 or _pin(ctx, pid) != {"platform": "windows"}:
            raise Fail(f"a later save from a mac browser moved the pin -> {code}: {_pin(ctx, pid)!r}")
        gone(mac)

        plain, url = made(None)
        _presents(ctx, url, default, "a create with no profile and no platform")
        ctx.metric("default_platform", default)
    finally:
        for bid in list(browsers):
            with contextlib.suppress(Exception):
                ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)
        if pid:
            ctx.req("DELETE", f"/v1/browsers/profiles/{pid}")
