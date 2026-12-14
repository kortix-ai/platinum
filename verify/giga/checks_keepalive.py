"""The API's Keep-Alive hint: a client may keep its idle HTTP/1.1 connection, and is told how long.

Node's fetch (undici) keeps an idle connection for 4 s unless the response names a longer time
(`Keep-Alive: timeout=N`, honoured up to 600 s). Without the hint a Node client whose calls were more
than 4 s apart opened a new TCP+TLS connection for each call: from Amsterdam to us-east.api.platinum.dev,
2026-12-11, 78 ms on a reused connection and 243-284 ms on a new one. Bun sends the hint on every
response (apps/api/src/automationPolicy.ts, limits.ts KEEP_ALIVE_HINT_S, below its idle timeout); Caddy
replaces it with its own on HTTP/1.1 only (infra/caddy/install-api-keepalive.sh).

The check does what that client does, on one HTTP/1.1 connection to the target's API: a call, an idle
gap longer than Node's 4 s, a second call. The first answer must carry a hint longer than the gap, and
the second call must be served on the same connection. Over HTTP/2 the hint must be absent: it is a
connection-specific header, and nghttp2 (curl) and Node's http2 reset a connection that sends one.

Behind a CDN (Cloudflare's cf-ray) the client's connection ends at the CDN, which drops hop-by-hop
headers, so the origin's hint cannot be seen from here: the check skips.
"""
from __future__ import annotations

import http.client
import re
import ssl
import subprocess
import time
import urllib.parse

import gutil as g
from core import Fail, Skip, check

GAP_S = 6.0          # idle between the two calls: past undici's 4 s keepAliveTimeout
HINT = re.compile(r"(?:^|[,;\s])timeout=(\d+)", re.I)


def _get(conn, host):
    t0 = time.perf_counter()
    conn.request("GET", "/health", headers={"Host": host, "User-Agent": "giga-eval/1"})
    r = conn.getresponse()
    r.read()
    return r.status, {k.lower(): v for k, v in r.getheaders()}, round((time.perf_counter() - t0) * 1000, 1)


@check("network.api_keepalive_hint", "network", kind="correctness", cost="light")
def api_keepalive_hint(ctx):
    """An HTTP/1.1 client idle past Node's 4 s default is told it may keep the connection and is
    served on it; HTTP/2 answers carry no Keep-Alive."""
    u = urllib.parse.urlparse(ctx.t.api)
    host = u.netloc
    port = u.port or (443 if u.scheme == "https" else 80)
    conn = (http.client.HTTPSConnection(u.hostname, port, timeout=30, context=ssl.create_default_context())
            if u.scheme == "https" else http.client.HTTPConnection(u.hostname, port, timeout=30))
    try:
        code, h, first_ms = _get(conn, host)
        if "cf-ray" in h:
            raise Skip("the API is behind Cloudflare: the client's connection ends there and its hop-by-hop "
                       "headers are Cloudflare's, so the origin's Keep-Alive hint is not visible from this runner")
        if code != 200:
            raise Fail(f"GET /health over HTTP/1.1 -> {code}")
        ctx.metric("edge", "caddy" if "caddy" in h.get("via", "").lower() else "direct")
        m = HINT.search(h.get("keep-alive", ""))
        if not m:
            raise Fail(f"an HTTP/1.1 answer carries no Keep-Alive timeout (keep-alive={h.get('keep-alive')!r}): "
                       "Node's fetch drops the idle connection after 4 s and reconnects on the next call")
        hint = int(m.group(1))
        ctx.metric("keepalive_hint_s", hint)
        if hint <= GAP_S:
            raise Fail(f"Keep-Alive timeout={hint} is not above the {GAP_S:.0f} s idle gap a client calling "
                       "every few seconds leaves")
        if h.get("connection", "").lower() == "close":
            raise Fail("the answer says Connection: close beside a Keep-Alive hint")
        local = conn.sock.getsockname()
        time.sleep(GAP_S)
        try:
            code, h2, again_ms = _get(conn, host)
        except (http.client.RemoteDisconnected, ConnectionError, http.client.BadStatusLine) as e:
            raise Fail(f"the server closed the connection inside its own {hint} s hint: the call after "
                       f"{GAP_S:.0f} s idle failed ({type(e).__name__}: {e})")
        if code != 200 or conn.sock is None or conn.sock.getsockname() != local:
            raise Fail(f"the call after {GAP_S:.0f} s idle was not served on the kept connection "
                       f"(-> {code}, local {local} then {conn.sock and conn.sock.getsockname()})")
        ctx.metric("first_call_ms", first_ms)
        ctx.metric("call_after_idle_ms", again_ms)
    finally:
        conn.close()

    # HTTP/2, where the API offers it: the hint must not be sent (curl's nghttp2 refuses it, as Node's http2 does).
    if u.scheme != "https":
        ctx.note("HTTP/2 not checked: the API is plain HTTP here (HTTP/1.1 only)")
        return
    curl = g.find_tool("curl")
    if not curl or "HTTP2" not in subprocess.run([curl, "--version"], capture_output=True, text=True).stdout:
        ctx.note("HTTP/2 not checked: no curl with HTTP/2 on this runner")
        return
    p = subprocess.run([curl, "-sS", "--http2", "--max-time", "20", "-o", "/dev/null", "-D", "-",
                        "-A", "giga-eval/1", f"{ctx.t.api}/health"], capture_output=True, text=True)
    lines = [ln.strip().lower() for ln in p.stdout.splitlines()]
    if not lines or not lines[0].startswith("http/2"):
        ctx.note(f"HTTP/2 not offered here ({(lines or ['no answer'])[0]})")
        return
    ctx.metric("h2_checked", True)
    if p.returncode != 0 or any(ln.startswith("keep-alive:") for ln in lines):
        raise Fail(f"an HTTP/2 answer carried Keep-Alive or failed (curl exit {p.returncode}: {p.stderr.strip()[:160]})")
