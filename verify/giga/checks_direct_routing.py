"""Direct routing (apps/edge/src/directRouting.ts), as a browser's agent sees it.

A browser's CDP connection normally goes client -> the region's control plane -> the host edge ->
the guest. With direct routing (flags.direct_routing, per org `directRouting`, and a host serving
its direct listener) it can go client -> the host edge -> the guest, on the host's own name.

Every target checks the contract that holds with direct routing off, which is every org's default:
a browser create answers no direct URL, the control-plane URL serves CDP, and a handoff starts and
completes (startHandoff now closes a browser's direct sockets first: on a host that never served
one, that is a read and nothing else).

A target whose meta says `direct_routing: true` (its org holds the grant and its hosts serve direct
routing) also drives the direct path end to end: the create's `cdp_url_direct` reaches the same
browser, a handoff closes the direct socket before its answer and refuses a new one while the
control-plane URL still connects, and a rotate cuts the old direct URL off.
"""
import time

from checks_browsers import _Cdp, browsers_on, failure_metric
from checks_browsers_live import _create, _opens
from core import Fail, check


def _p50(xs):
    s = sorted(xs)
    return round(s[len(s) // 2], 3) if s else None


def _rtts(cdp, n=50):
    out = []
    for _ in range(n):
        t = time.perf_counter()
        if cdp.call("Browser.getVersion", timeout=10) is None:
            raise Fail("a CDP round trip got no answer")
        out.append((time.perf_counter() - t) * 1000)
    return out


def _handoff_round(ctx, bid):
    code, h, _ = ctx.req("POST", f"/v1/browsers/{bid}/handoff", {"instructions": "giga direct routing", "timeout_seconds": 120})
    if code != 200 or not isinstance(h, dict) or (h.get("handoff") or {}).get("status") != "active":
        raise Fail(f"handoff -> {code}: {str(h)[:160]}")
    return h


def _complete(ctx, bid):
    code, done, _ = ctx.req("POST", f"/v1/browsers/{bid}/handoff/complete", {"result": "done"})
    if code != 200 or (done.get("handoff") or {}).get("status") != "done":
        raise Fail(f"handoff complete -> {code}: {str(done)[:160]}")


@check("network.direct_routing", "network", kind="correctness", cost="heavy", serial=True)
def network_direct_routing(ctx):
    with browsers_on(ctx), failure_metric(ctx):
        made = _create(ctx)
        bid = made["id"]
        cp = _Cdp(made["cdp_url"], timeout=30)
        version = cp.call("Browser.getVersion")
        if not version:
            raise Fail("the control-plane CDP URL did not answer Browser.getVersion")
        direct_url = made.get("cdp_url_direct")
        provisioned = ctx.t.meta.get("direct_routing") is True
        ctx.metric("mode", "on" if provisioned else "off")
        if not provisioned:
            if direct_url:
                raise Fail("a direct CDP URL was answered on a target without direct routing: the grant is off by default")
            _handoff_round(ctx, bid)
            _complete(ctx, bid)
            if cp.call("Browser.getVersion", timeout=20) is None:
                raise Fail("after the handoff the control-plane CDP connection no longer answers")
            ctx.metric("cp_rtt_p50_ms", _p50(_rtts(cp, 20)))
            return

        if not direct_url:
            raise Fail("the target declares direct routing, but the create answered no cdp_url_direct")
        direct = _Cdp(direct_url, timeout=30)
        if direct.call("Browser.getVersion") != version:
            raise Fail("the direct CDP URL reached another browser than the control-plane URL")
        cp_ms, direct_ms = [], []
        for _ in range(4):
            cp_ms += _rtts(cp, 25)
            direct_ms += _rtts(direct, 25)
        ctx.metric("cp_rtt_p50_ms", _p50(cp_ms))
        ctx.metric("direct_rtt_p50_ms", _p50(direct_ms))

        # A handoff: the direct socket is closed before the start answers, a new direct connection is
        # refused while the person has control, and the control-plane URL still connects (held there).
        _handoff_round(ctx, bid)
        if direct.call("Browser.getVersion", timeout=5) is not None:
            raise Fail("the direct CDP socket still answered after the handoff started")
        if _opens(direct_url):
            raise Fail("a new direct CDP connection opened during the handoff")
        if not _opens(made["cdp_url"]):
            raise Fail("the control-plane CDP URL did not open during the handoff")
        _complete(ctx, bid)

        # Rotate: every earlier URL, direct ones too, stops opening; the new direct URL works.
        code, fresh, _ = ctx.req("POST", f"/v1/browsers/{bid}/cdp-url", {"rotate": True})
        if code != 200 or not isinstance(fresh, dict) or not fresh.get("cdp_url_direct"):
            raise Fail(f"cdp-url rotate -> {code}: {str(fresh)[:160]}")
        if _opens(direct_url):
            raise Fail("the direct URL minted before a rotate still opens")
        # The handoff's close holds direct access for up to 30 s (directClose.ts DIRECT_CLOSE_BLOCK_MS).
        end = time.monotonic() + 45
        while not _opens(fresh["cdp_url_direct"]):
            if time.monotonic() > end:
                raise Fail("the direct URL minted after the rotate did not open")
            time.sleep(2)
