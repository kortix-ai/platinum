"""A fresh browser's restore gets CPU headroom until its prefault is done, and its first CDP connection is not held for
seconds behind it (flags.restore_cpu_headroom, org override
`restoreCpuHeadroom`; hosts/host-agent restore_cpu_headroom.go).

A create restores the browser template's memory image and starts Chromium in the guest; the guest's CDP proxy lets the
first client through once Chromium answers and its start page has the fingerprint (guest/cdp-proxy.cjs part 2). On Prod
us-node1 (EPYC 7452, 2026-12-14) that first WebSocket opened in 780-1030 ms and a second one to the same browser in
18-20 ms: the restore's prefault sweep and fault handler ran inside the VM's 2-CPU cgroup scope beside its vCPUs, and
the scope was throttled in 13 of its first 14 CFS periods while Chromium started. With the org's restoreCpuHeadroom on,
the host lets the scope use more CPUs until the prefault is done.

browsers.first_cdp_open turns the org's `restoreCpuHeadroom` override on with the target's operator credential (put
back as it was after), and makes ROUNDS fresh browsers (console_events, which no warm-pool bucket serves, so each is a
restore). Each gets two CDP WebSockets: the first opened the moment the create answers, the second once the first has
answered Browser.getVersion. Each browser's host-agent line must show the headroom put on and taken off at its
prefault's end, with at most THROTTLED_MAX throttled CFS periods in that window (what tells the setting on from off:
a target whose browsers' scope cap the guest never reaches, as Dev's 4 vCPU ones, opens about as fast either way), and
the median of first open minus second open must be at most GAP_MAX_MS, a liveness bound (GIGA_FIRST_CDP_GAP_MAX_MS
overrides it). Timed:
cdp_first_open and cdp_second_open. No operator credential: Skip (the setting is per org and off by default). No host
access: the opens are measured and timed, then Skip, as nothing else tells the setting on from off.
"""
import os
import re
import shlex
import statistics
import time

import gutil as g
from core import Fail, Skip, check
from checks_browsers import _Cdp, _operator_key, _resolves, browsers_on, failure_metric

FIELD = "restoreCpuHeadroom"
ROUNDS = 3
SETTLE_S = 60  # app_config refreshes every 20 s on every control-plane node (config.ts REFRESH_MS)
# Prod us-node1 without the headroom (2026-12-14): 760-1010 ms from a client beside its control plane (first open
# 780-1030 ms, second 18-20 ms). Dev's 4 vCPU browsers (Xeon E3/E5 v3 hosts, no wake-up lists), whose 4-CPU scope cap is
# a 2-CPU cap plus 2 of headroom: 280-610 ms; the same restores held to a 2-CPU cap: 420-1220 ms.
# A liveness bound, not what tells the setting on from off: the host-agent line's presence does (off, the CP sends no
# headroom and the agent logs none), and its throttled periods show the headroom was enough. On the load
# lane, with the headroom on, the median gap was 492-860 ms over the 10 release gates of 2026-12-14 (the lane's
# hosts run a Cloud Hypervisor without memory-hot record/replay, so a fresh browser's first connection pays its page
# faults whatever the CPU), and 700 failed the 2dfd6ae97 gate at 860 ms while its throttle line passed. 1500 still
# fails a first connection held for seconds.
GAP_MAX_MS = int(os.environ.get("GIGA_FIRST_CDP_GAP_MAX_MS") or 1500)
THROTTLED_MAX = 2
LINE = re.compile(r"restore-cpu-headroom \+(\d+) cpus window=(\d+)ms end=(\S+) restored=(\S+) .*throttled_periods=(\d+) throttled_ms=(\d+)")


def _open(url):
    """(ms to the upgrade's answer, ms to Browser.getVersion's answer after it) for one CDP WebSocket."""
    t = time.monotonic()
    cdp = _Cdp(url, timeout=60)
    opened = (time.monotonic() - t) * 1000
    try:
        v = cdp.call("Browser.getVersion", timeout=30) or {}
        if not v.get("product"):
            raise Fail(f"Browser.getVersion answered {str(v)[:160]}")
        return int(opened), int((time.monotonic() - t) * 1000 - opened)
    finally:
        cdp.close()


def parse_line(out, sid):
    """The host-agent's restore-cpu-headroom line for sid: (cpus, window ms, end, restored, throttled periods), or None."""
    for line in (out or "").splitlines():
        if sid in line:
            m = LINE.search(line)
            if m:
                return int(m.group(1)), int(m.group(2)), m.group(3), m.group(4), int(m.group(5))
    return None


def line_verdict(seen):
    """What is wrong with one browser's headroom line, or None."""
    if seen is None:
        return "the host-agent logged no restore-cpu-headroom line for it (an agent without restore_cpu_headroom.go?)"
    cpus, window, end, restored, throttled = seen
    if cpus < 1:
        return "the headroom it logged is 0 CPUs"
    if end != "prefault-done" or restored != "yes":
        return f"the headroom ended by {end} and was put back: {restored} (want prefault-done, yes)"
    if throttled > THROTTLED_MAX:
        return f"its scope was still throttled in {throttled} CFS periods of the {window} ms window (want at most {THROTTLED_MAX})"
    return None


def gap_verdict(firsts, seconds):
    """What is wrong with the browsers' first and second opens, or None."""
    gap = statistics.median(f - s for f, s in zip(firsts, seconds))
    if gap > GAP_MAX_MS:
        return (f"a fresh browser's first CDP WebSocket opened {gap:.0f} ms after its second at the median "
                f"(first {firsts}, second {seconds} ms; at most {GAP_MAX_MS} ms)")
    return None


def _patch(ctx, admin, org, body):
    code, b, _ = ctx.req("PATCH", f"/internal/admin/org-overrides/{g.q(org)}", body, retry_503=False,
                         headers={"Authorization": f"Bearer {admin}"})
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"PATCH /internal/admin/org-overrides/{org} {body} -> {code}: {str(b)[:200]}")
    return b


def _host_line(ctx, sid):
    """sid's restore-cpu-headroom line from its host's agent journal; Skip without host access."""
    def read():
        out = g.host_ssh("sudo -n journalctl -u platinum-host-agent --since '-15min' --no-pager -o cat | "
                         f"grep -F {shlex.quote(sid + ' restore-cpu-headroom')} || true", timeout=60, ctx=ctx, sid=sid) or ""
        return parse_line(out, sid)
    try:
        return g.until(read, 30, 2, f"{sid}'s restore-cpu-headroom line in the host-agent journal")
    except Fail:
        return None


@check("browsers.first_cdp_open", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_first_cdp_open(ctx):
    """With the org's restore CPU headroom on, a fresh browser's first CDP WebSocket opens within GAP_MAX_MS of its
    second, and (with host access) its restore's scope was not throttled while the prefault ran."""
    with browsers_on(ctx), failure_metric(ctx):
        admin = _operator_key(ctx)
        if not admin:
            raise Skip("needs the operator key (meta.admin_key_file): restoreCpuHeadroom is per org and off by default")
        code, me, _ = ctx.req("GET", "/v1/auth/me", retry_503=False)
        org = (me or {}).get("orgId") if code == 200 and isinstance(me, dict) else None
        if not org:
            raise Fail(f"GET /v1/auth/me -> {code}: {str(me)[:160]}")
        old = None
        firsts, seconds, lines, host_note, put_back = [], [], [], None, None
        try:
            patched = _patch(ctx, admin, org, {"set": {FIELD: True}})
            old = patched.get("old") or {}
            time.sleep(SETTLE_S)
            for n in range(ROUNDS):
                ctx.reserve()
                code, b, _ = ctx.req("POST", "/v1/browsers", {"name": f"giga-first-cdp-{n}", "console_events": True},
                                     timeout=240, retry_503=False)
                if code == 503 and isinstance(b, dict) and b.get("code") == "browser_template_unavailable":
                    raise Skip("the browser template is still being built on this target")
                if code != 201 or not isinstance(b, dict) or b.get("status") != "running" or not b.get("cdp_url"):
                    raise Fail(f"browser create -> {code}: {str(b)[:200]}")
                try:
                    try:
                        first, _ = _open(b["cdp_url"])
                    except OSError:
                        # Looked up only after a failed open: a lookup before it would shorten the first open's wait.
                        if not _resolves(b["cdp_url"]):
                            raise Skip("the browser's preview host does not resolve from this runner")
                        raise
                    second, _ = _open(b["cdp_url"])
                    firsts.append(first)
                    seconds.append(second)
                    ctx.time("cdp_first_open", first)
                    ctx.time("cdp_second_open", second)
                    if host_note is None:
                        try:
                            seen = _host_line(ctx, b["sandbox_id"])
                        except Skip as e:
                            host_note = str(e)
                        else:
                            bad = line_verdict(seen)
                            if bad:
                                raise Fail(f"{b['sandbox_id']}: {bad}")
                            lines.append({"cpus": seen[0], "window_ms": seen[1], "throttled_periods": seen[4]})
                            ctx.time("headroom_window", seen[1])
                            ctx.time("headroom_throttled_periods", seen[4])
                finally:
                    ctx.req("DELETE", f"/v1/browsers/{b['id']}", timeout=120)
            bad = gap_verdict(firsts, seconds)
            if bad:
                raise Fail(bad)
        finally:
            if isinstance(old, dict):
                try:
                    if isinstance(old.get(FIELD), bool):
                        _patch(ctx, admin, org, {"set": {FIELD: old[FIELD]}})
                    else:
                        _patch(ctx, admin, org, {"unset": [FIELD]})
                except Fail as e:  # an error already on its way is the one to report
                    ctx.note(f"{FIELD} was not put back: {e}")
                    put_back = e
        if put_back:
            raise Fail(f"{FIELD} was left on for {org}: {put_back}")
        if host_note:
            raise Skip(f"opens measured (first {firsts}, second {seconds} ms), but the host side was not read ({host_note}): "
                       "without the agent's line the setting on cannot be told from off")
        return {"first_open_ms": firsts, "second_open_ms": seconds, "headroom": lines}
