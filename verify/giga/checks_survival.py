"""Survival: what a user configured on a sandbox is still configured after a lifecycle step.

Seen on prod 2026-10-16: the panel sandbox's port 8080, exposed PUBLIC, came back
PRIVATE (token-required, metadata.exposures {"8080":{"public":false,"has_token":true}})
after the box was relocated. The edge treats a missing exposure record as private, so
any path that rewrites the sandbox's metadata without its exposures silently locks the
port. Every check here exposes one public and one private port, then proves each still
behaves as it was set, by data (an unauthenticated GET through the edge) and by record
(metadata.exposures), across stop/start, pause/resume and (twin) a remote resume.
"""
from __future__ import annotations

import time

import gutil as g
from core import Fail, Skip, check, clock

PUB, PRIV = 8768, 8769


def _net_template(ctx):
    return ctx.t.meta.get("net_template") or ctx.t.template


def _arm(ctx):
    sid, _ = ctx.create(template=_net_template(ctx))
    marker = f"giga-survive-{ctx.run_id}"
    g.put_file(ctx, sid, "/root/index.html", marker.encode())
    g.serve_http(ctx, sid, PUB, "/root")
    g.serve_http(ctx, sid, PRIV, "/root")
    urls = {}
    for port, public in ((PUB, True), (PRIV, False)):
        code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/expose", {"port": port, "public": public})
        url = (b or {}).get("url") if isinstance(b, dict) else None
        if code not in (200, 201) or not url:
            raise Fail(f"expose {port} public={public} -> {code}: {str(b)[:160]}")
        urls[port] = url
    if not g.resolvable(urls[PUB]):
        raise Skip(f"preview host of {urls[PUB][:60]} does not resolve from this runner")
    pub_hit = g.url_with_path(urls[PUB], "index.html")
    try:
        g.until(lambda: (lambda r: r[0] == 200 and marker.encode() in r[1])(_get(ctx, pub_hit)), 45, 1,
                "the public port serving before any lifecycle step")
    except Fail as e:
        raise Skip(f"the edge cannot reach this guest's port before any lifecycle step ({str(e)[:120]}); network.* owns that")
    _expect(ctx, sid, urls, marker, "after expose")
    return sid, urls, marker


def _get(ctx, url):
    c, body = g.raw(ctx, "GET", url, auth=False, absolute=True, timeout=15)
    return c, body


def _expect(ctx, sid, urls, marker, when, wait=60):
    """PUB serves the marker with no credential; PRIV serves it only with its token."""
    pub_hit = g.url_with_path(urls[PUB], "index.html")
    priv_hit = g.url_with_path(urls[PRIV], "index.html")
    last = {}

    def pub_ok():
        c, body = _get(ctx, pub_hit)
        last["pub"] = (c, body[:80])
        return c == 200 and marker.encode() in body
    try:
        g.until(pub_ok, wait, 1, f"public port {PUB} serving with no credential {when}")
    except Fail:
        c, body = last.get("pub", (None, b""))
        raise Fail(f"{when}: the PUBLIC port {PUB} never served unauthenticated within {wait}s "
                   f"(last {c}: {body[:60]!r}) — it came back private or dark")

    def priv_ok():
        c, body = _get(ctx, priv_hit)
        last["priv"] = (c, body[:80])
        return c == 200 and marker.encode() in body
    try:
        g.until(priv_ok, wait, 1, f"private port {PRIV} serving with its token {when}")
    except Fail:
        c, body = last.get("priv", (None, b""))
        raise Fail(f"{when}: the PRIVATE port {PRIV} no longer serves with its token (last {c}: {body[:60]!r})")
    if "?" in urls[PRIV]:
        c, body = _get(ctx, g.url_with_path(urls[PRIV].split("?", 1)[0], "index.html"))
        if c == 200 and marker.encode() in body:
            raise Fail(f"{when}: the PRIVATE port {PRIV} serves with no token — it came back public")
    code, b, _ = ctx.req("GET", f"/v1/sandboxes/{sid}")
    ex = ((b or {}).get("metadata") or {}).get("exposures") if isinstance(b, dict) else None
    if isinstance(ex, dict):
        got = {p: (ex.get(str(p)) or {}).get("public") for p in (PUB, PRIV)}
        if got != {PUB: True, PRIV: False}:
            raise Fail(f"{when}: metadata.exposures says public={got}, set as {{{PUB}: True, {PRIV}: False}}")


@check("network.exposure_mode_survives_stop_start", "network")
def survives_stop_start(ctx):
    """A PUBLIC port stays public (no credential) and a PRIVATE one stays token-only, by edge
    request and by metadata.exposures, after stop/start and after pause/resume (the prod
    panel's public port came back private after a relocation, 2026-10-16)."""
    sid, urls, marker = _arm(ctx)
    g.stop(ctx, sid)
    t0 = clock()
    g.start(ctx, sid)
    _expect(ctx, sid, urls, marker, "after stop/start")
    ctx.time("start_to_public_200", (clock() - t0) * 1000)
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/pause", {})
    if code not in (200, 202):
        raise Fail(f"pause -> {code}: {str(b)[:160]}")
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/resume", {})
    if code not in (200, 202):
        raise Fail(f"resume -> {code}: {str(b)[:160]}")
    ctx.wait_state(sid, {"running"}, timeout=120, step=0.2)
    _expect(ctx, sid, urls, marker, "after pause/resume")


@check("network.exposure_mode_survives_remote_resume", "network", cost="destructive")
def survives_remote_resume(ctx):
    """The prod-dominant resume: stop, wait until the stop snapshot is PUBLISHED, evict the
    host's local copy, start (the box comes back from S3, the closest the single-host twin
    gets to a relocation). Both exposure modes must survive it (twin only)."""
    sid, urls, marker = _arm(ctx)
    since = g.host_ssh("date '+%Y-%m-%d %H:%M:%S'", ctx=ctx, sid=sid).strip()
    g.stop(ctx, sid)

    def published():
        out = g.host_ssh(f"sudo -n journalctl -u platinum-host-agent --since '{since}' --no-pager | "
                         f"grep -E 'sandbox {sid} (snap → S3 elapsed=|snap→S3 failed|snap→S3 partial)' | tail -1", ctx=ctx, sid=sid)
        return "elapsed" if ("snap → S3 elapsed=" in out and " mem=0B" not in out) else ("failed" if "failed" in out else None)
    if g.until(published, 300, 3, "the stop snapshot's publication") != "elapsed":
        raise Fail("the stop snapshot failed to publish to S3 (sidecar/upload path)")
    g.host_ssh(f"sudo -n rm -rf /var/platinum/data/vms/{sid}/stop-snap /var/platinum/data/snap-upload/{sid}", ctx=ctx, sid=sid)
    t0 = clock()
    g.start(ctx, sid)
    _expect(ctx, sid, urls, marker, "after remote resume")
    ctx.time("remote_resume_to_public_200", (clock() - t0) * 1000)
