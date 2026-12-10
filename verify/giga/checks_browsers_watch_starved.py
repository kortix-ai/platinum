"""The guest watch under CPU starvation (apps/api/src/browsers/image.ts WATCH_SH): a CDP proxy that is late but alive is
never restarted while the guest is starved for CPU.

23 browsers at once on one Dev host (2026-12-10, 2 vCPU each, steal about 70% of the guests' time) left the proxy
unanswered for six 5 s asks in a row 4 to 7 times in 207 benchmark loops, and each restart dropped its client's
session. The watch now holds an ask without an answer while cpu "some" pressure is 50% or more (or steal 20% or more)
and the proxy's port still takes a connection; 180 s with no answer at all is a hang either way, and a proxy on an
idle guest is still restarted after six misses (browsers.recovers_when_stuck).

browsers.watch_holds_late_proxy creates a browser, keeps its vCPUs busy (two busy loops per vCPU, for LOAD_S) until
its cpu "some" pressure reaches the watch's threshold, and makes its proxy late: stopped (SIGSTOP) for LATE_S, longer than six asks, then let go (SIGCONT). It
asserts the proxy is the same process afterwards, that CDP answers through it, and that the guest log says the watch
held. Before this change the watch restarted it after about 30 s.
"""
import time

from core import Fail, Skip, check
from checks_browsers import _PROXY_PID, _cdp_version, _create_watched, _resolves, browsers_on

LATE_S = 45   # six asks with no answer take ~30 s: the old watch restarted the proxy inside this
LOAD_S = 110  # the busy loops end by themselves: past the wait for pressure (up to 30 s), the late window and the answer after it
HELD = "late under CPU starvation"
# Two busy loops per online vCPU, each in its own session (an exec reaps its children), each ending after LOAD_S.
BURN = (f"n=$(( $(nproc) * 2 )); i=0; while [ $i -lt $n ]; do setsid -f timeout {LOAD_S} sh -c 'while :; do :; done' "
        "</dev/null >/dev/null 2>&1; i=$((i + 1)); done; echo burning $n")
CPU_SOME = "awk '/^some/ {sub(\"avg10=\", \"\", $2); print int($2)}' /proc/pressure/cpu"
# The watch's threshold (image.ts WATCH_HOLD_CPU_SOME): the check proves the guest starved before it stops the proxy.
STARVED_SOME = 50
HELD_COUNT = f"cat /var/log/pt-app.log.1 /var/log/pt-app.log 2>/dev/null | grep -c '{HELD}'; true"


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
            held0 = int(ctx.exec(sid, HELD_COUNT, check_rc=False)[0].strip() or 0)
            ctx.exec(sid, BURN)
            some = 0
            for _ in range(10):  # cpu "some" pressure is an average over 10 s
                time.sleep(3)
                some = int(ctx.exec(sid, CPU_SOME, check_rc=False)[0].strip() or 0)
                if some >= STARVED_SOME:
                    break
            ctx.metric("cpu_some_avg10", some)
            if some < STARVED_SOME:
                raise Fail(f"the check did not starve the guest: cpu some {some}% after 30 s of busy loops, the watch holds at {STARVED_SOME}%")
            ctx.exec(sid, f"kill -STOP {before[0]}")
            time.sleep(LATE_S)
            ctx.exec(sid, f"kill -CONT {before[0]}")
            time.sleep(20)  # the watch's next ask answers
            after = ctx.exec(sid, _PROXY_PID, check_rc=False)[0].split()
            held = int(ctx.exec(sid, HELD_COUNT, check_rc=False)[0].strip() or 0) - held0
            version = _cdp_version(url) if url and _resolves(url) else None
            why = verdict(before[0], after[0] if len(after) == 1 else None, held, version)
            ctx.metric("held_lines", held)
            if why:
                raise Fail(why)
        finally:
            ctx.exec(sid, f"kill -CONT $({_PROXY_PID}) 2>/dev/null; true", check_rc=False)
            ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)
