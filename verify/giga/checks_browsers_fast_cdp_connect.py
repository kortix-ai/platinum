"""A CDP connection in fewer database round trips (flags.browser_fast_cdp_connect; apps/api/src/server.ts,
browsers/liveRelay.ts earlyCdpReads, previewRevocation.ts startRevocationRead).

With the flag set with the target's operator credential (and put back after), a browser's CDP URL connects
and answers Browser.getVersion, each connection opened after more than a second with none open (its route
and the handoffs read again: the path the flag changes). Timed with the flag off, then on, the same way
(open to the first answer): cdp_connect_cold_default and cdp_connect_cold_fast. With the flag on, a URL
rotated away (POST /v1/browsers/{id}/cdp-url rotate) is refused before any upgrade, as with it off, and the
rotated one connects. No operator credential: Skip.
"""
import time

from core import Fail, Skip, check
from checks_browsers import _Cdp, _operator_key, _resolves, browsers_on, failure_metric
from checks_browsers_warm_pool import _config, _put

FLAG = "flags.browser_fast_cdp_connect"
ROUNDS = 5
# Longer than the route cache (1 s) and the handoffs' freshness (1 s), with no CDP socket of the check open.
IDLE_S = 1.5


def _connect_ms(url):
    """ms from opening the CDP WebSocket to its first answer (Browser.getVersion)."""
    t = time.monotonic()
    cdp = _Cdp(url)
    try:
        v = cdp.call("Browser.getVersion") or {}
        if not v.get("product"):
            raise Fail(f"Browser.getVersion answered {str(v)[:160]}")
        return int((time.monotonic() - t) * 1000)
    finally:
        cdp.close()


@check("browsers.fast_cdp_connect", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_fast_cdp_connect(ctx):
    """With flags.browser_fast_cdp_connect a cold CDP connection answers as before, a rotated-away URL is refused."""
    admin = _operator_key(ctx)
    if not admin:
        raise Skip("no operator credential for this target: the flag is a platform setting")
    with browsers_on(ctx), failure_metric(ctx):
        rows = _config(ctx, admin)
        if FLAG not in rows:
            raise Skip(f"{FLAG} is not a config key on this API")
        was = rows.get(FLAG)
        bid = None
        try:
            code, b, _ = ctx.req("POST", "/v1/browsers", {"name": "giga-fast-cdp", "idle_timeout_minutes": 5}, timeout=240, retry_503=False)
            if code != 201 or not isinstance(b, dict) or not b.get("cdp_url"):
                raise Fail(f"create -> {code}: {str(b)[:200]}")
            bid, url = b["id"], b["cdp_url"]
            if not _resolves(url):
                raise Skip("the browser's preview host does not resolve from this runner")
            for on in (False, True):
                _put(ctx, admin, FLAG, on)
                tag = "fast" if on else "default"
                for _ in range(ROUNDS):
                    time.sleep(IDLE_S)
                    ctx.time(f"cdp_connect_cold_{tag}", _connect_ms(url))
            # Flag on: a URL rotated away is refused before the upgrade; the new one connects.
            code, r, _ = ctx.req("POST", f"/v1/browsers/{bid}/cdp-url", {"rotate": True})
            if code != 200 or not isinstance(r, dict) or not r.get("cdp_url"):
                raise Fail(f"rotate -> {code}: {str(r)[:160]}")
            time.sleep(IDLE_S)
            try:
                _Cdp(url).close()
            except Fail as e:
                if "404" not in str(e):
                    raise Fail(f"the rotated-away URL was refused, but not as before: {e}")
            else:
                raise Fail("a CDP URL rotated away still connects with the flag on")
            time.sleep(IDLE_S)
            ctx.time("cdp_connect_cold_fast", _connect_ms(r["cdp_url"]))
        finally:
            if bid:
                ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)
            try:
                _put(ctx, admin, FLAG, was if isinstance(was, bool) else False)
            except Fail as e:
                ctx.note(f"{FLAG} was not restored: {e}")
