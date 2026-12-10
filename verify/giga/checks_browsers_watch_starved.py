"""The guest watch under CPU starvation (apps/api/src/browsers/image.ts WATCH_SH): a CDP proxy that is late but alive is
never restarted while the guest is starved for CPU.

23 browsers at once on one Dev host (2026-12-10, 2 vCPU each, steal about 70% of the guests' time) left the proxy
unanswered for six 5 s asks in a row 4 to 7 times in 207 benchmark loops, and each restart dropped its client's
session. The watch now holds an ask without an answer while cpu "some" pressure is 50% or more (or steal 20% or more)
and the proxy's port still takes a connection; 180 s with no answer at all is a hang either way, and a proxy on an
idle guest is still restarted after six misses (browsers.recovers_when_stuck).

browsers.watch_holds_late_proxy creates a browser, keeps its two vCPUs busy (four busy loops in the guest, for
LOAD_S), and makes its proxy late: stopped (SIGSTOP) for LATE_S, longer than six asks, then let go (SIGCONT). It
asserts the proxy is the same process afterwards, that CDP answers through it, and that the guest log says the watch
held. Before this change the watch restarted it after about 30 s.
"""
import time

from core import Fail, Skip, check
from checks_browsers import _PROXY_PID, _cdp_version, _create_watched, _resolves, browsers_on

LATE_S = 45   # six asks with no answer take ~30 s: the old watch restarted the proxy inside this
LOAD_S = 75   # the busy loops end by themselves; the check waits for the watch to see the proxy answer
HELD = "late under CPU starvation"
# Four busy loops in their own session (an exec reaps its children), each ending after LOAD_S.
BURN = f"for i in 1 2 3 4; do setsid -f timeout {LOAD_S} sh -c 'while :; do :; done' </dev/null >/dev/null 2>&1; done; echo burning"
CPU_SOME = "awk '/^some/ {sub(\"avg10=\", \"\", $2); print int($2)}' /proc/pressure/cpu"


def verdict(before, after, held_lines, version):
    """What is wrong after the late proxy was let go, or None. before/after: the proxy's pid; held_lines: the guest log's
    count of the watch's held line; version: Browser.getVersion's product through the CDP URL ('' unchecked)."""
    if not before or not after:
        return f"no CDP proxy process (before {before!r}, after {after!r})"
    if after != before:
        return f"the watch restarted the late proxy under CPU starvation (pid {before} -> {after})"
    if held_lines < 1:
        return "the guest log has no line of the watch holding a late proxy"
    if version is not None and "Chrome" not in version:
        return f"CDP does not answer through the URL after the proxy was let go ({version!r})"
    return None


@check("browsers.watch_holds_late_proxy", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_watch_holds_late_proxy(ctx):
    """A browser whose guest is starved for CPU and whose CDP proxy answers nothing for 45 s keeps that proxy: the
    watch holds it, says so, and CDP answers through it once it is let go."""
    with browsers_on(ctx):
        bid, sid, url = _create_watched(ctx)
        try:
            if ctx.exec(sid, f"grep -c '{HELD}' /run/pt-browser/watch.sh 2>/dev/null; true")[0].strip() in ("", "0"):
                raise Skip("the browser runs an image from before the watch held a late proxy (the current one is building)")
            before = ctx.exec(sid, _PROXY_PID, check_rc=False)[0].split()
            if len(before) != 1:
                raise Fail(f"want one CDP proxy process, found {before}")
            ctx.exec(sid, BURN)
            time.sleep(12)  # cpu "some" pressure is an average over 10 s
            ctx.metric("cpu_some_avg10", ctx.exec(sid, CPU_SOME, check_rc=False)[0].strip())
            ctx.exec(sid, f"kill -STOP {before[0]}")
            time.sleep(LATE_S)
            ctx.exec(sid, f"kill -CONT {before[0]}")
            time.sleep(20)  # the watch's next ask answers
            after = ctx.exec(sid, _PROXY_PID, check_rc=False)[0].split()
            held = ctx.exec(sid, f"grep -c '{HELD}' /var/log/pt-app.log; true", check_rc=False)[0].strip()
            version = _cdp_version(url) if url and _resolves(url) else None
            why = verdict(before[0], after[0] if len(after) == 1 else None, int(held or 0), version)
            ctx.metric("held_lines", int(held or 0))
            if why:
                raise Fail(why)
        finally:
            ctx.exec(sid, f"kill -CONT $({_PROXY_PID}) 2>/dev/null; true", check_rc=False)
            ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)
