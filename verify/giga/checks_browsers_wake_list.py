"""Browsers: back-to-back restores of one browser template, the first recording its wake-up list.

The host agent asks Cloud Hypervisor (patch 0012) to record the guest pages the first restore of a
template image faults on, keeps them beside the image, and hands them to every later restore of
that image as its memory-hot (hosts/host-agent/cmd/host-agent/template_hot.go; CH 0008 and 0010
replay it before and while the guest runs). A list that named the wrong pages, or one CH could not
read, would cost a restore that never comes up or a CDP endpoint that never answers.

So this creates WAKE_LIST_CREATES browsers one after the other, through the managed residential
proxy where the target offers it (the path real browsers take; bare where it does not, and the
check says so), and asserts that each one is running and answers Browser.getVersion through its
URL. Each create's own timings go out as metrics: on a host whose CH records, create 1 is the
restore that records and the later ones replay.
"""
import os

from checks_browsers import BROWSER_CREATE_MAX_MS, _cdp_version, _resolves, browsers_on, failure_metric
from core import Fail, Skip, check, clock

WAKE_LIST_CREATES = 3
# A managed create checks its exit and, on today's restored path, restarts Chromium before it
# answers: Dev 2026-12-03, create p50 4545 ms, max 6909 ms (n=7). Twice the bare ceiling is above it.
PROXY_CREATE_MAX_MS = 2 * BROWSER_CREATE_MAX_MS
CDP_ANSWER_TIMEOUT_S = 30
# A target that cannot give this org the managed proxy refuses it before anything is made
# (apps/api/src/browsers/proxy.ts).
PROXY_NOT_OFFERED = ("residential_proxy_unavailable", "residential_proxy_requires_payment")


@check("browsers.restore_wake_list", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_restore_wake_list(ctx):
    """Three restores of one browser template in a row each come up and answer CDP through the managed proxy."""
    with browsers_on(ctx), failure_metric(ctx):
        _wake_list(ctx)


def _create(ctx, body):
    t0 = clock()
    code, made, _ = ctx.req("POST", "/v1/browsers", body, timeout=240, retry_503=False)
    return code, made, (clock() - t0) * 1000


def _wake_list(ctx):
    proxy = {"type": "managed", "country": "US"}
    for i in range(1, WAKE_LIST_CREATES + 1):
        ctx.reserve()
        body = {"name": f"giga-wake-{i}-{os.urandom(3).hex()}"}
        if proxy:
            body["proxy"] = proxy
        code, made, ms = _create(ctx, body)
        if proxy and isinstance(made, dict) and made.get("code") in PROXY_NOT_OFFERED:
            ctx.note(f"the managed proxy is not offered here ({made['code']}): bare creates")
            proxy = None
            body.pop("proxy")
            code, made, ms = _create(ctx, body)
        if code == 503 and isinstance(made, dict) and made.get("code") == "browser_template_unavailable":
            raise Skip("the browser template is still being built on this target")
        if code != 201 or not isinstance(made, dict) or made.get("status") != "running":
            raise Fail(f"create {i} of {WAKE_LIST_CREATES} -> {code}: {str(made)[:200]}")
        bid, sid, url = made["id"], made.get("sandbox_id"), made.get("cdp_url") or ""
        if sid:
            ctx.adopt(sid)  # the safety net if this check dies before its own delete
        try:
            ctx.time(f"wake_list_create_{i}", ms)
            ceiling = PROXY_CREATE_MAX_MS if proxy else BROWSER_CREATE_MAX_MS
            if ms > ceiling:
                raise Fail(f"create {i} took {ms:.0f} ms, over {ceiling}")
            if not url.startswith(("wss://", "ws://")):
                raise Fail(f"create {i} returned cdp_url={url[:24]!r}")
            if not _resolves(url):
                ctx.note("preview host does not resolve from this runner: CDP not asked")
                continue
            t0 = clock()
            product = _cdp_version(url, timeout=CDP_ANSWER_TIMEOUT_S)
            ctx.time(f"wake_list_cdp_first_answer_{i}", (clock() - t0) * 1000)
            if "Chrome" not in product:
                raise Fail(f"create {i}: Browser.getVersion product = {product[:80]!r}")
        finally:
            ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)
    ctx.metric("wake_list_proxy", bool(proxy))
