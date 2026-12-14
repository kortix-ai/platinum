"""A restored browser's start: Chromium starts right after the CDP proxy, not a scan later.

Before each Chromium start the browser supervisor kills what is left of an earlier one
(apps/api/src/browsers/image.ts KILL_CHROMIUM). It read each /proc entry's name with `$(cat ...)`,
one fork per process, about 90 in a restored guest: Chromium started 300-420 ms after the CDP proxy
for that scan alone (Dev, 2026-12-03, 10 restored guests). With the shell's own `read` the gap was
10-190 ms (10 guests of a template built from that recipe). The check creates a browser, asks
Browser.getVersion through its CDP URL, then reads both processes' start times in the guest
(/proc/<pid>/stat, clock ticks since boot): Chromium must start within GAP_MAX_MS of the proxy,
which leaves room for a loaded gate host and is still under the old scan's 300 ms floor. A guest
whose supervisor still forks (a template from before the change, which serves creates while the
current one builds) is reported and skipped, so the old scan never passes.
"""
import os
import re

from checks_browsers import _cdp_version, _chromium_pid_cmd, _proxy_pid_cmd, _resolves, browsers_on, failure_metric
from core import Fail, Skip, check, clock

GAP_MAX_MS = 400

def guest_times(proc="/proc", log="/var/log/pt-app.log"):
    """The guest script: the proxy's and Chromium's start times, which scan the supervisor runs, and
    whether the guest was restored. The bracket keeps each pattern from matching the exec's own
    shell, whose command line carries it."""
    return (
        f"px=$({_proxy_pid_cmd(proc)}); ch=$({_chromium_pid_cmd(proc)}); echo \"tck=$(getconf CLK_TCK)\"; "
        f"for p in $px; do echo \"proxy=$(cut -d' ' -f22 {proc}/$p/stat 2>/dev/null)\"; done; "
        f"for p in $ch; do echo \"chromium=$(cut -d' ' -f22 {proc}/$p/stat 2>/dev/null)\"; done; "
        f"if grep -qae 'r[e]ad -r pc ' {proc}/[0-9]*/cmdline 2>/dev/null; then echo sup=read; "
        f"elif grep -qae 'c[a]t \"$d/comm\"' {proc}/[0-9]*/cmdline 2>/dev/null; then echo sup=fork; else echo sup=unknown; fi; "
        f"grep -qa 'restored from the template image' {log} 2>/dev/null && echo via=restore || echo via=boot; true"
    )


GUEST_TIMES = guest_times()


def parse_times(out):
    """{'tck', 'proxy', 'chromium', 'sup', 'via'} from GUEST_TIMES' output; a start time is the first
    one found (one proxy and one browser process are expected)."""
    got = {}
    for line in str(out).splitlines():
        m = re.fullmatch(r"\s*(tck|proxy|chromium|sup|via)=(\S*)\s*", line)
        if m and m.group(1) not in got and m.group(2):
            got[m.group(1)] = m.group(2)
    for k in ("tck", "proxy", "chromium"):
        if k in got:
            got[k] = int(got[k]) if got[k].isdigit() else None
    return got


def spawn_gap_ms(t):
    """Milliseconds from the proxy's start to Chromium's, or None when either is missing."""
    if not t.get("tck") or t.get("proxy") is None or t.get("chromium") is None:
        return None
    return (t["chromium"] - t["proxy"]) * 1000 / t["tck"]


@check("browsers.restored_start", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_restored_start(ctx):
    with browsers_on(ctx), failure_metric(ctx):
        ctx.reserve()
        t0 = clock()
        code, made, _ = ctx.req("POST", "/v1/browsers", {"name": f"giga-start-{os.urandom(4).hex()}"}, timeout=240, retry_503=False)
        if code == 503 and isinstance(made, dict) and made.get("code") == "browser_template_unavailable":
            raise Skip("the browser template is not ready on this target")
        sid = made.get("sandbox_id") if isinstance(made, dict) else None
        if sid:
            ctx.adopt(sid)
        if code != 201 or not isinstance(made, dict) or made.get("status") != "running" or not sid:
            raise Fail(f"create -> {code}: {str(made)[:200]}")
        ctx.time("browser_create", (clock() - t0) * 1000)
        try:
            url = made.get("cdp_url") or ""
            if _resolves(url):
                t1 = clock()
                product = _cdp_version(url)
                ctx.time("cdp_first_answer", (clock() - t1) * 1000)
                ctx.time("create_to_first_cdp", (clock() - t0) * 1000)
                if "Chrome" not in product:
                    raise Fail(f"Browser.getVersion product = {product[:80]!r}")
            else:
                ctx.note("preview host does not resolve from this runner: first CDP answer not timed")
            out, _, _ = ctx.exec(sid, GUEST_TIMES, timeout_ms=20000)
            t = parse_times(out)
            gap = spawn_gap_ms(t)
            ctx.metric("supervisor_scan", t.get("sup"))
            ctx.metric("guest_start", t.get("via"))
            if gap is None:
                raise Fail(f"no CDP proxy or Chromium browser process found in the guest: {out.strip()[:200]!r}")
            ctx.metric("proxy_to_chromium_spawn_ms", round(gap))
            if t.get("sup") == "fork":
                raise Skip(f"served by a template from before the scan without forks (proxy to Chromium {gap:.0f} ms); "
                           "the current template is still building")
            if gap > GAP_MAX_MS:
                raise Fail(f"Chromium started {gap:.0f} ms after the CDP proxy, over {GAP_MAX_MS} ms "
                           f"(supervisor scan: {t.get('sup')}, {t.get('via')})")
        finally:
            ctx.req("DELETE", f"/v1/browsers/{made['id']}", timeout=120)
