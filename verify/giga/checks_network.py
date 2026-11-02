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
