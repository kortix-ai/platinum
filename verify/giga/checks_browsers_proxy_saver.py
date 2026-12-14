"""The residential bytes saver: a managed-proxy browser of an org with `proxySaver` starts Chromium
with Chromium's own background fetches pointed at a closed port in the guest, and keeps every switch
the template gives it (it adds no --disable-features, so Chromium keeps the template's own list); with
its sub-flag `proxySaverAds` the page's requests to the built-in ad and
tracker hosts fail inside the guest.

browsers.proxy_saver turns the org's `proxySaver` and `proxySaverAds` overrides on for the check (the
target's operator credential; without one it checks whatever the org has), creates a browser on the
managed proxy and reads its main Chromium's command line: the saver's switches are there, and the
last --disable-features (the one Chromium keeps) is the template's own list, feature for feature. A page's fetch of an ad host fails while one of another host loads. After 25 s the guest
holds no connection to GCM's port 5228, which a browser without the saver opens within 10 s of its
start. A browser of an org without the saver carries none of the switches. The overrides are put
back as they were.
"""
import os
import threading
import time

from core import Fail, Skip, check
from checks_browsers import _Cdp, browsers_on, failure_metric, _chromium_pid_cmd

# The org's saver switches (proxySaver, proxySaverAds) change what every browser of the run's org fetches: with the
# saver on, a page's request to a third-party host fails in the guest. A check that judges a page's fetches
# (browsers.block_ads) holds this for its whole run, and browsers.proxy_saver holds it while the org's switches are
# changed, so the serial pool never runs the two side by side. Release gates on e82987d83 and a98e60abd
# (2026-12-14) failed browsers.block_ads that way: its "other" URL read "blocked" while proxy_saver had the saver on;
# alone on the same lane it passed in 3.5 s.
ORG_BROWSER_SWITCHES = threading.Lock()

SETTLE_S = 60  # app_config refreshes every 20 s on every control-plane node (config.ts REFRESH_MS)
# apps/api/src/browsers/proxy.ts SAVER_SWITCHES.
SAVER_SWITCHES = (
    "--component-updater=url-source=http://127.0.0.1:9/",
    "--gcm-checkin-url=http://127.0.0.1:9/checkin",
    "--gcm-registration-url=http://127.0.0.1:9/register",
    "--gcm-mcs-endpoint=https://127.0.0.1:9",
)
TEMPLATE_FLAGS = "/run/pt-browser/chromium.flags"
REFUSED = ((400, "residential_proxy_unavailable"), (402, "residential_proxy_requires_payment"))
# apps/api/src/browsers/adHosts.ts: one listed host, and the marker of the lines in /etc/hosts.
AD_HOST = "pagead2.googlesyndication.com"
ADS_MARK = "# pt-saver-ads"
# A page's fetch of a URL: "loaded" (an opaque answer came back) or "blocked".
FETCH = ("fetch(%s, {mode: 'no-cors', cache: 'no-store'}).then(() => 'loaded', () => 'blocked')")


def _operator_key(ctx):
    p = ctx.t.meta.get("admin_key_file")
    if not p or not os.path.exists(os.path.expanduser(p)):
        return None
    return open(os.path.expanduser(p)).read().strip() or None


def _me(ctx):
    code, b, _ = ctx.req("GET", "/v1/auth/me", retry_503=False)
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"GET /v1/auth/me -> {code}: {str(b)[:160]}")
    return b


def _feature(ctx, name):
    v = (_me(ctx).get("features") or {}).get(name)
    if not isinstance(v, bool):
        raise Fail(f"GET /v1/auth/me features.{name} is {v!r}, wanted a boolean")
    return v


def _saver_on(ctx):
    return _feature(ctx, "browserProxySaver")


def _page_fetches(cdp_url, urls):
    """What a page on about:blank gets for each URL (FETCH)."""
    cdp = _Cdp(cdp_url)
    try:
        tid = (cdp.call("Target.createTarget", {"url": "about:blank"}) or {}).get("targetId")
        ses = tid and (cdp.call("Target.attachToTarget", {"targetId": tid, "flatten": True}) or {}).get("sessionId")
        if not ses:
            raise Fail("could not open and attach a tab")
        out = {}
        for u in urls:
            r = cdp.call("Runtime.evaluate", {"expression": FETCH % repr(u), "awaitPromise": True, "returnByValue": True},
                         session=ses, timeout=45)
            out[u] = ((r or {}).get("result") or {}).get("value")
        return out
    finally:
        cdp.close()


def _patch(ctx, admin, org, body):
    code, b, _ = ctx.req("PATCH", f"/internal/admin/org-overrides/{org}", body, retry_503=False,
                         headers={"Authorization": f"Bearer {admin}"})
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"PATCH /internal/admin/org-overrides/{org} {body} -> {code}: {str(b)[:200]}")
    return b


def _last_disable_features(argv):
    vals = [a.split("=", 1)[1] for a in argv if a.startswith("--disable-features=")]
    return vals[-1].split(",") if vals else []


def _browser(ctx, saver, ads=False):
    """Create a managed-proxy browser and check its Chromium against `saver` (and its page against `ads`).
    None when the target refuses managed proxies."""
    code, b, _ = ctx.req("POST", "/v1/browsers", {"name": "giga-proxy-saver", "proxy": {"type": "managed", "country": "US"}},
                         timeout=240, retry_503=False)
    if (code, (b or {}).get("code")) in REFUSED:
        return None
    if code != 201 or not isinstance(b, dict) or b.get("status") != "running":
        raise Fail(f"managed browser create -> {code}: {str(b)[:200]}")
    t0 = time.monotonic()
    sid = b["sandbox_id"]
    try:
        out, end = "", time.monotonic() + 15
        while not out and time.monotonic() < end:
            pid = (ctx.exec(sid, _chromium_pid_cmd(), check_rc=False)[0].split() or [""])[0]
            if pid.isdigit():
                out = ctx.exec(sid, f"tr '\\0' ' ' </proc/{pid}/cmdline", check_rc=False)[0]
            if not out:
                time.sleep(0.5)
        if not out:
            raise Fail("the managed browser's main Chromium was not found within 15 s")
        argv = out.split()
        present = [s for s in SAVER_SWITCHES if s in argv]
        last = _last_disable_features(argv)
        if not saver:
            if present:
                raise Fail(f"an org without the saver runs Chromium with its switches: {present}")
            return {"saver": False}
        missing = [s for s in SAVER_SWITCHES if s not in argv]
        if missing:
            raise Fail(f"an org with the saver runs Chromium without {missing}")
        template = ctx.exec(sid, f"cat {TEMPLATE_FLAGS}", check_rc=False)[0].split()
        own = _last_disable_features(template)
        if not own:
            raise Fail(f"{TEMPLATE_FLAGS} names no --disable-features: {' '.join(template)[:200]!r}")
        dropped, added = [f for f in own if f not in last], [f for f in last if f not in own]
        if dropped or added:
            raise Fail(f"Chromium's last --disable-features is not the template's: dropped {dropped}, added {added}")
        marked = ctx.exec(sid, f"grep -c '{ADS_MARK}$' /etc/hosts", check_rc=False)[0].strip()
        if ads:
            if not marked.isdigit() or int(marked) < 2 or AD_HOST not in ctx.exec(sid, f"grep '{ADS_MARK}$' /etc/hosts", check_rc=False)[0]:
                raise Fail(f"the ad and tracker sub-flag is on but /etc/hosts holds {marked!r} marked lines, without {AD_HOST}")
            seen = _page_fetches(b["cdp_url"], [f"https://{AD_HOST}/pagead/js/adsbygoogle.js", "https://www.cloudflare.com/cdn-cgi/trace"])
            if list(seen.values()) != ["blocked", "loaded"]:
                raise Fail(f"a page's fetches with the ad and tracker sub-flag: {seen}, wanted the ad host blocked and the other loaded")
        elif marked not in ("", "0"):
            raise Fail(f"/etc/hosts holds {marked} ad and tracker lines without the sub-flag")
        # GCM's connection (mtalk.google.com:5228) opens within 10 s of a start without the saver.
        time.sleep(max(0.0, 25 - (time.monotonic() - t0)))
        conns = ctx.exec(sid, "cat /proc/net/tcp /proc/net/tcp6 2>/dev/null | awk '$4==\"01\" {print $3}'", check_rc=False)[0].split()
        gcm = [c for c in conns if c.upper().endswith(":146C")]  # 5228
        if gcm:
            raise Fail(f"Chromium holds {len(gcm)} connection(s) to port 5228 (GCM) with the saver on")
        return {"saver": True, "ads": ads, "switches": len(present), "template_features_kept": len(_last_disable_features(template)),
                "ad_hosts_lines": int(marked) if marked.isdigit() else 0}
    finally:
        ctx.req("DELETE", f"/v1/browsers/{b['id']}", timeout=120)


@check("browsers.proxy_saver", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_proxy_saver(ctx):
    """A managed browser of an org with the residential bytes saver: its switches in, the template's kept, no GCM
    connection, and with the sub-flag a page's request to an ad host fails in the guest."""
    with browsers_on(ctx), failure_metric(ctx):
        admin = _operator_key(ctx)
        org = _me(ctx).get("orgId")
        before = _saver_on(ctx)
        if not admin:
            seen = _browser(ctx, before, before and _feature(ctx, "browserProxySaverAds"))
            if seen is None:
                raise Skip("managed proxies are refused on this target")
            ctx.metric("proxy_saver", seen)
            ctx.note("no operator credential: checked the org's current setting only")
            return
        old = None
        ORG_BROWSER_SWITCHES.acquire()
        try:
            old = _patch(ctx, admin, org, {"set": {"proxySaver": True, "proxySaverAds": True}}).get("old") or {}
            end = time.monotonic() + SETTLE_S
            while not (_saver_on(ctx) and _feature(ctx, "browserProxySaverAds")):
                if time.monotonic() > end:
                    raise Fail(f"proxySaver set for {org} but auth/me still reads it off after {SETTLE_S} s")
                time.sleep(3)
            seen = _browser(ctx, True, True)
            if seen is None:
                raise Skip("managed proxies are refused on this target")
            ctx.metric("proxy_saver", seen)
        finally:
            try:
                if isinstance(old, dict):
                    keep = {k: old[k] for k in ("proxySaver", "proxySaverAds") if isinstance(old.get(k), bool)}
                    gone = [k for k in ("proxySaver", "proxySaverAds") if k not in keep]
                    if keep:
                        _patch(ctx, admin, org, {"set": keep})
                    if gone:
                        _patch(ctx, admin, org, {"unset": gone})
            finally:
                ORG_BROWSER_SWITCHES.release()
