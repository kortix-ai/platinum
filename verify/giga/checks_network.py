"""Network: guest egress and DNS, exposed ports reachable through the edge, private
previews need their token, unexpose closes the URL (verify/e2e-deep.sh K 41;
feature-matrix expose; incident-reliability public preview; client-surface signed preview)."""
from __future__ import annotations

import os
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


def _flood_guard_problem(fg):
    """What is wrong with one host's heartbeat metadata.floodGuard (host-agent floodguard.go
    floodStatus), or None. Off: no counts, and no table an earlier run left still pending removal.
    On: a known mode, dropped <= over, and counter mode never drops."""
    if not isinstance(fg, dict) or not isinstance(fg.get("on"), bool):
        return f"no floodGuard status in its heartbeat metadata ({str(fg)[:120]})"
    over, dropped = fg.get("overPackets") or 0, fg.get("droppedPackets") or 0
    if not fg["on"]:
        if fg.get("removePending"):
            return "guard off, but a stale inet pt_flood table is still pending removal"
        if over or dropped:
            return f"guard off, yet it reports over={over} dropped={dropped}"
        return None
    mode = fg.get("mode")
    if mode not in ("drop", "counter"):
        return f"guard on with mode {mode!r}, expected drop or counter"
    if dropped > over:
        return f"dropped {dropped} > over {over}"
    if mode == "counter" and dropped:
        return f"counter mode dropped {dropped} packets"
    if mode == "drop" and not fg.get("pinned") and not fg.get("reason") and fg.get("logOnly"):
        return "drop mode pins no source and gives no reason for running log-only"
    return None


@check("network.flood_guard_status", "network", kind="correctness", cost="light")
def flood_guard_status(ctx):
    """Every ready host reports its per-sandbox flood guard (PT_VM_FLOOD_*) in each heartbeat and
    the control plane keeps it in hosts.metadata.floodGuard: on or off, the mode, and whether drop
    mode really drops (pinned) or is log-only, and why. With the flags unset (the default) the guard
    is off with no counts and no stale table pending removal; on, it is drop or counter mode with
    dropped <= over. A ready host without the block runs an agent or a control plane without the
    guard: a Fail, since the lane runs the candidate on the CP and every host."""
    from checks_load_cp import admin_req
    hosts = admin_req(ctx, "GET", "/internal/admin/hosts.json")
    if hosts is None:
        raise Skip("needs the target's admin credential (meta.admin_key_file) to read /internal/admin/hosts.json")
    if not isinstance(hosts, list):
        raise Fail(f"GET /internal/admin/hosts.json -> {str(hosts)[:160]}")
    ready = [h for h in hosts if isinstance(h, dict) and h.get("state") == "ready"]
    if not ready:
        raise Skip("no ready host on this target")
    bad, on = [], 0
    for h in ready:
        md = h.get("metadata") or {}
        why = _flood_guard_problem(md.get("floodGuard"))
        if why:
            bad.append(f"{h.get('id')}: {why}")
        elif md["floodGuard"]["on"]:
            on += 1
    ctx.metric("flood_guard_hosts_ready", len(ready))
    ctx.metric("flood_guard_hosts_on", on)
    if bad:
        raise Fail("; ".join(bad)[:600])


# Bulk download sources for the fair-share check, first that answers wins (GIGA_NET_FAIR_URLS overrides).
FAIR_URLS = [u for u in os.environ.get("GIGA_NET_FAIR_URLS",
                                       "http://ping.online.net/1000Mo.dat,"
                                       "https://proof.ovh.net/files/1Gb.dat,"
                                       "https://speed.cloudflare.com/__down?bytes=1000000000").split(",") if u]
FAIR_SECS = 15


def _timed_download(ctx, sid, url):
    """Download url for FAIR_SECS seconds at most; returns Mb/s (0.0 when nothing arrived)."""
    out, _, _ = ctx.exec(sid, f"command -v curl >/dev/null || {{ echo NOTOOL; exit 0; }}; "
                              f"curl -s -o /dev/null --max-time {FAIR_SECS} -w '%{{size_download}} %{{time_total}}' '{url}'; true",
                         check_rc=False, timeout_ms=(FAIR_SECS + 30) * 1000)
    if "NOTOOL" in out:
        raise Skip("no curl in the guest")
    try:
        size, secs = out.split()[-2:]
        return round(float(size) * 8 / 1e6 / max(float(secs), 0.001), 1)
    except ValueError:
        return 0.0


@check("network.fair_share_concurrent_downloads", "network", kind="correctness", cost="heavy", needs=("fleet",))
def fair_share_concurrent_downloads(ctx):
    """Guests downloading at once each get a fair share of the network, and a guest alone is never
    worse off than one sharing. With PT_NET_FAIR_LINK_MBPS set on the host (vm_fairshare.go) each
    TAP is attached to the host's tc classes before it joins the bridge and a failed attach fails
    the boot, so this also proves the boots went through; unset, each guest keeps its own CH bucket.
    Either way: three boxes boot, all three download, Jain's index of their rates is at least 0.8,
    no guest gets under a third of the fastest, and one guest alone gets at least 0.8x the mean."""
    sids = [ctx.create()[0] for _ in range(3)]
    with g.EGRESS_LOAD_LOCK:  # the downloads flood the link: no internet fetch is judged beside them
        _fair_share_downloads(ctx, sids)


def _fair_share_downloads(ctx, sids):
    url, solo = None, 0.0
    for u in FAIR_URLS:
        solo = _timed_download(ctx, sids[0], u)
        if solo > 0:
            url = u
            break
    if url is None:
        raise Skip(f"no bulk download source answered from the guest: {FAIR_URLS}")
    rates = g.parallel(3, lambda i: _timed_download(ctx, sids[i], url))
    jain = sum(rates) ** 2 / (len(rates) * sum(r * r for r in rates)) if any(rates) else 0.0
    mean = sum(rates) / len(rates)
    ctx.metric("fair_source", url.split("/")[2])
    ctx.metric("fair_solo_mbps", solo)
    ctx.metric("fair_concurrent_mbps", rates)
    ctx.metric("fair_concurrent_total_mbps", round(sum(rates), 1))
    ctx.metric("fair_jain", round(jain, 3))
    if min(rates) <= 0:
        raise Fail(f"a guest downloaded nothing while the others shared the link: {rates} Mb/s")
    if jain < 0.8 or min(rates) < max(rates) / 3:
        raise Fail(f"guests downloading at once did not share fairly: {rates} Mb/s, Jain {jain:.3f}")
    if solo < 0.8 * mean:
        raise Fail(f"a guest alone got {solo} Mb/s, under 0.8x the {mean:.1f} Mb/s mean of three sharing")
