"""The control plane's leg to the sandbox's host edge (apps/api/src/edgeTls.ts, apps/edge/src/cpTls.ts).

Every preview request the control plane relays reaches the host edge across the network between
the control plane and its hosts. With flags.edge_tls off (the default) that leg is in clear; with
prefer or require, a host whose edge published its certificate is reached over TLS pinned to
exactly that certificate, and never in clear again.

The check serves a page from a sandbox through a public preview URL (the HTTP path this change
edits must keep serving), then reads the control plane's own leg counters (/metrics, admin token):
  - off: the legs were in clear and none was TLS;
  - prefer/require on a target whose meta says `edge_tls: true` (its hosts publish): the legs were
    TLS, none in clear and none failed;
  - prefer/require otherwise: no TLS leg failed (a host without a certificate is counted in clear
    under prefer, refused under require).
"""
from __future__ import annotations

import gutil as g
from checks_load_cp import metrics
from core import Fail, Skip, check

LEG = 'platinum_edge_leg_total{scheme="%s",reason="%s"}'
FAILED = 'platinum_edge_tls_failures_total{kind="%s"}'
N = 20


def _legs(m):
    return {
        "plain_off": m.get(LEG % ("plain", "off"), 0.0),
        "plain_no_cert": m.get(LEG % ("plain", "no_certificate"), 0.0),
        "tls": m.get(LEG % ("tls", "pinned"), 0.0),
        "refused": m.get(LEG % ("refused", "no_certificate"), 0.0),
        "unverified": m.get(FAILED % "unverified", 0.0),
        "failed": m.get(FAILED % "failed", 0.0),
    }


@check("network.preview_edge_leg_tls", "network", kind="correctness", cost="light", serial=True)
def preview_edge_leg_tls(ctx):
    """A public preview serves through the CP; the CP's leg to the host edge is TLS when flags.edge_tls says so."""
    sid, _ = ctx.create()
    marker = f"giga-edge-tls-{ctx.run_id}"
    g.put_file(ctx, sid, "/root/index.html", marker.encode())
    g.serve_http(ctx, sid, 8767, "/root")
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/expose", {"port": 8767, "public": True})
    url = (b or {}).get("url") if isinstance(b, dict) else None
    if code not in (200, 201) or not url:
        raise Fail(f"expose -> {code}: {str(b)[:160]}")
    if not g.resolvable(url):
        raise Skip(f"preview host of {url[:60]} does not resolve from this runner")
    hit = g.url_with_path(url, "index.html")
    g.until(lambda: g.raw(ctx, "GET", hit, auth=False, absolute=True, timeout=15)[0] == 200, 30, 1, "the preview serving")

    before = metrics(ctx)
    for i in range(N):
        c, body = g.raw(ctx, "GET", hit, auth=False, absolute=True, timeout=15)
        if c != 200 or marker not in body.decode("utf-8", "replace"):
            raise Fail(f"preview request {i + 1}/{N} -> {c}: {body[:80]!r}")
    after = metrics(ctx)
    if not before or not after:
        raise Skip("the CP's /metrics needs the admin token (meta.admin_key_file): the leg cannot be read here")
    modes = [k for k in after if k.startswith("platinum_edge_tls_mode{") and after[k] == 1]
    if not modes:
        raise Skip("this CP exports no platinum_edge_tls_mode: it predates the encrypted edge leg")
    mode = modes[0].split('"')[1]
    d = {k: v - _legs(before)[k] for k, v in _legs(after).items()}
    ctx.metric("mode", mode)
    for k, v in d.items():
        ctx.metric(f"legs_{k}", v)
    if d["plain_off"] + d["plain_no_cert"] + d["tls"] + d["refused"] < 1:
        raise Skip(f"the CP process that answered /metrics served none of the {N} preview requests")
    if d["unverified"] or d["failed"]:
        raise Fail(f"TLS legs to the host edge failed during {N} previews: {d}")
    if mode == "off":
        if d["tls"] or d["plain_no_cert"] or d["refused"]:
            raise Fail(f"flags.edge_tls is off, but legs were not plain-off: {d}")
        return
    if ctx.t.meta.get("edge_tls") is True:
        if d["plain_off"] or d["plain_no_cert"] or d["refused"] or d["tls"] < 1:
            raise Fail(f"flags.edge_tls={mode} on a target whose hosts publish their certificate, but the legs were not all TLS: {d}")
