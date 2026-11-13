"""Network: guest egress and DNS, exposed ports reachable through the edge, private
previews need their token, unexpose closes the URL (verify/e2e-deep.sh K 41;
feature-matrix expose; incident-reliability public preview; client-surface signed preview)."""
from __future__ import annotations

import time

import gutil as g
from core import Fail, Skip, check, clock


def _fetch_from_guest(ctx, sid, url):
    cmd = (f"(command -v curl >/dev/null && curl -s -o /dev/null -w '%{{http_code}}' -m 15 {url}) || "
           f"(command -v wget >/dev/null && wget -q -T 15 -O /dev/null {url} && echo 200) || "
           f"(python3 -c \"import urllib.request;print(urllib.request.urlopen('{url}',timeout=15).status)\" 2>/dev/null) || echo NOTOOL")
    return ctx.exec(sid, cmd, check_rc=False, timeout_ms=40000)[0].strip()


@check("network.egress_https_and_dns", "network")
def egress(ctx):
    """The guest resolves a public name and reaches an HTTPS origin."""
    sid, _ = ctx.create()
    dns = ctx.exec(sid, "getent hosts example.com || nslookup example.com 2>/dev/null | tail -2", check_rc=False)[0]
    if not dns.strip():
        raise Fail("the guest cannot resolve example.com")
    code = _fetch_from_guest(ctx, sid, "https://example.com/")
    if code == "NOTOOL":
        raise Skip("no curl/wget/python3 in the guest")
    if not code.endswith("200"):
        raise Fail(f"guest GET https://example.com -> {code!r}")


@check("network.expose_public_reachable_and_unexpose", "network")
def expose_public(ctx):
    """A public exposed port serves through the edge URL; DELETE /expose/:port closes it (e2e-deep 41, incident-reliability)."""
    sid, _ = ctx.create()
    marker = f"giga-exposed-{ctx.run_id}"
    g.put_file(ctx, sid, "/root/index.html", marker.encode())
    g.serve_http(ctx, sid, 8765, "/root")
    code, b, ms = ctx.req("POST", f"/v1/sandboxes/{sid}/expose", {"port": 8765, "public": True})
    url = (b or {}).get("url") if isinstance(b, dict) else None
    if code not in (200, 201) or not url:
        raise Fail(f"expose -> {code}: {str(b)[:160]}")
    ctx.time("expose_api", ms)
    if not g.resolvable(url):
        raise Skip(f"preview host of {url[:60]} does not resolve from this runner")
    hit = g.url_with_path(url, "index.html")
    t0 = clock()
    got = g.until(lambda: (lambda r: r[1].decode("utf-8", "replace") if r[0] == 200 else None)(
        g.raw(ctx, "GET", hit, auth=False, absolute=True, timeout=15)), 30, 1, "the public preview serving the marker")
    ctx.time("preview_first_200", (clock() - t0) * 1000)
    if marker not in got:
        raise Fail(f"preview body {got[:60]!r} lacks the marker")
    code, b, _ = ctx.req("DELETE", f"/v1/sandboxes/{sid}/expose/8765")
    if code not in (200, 204):
        raise Fail(f"unexpose -> {code}: {str(b)[:160]}")
    def closed():
        c, _ = g.raw(ctx, "GET", hit, auth=False, absolute=True, timeout=15)
        return c if c != 200 else None
    c = g.until(closed, 30, 1, "the preview closing after unexpose")
    ctx.metric("after_unexpose", c)


@check("network.private_preview_needs_token", "network")
def private_preview(ctx):
    """A private (non-public) preview URL works with its token and refuses without it or with a tampered one."""
    sid, _ = ctx.create()
    g.put_file(ctx, sid, "/root/index.html", b"private-ok")
    g.serve_http(ctx, sid, 8766, "/root")
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/expose", {"port": 8766, "public": False})
    url = (b or {}).get("url") if isinstance(b, dict) else None
    if code not in (200, 201) or not url:
        raise Fail(f"expose private -> {code}: {str(b)[:160]}")
    if not g.resolvable(url):
        raise Skip("preview host does not resolve from this runner")
    if "?" not in url and "token" not in str(b):
        raise Skip("this deployment mints private previews without a URL token (cookie/header auth)")
    hit = g.url_with_path(url, "index.html")
    g.until(lambda: g.raw(ctx, "GET", hit, auth=False, absolute=True, timeout=15)[0] == 200, 30, 1, "the private preview with its token")
    base = hit.split("?", 1)[0]
    code_no, _ = g.raw(ctx, "GET", base, auth=False, absolute=True, timeout=15)
    tampered = hit[:-3] + ("AAA" if not hit.endswith("AAA") else "BBB")
    code_bad, _ = g.raw(ctx, "GET", tampered, auth=False, absolute=True, timeout=15)
    if code_no == 200 or code_bad == 200:
        raise Fail(f"private preview served without a valid token (no token -> {code_no}, tampered -> {code_bad})")


@check("network.expose_burst_leaves_stop_admitted", "network", kind="correctness", cost="light", serial=True)
def expose_burst_leaves_stop(ctx):
    """Expose has its own org write bucket: 90 concurrent POST /expose on one box (1.5x the
    documented 60 write burst) are refused with `bucket: "org_expose"`, never `org_mutation`, and a
    stop sent right after them is admitted, not 429. With one shared bucket the burst drained the
    tokens the stop needed. Serial, so the suite's other writes do not spend this org's budget."""
    sid, _ = ctx.create()
    rows = g.parallel(90, lambda i: ctx.req("POST", f"/v1/sandboxes/{sid}/expose", {"port": 8767},
                                          retry_503=False, retry_429=False))
    codes = [r[0] for r in rows]
    refused = [r[1] for r in rows if r[0] == 429]
    buckets = sorted({str((b or {}).get("bucket")) if isinstance(b, dict) else "None" for b in refused})
    ctx.metric("expose_admitted", sum(1 for c in codes if c in (200, 201)))
    ctx.metric("expose_refused", len(refused))
    ctx.metric("expose_429_buckets", buckets)
    other = sorted({c for c in codes if c not in (200, 201, 429)})
    if other:
        raise Fail(f"expose burst answered {other}")
    if not refused:
        raise Skip("no expose was refused: the org write limit is off or above this burst on this target")
    if buckets != ["org_expose"]:
        raise Fail(f"expose refusals named buckets {buckets}, expected only org_expose")
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/stop", {}, timeout=120, retry_503=False, retry_429=False)
    ctx.metric("stop_code", code)
    if code == 429:
        raise Fail(f"stop right after an expose burst was refused: {str(b)[:160]}")
    if code not in (200, 202):
        raise Fail(f"stop -> {code}: {str(b)[:160]}")
    ctx.wait_state(sid, {"stopped"}, timeout=180)
