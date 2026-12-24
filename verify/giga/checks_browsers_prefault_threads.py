"""A fresh browser's restore prefaults its memory on as many threads as its host asks for, and on one, as before, when
the host asks for none (host env PT_CH_PREFAULT_THREADS, off by default; hosts/host-agent prefault_threads.go, CH patch
0014).

An on-demand restore returns while CH's background prefault still installs the snapshot (the rest of the wake-up list,
then a sweep of every data page) on one thread: CPU bound where the image is in the page cache, p50 807 ms on Prod
us-node1 (EPYC 7452) against 202 ms on the OVH host for the browser template (2026-12-23), and the client's first CDP
WebSocket lands in that window. A host with PT_CH_PREFAULT_THREADS=N leaves CH a marker beside the clone's
memory-ranges, and CH shares the prefault out over N threads.

browsers.prefault_threads makes ROUNDS fresh browsers (console_events, which no warm-pool bucket serves, so each is a
restore) and reads, for each, its host-agent's `prefault-threads` line and its CH log, once the prefault is done:
  - a host that asks for N (the agent logs `prefault-threads N`): CH must say the prefault runs on N threads, log ONE
    "prefault done" line (the host parses it: kill gate, snapshot gate, CPU headroom), and the guest's memory must be
    whole (browsers.holes_native's integrity probe: no kernel BUG/Oops, Chromium's binary the same through the page
    cache as from its disk);
  - a host with the setting off (no agent line: every host by default): CH must log no thread count and ONE "prefault
    done": the restore is the one it was;
  - `off(ch cannot)` (a CH without 0014) and `off(recording the wake-up list)` pass, as off.
Any other `off(...)` (the agent could not write the marker) fails. Each browser's first CDP WebSocket open is timed
(cdp_first_open), not judged. A create the host booted cold (no restoreClone TOTAL line) is not counted; none a restore
is a Skip, and so is no host access (nothing else tells what the host asked for).
"""
import re
import shlex
import time

import gutil as g
from checks_browsers import _resolves, browsers_on, failure_metric
from checks_browsers_first_cdp import _open
from checks_browsers_holes_native import _integrity, integrity_verdict
from core import Fail, Skip, check

ROUNDS = 2
LINE_WAIT_S = 30
READ_OK = "__journal_read__"
AGENT = re.compile(r"\[perf\] (sbx_[0-9A-Za-z]+) prefault-threads (\d+|off\([^)]*\))")
RESTORE = re.compile(r"\[perf\] (sbx_[0-9A-Za-z]+) restoreClone TOTAL=")
CH = re.compile(r"chlog threads=(\d*) done=(\d*)")
PASSING_OFF = ("off(ch cannot)", "off(recording the wake-up list)")
_sleep = time.sleep  # a seam for the offline run (test_browsers_prefault_threads.py)


def parse_agent(out, sid):
    """sid's prefault-threads decision (the thread count as a string, or "off(<why>)"), or None: the host asked for none."""
    for line in (out or "").splitlines():
        m = AGENT.search(line)
        if m and m.group(1) == sid:
            return m.group(2)
    return None


def parse_ch(out):
    """(threads CH said the prefault runs on, or 0 for no such line; how many "prefault done" lines) from the probe's
    summary of a CH log, or None when the log was not read."""
    m = CH.search(out or "")
    if not m or m.group(2) == "":
        return None
    return int(m.group(1) or 0), int(m.group(2))


def verdict(decision, ch):
    """What is wrong with one restore's prefault, by its agent's decision and its CH log, or None."""
    if ch is None:
        return "its CH log was not read"
    threads, done = ch
    if done != 1:
        return (f"its CH logged {done} 'prefault done' lines: the host parses exactly one"
                if done else f"its CH logged no 'prefault done' in {LINE_WAIT_S} s")
    if decision is None or decision in PASSING_OFF:
        return None if threads == 0 else f"the host asked for one thread ({decision or 'no line'}), CH ran {threads}"
    if decision.startswith("off("):
        return f"the agent did not ask CH: {decision}"
    if threads != int(decision):
        return f"the host asked for {decision} threads, CH said {threads or 'nothing'}"
    return None


def _host(ctx, sid):
    """(sid's prefault-threads decision, its CH log's summary, whether it was a restore); raises Skip without host
    access or when the journal could not be read (ssh or sudo refused)."""
    q = shlex.quote(sid)
    log = shlex.quote(f"/var/platinum/data/vms/{sid}/ch.log")
    out = g.host_ssh("J=$(sudo -n journalctl -u platinum-host-agent --since '-15min' --no-pager -o cat) && "
                     f"echo {READ_OK} && printf '%s\\n' \"$J\" | grep -F -- {q} | grep -E 'prefault-threads|restoreClone TOTAL='; "
                     f"if sudo -n test -r {log}; then "
                     f"echo \"chlog threads=$(sudo -n grep -a -o 'the prefault runs on [0-9]* threads' {log} | head -1 | tr -dc 0-9)"
                     f" done=$(sudo -n grep -a -c 'UFFD handler: prefault done' {log})\"; fi",
                     timeout=60, ctx=ctx, sid=sid) or ""
    if READ_OK not in out:
        raise Skip(f"{sid}'s host-agent journal was not read (ssh or sudo refused: {out.strip()[:120]!r})")
    restored = any((m := RESTORE.search(line)) and m.group(1) == sid for line in out.splitlines())
    return parse_agent(out, sid), parse_ch(out), restored


@check("browsers.prefault_threads", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_prefault_threads(ctx):
    """Each fresh browser's restore prefaults on the threads its host asks for (one when none), logs one "prefault
    done", and keeps its memory whole."""
    with browsers_on(ctx), failure_metric(ctx):
        host_note, firsts, seen, on = None, [], [], 0
        for n in range(ROUNDS):
            ctx.reserve()
            code, b, _ = ctx.req("POST", "/v1/browsers", {"name": f"giga-prefault-threads-{n}", "console_events": True},
                                 timeout=240, retry_503=False)
            if code == 503 and isinstance(b, dict) and b.get("code") == "browser_template_unavailable":
                raise Skip("the browser template is still being built on this target")
            if code != 201 or not isinstance(b, dict) or b.get("status") != "running" or not b.get("cdp_url"):
                raise Fail(f"browser create -> {code}: {str(b)[:200]}")
            sid = b["sandbox_id"]
            try:
                try:
                    first, _ = _open(b["cdp_url"])
                except OSError:
                    if not _resolves(b["cdp_url"]):
                        raise Skip("the browser's preview host does not resolve from this runner")
                    raise
                firsts.append(first)
                ctx.time("cdp_first_open", first)
                if host_note is not None:
                    continue
                try:
                    deadline = time.monotonic() + LINE_WAIT_S
                    while True:
                        decision, ch, restored = _host(ctx, sid)
                        if (ch and ch[1]) or time.monotonic() >= deadline:
                            break
                        _sleep(2)
                    if not restored:
                        ctx.note(f"{sid} was not a restore (no restoreClone TOTAL line): not counted")
                        continue
                    bad = verdict(decision, ch)
                    if bad:
                        raise Fail(f"{sid}: {bad}")
                    integrity = None
                    if decision and decision.isdigit():
                        on += 1
                        integrity = _integrity(ctx, sid)
                        bad = integrity_verdict(integrity)
                        if bad:
                            raise Fail(f"{sid}: {bad}")
                    seen.append({"decision": decision or "off", "threads": ch[0],
                                 "integrity": "whole" if integrity else None})
                except Skip as e:
                    host_note = str(e)
            finally:
                # Deleted only now: the CH log is read before the teardown removes the jail.
                ctx.req("DELETE", f"/v1/browsers/{b['id']}", timeout=120)
        if host_note:
            raise Skip(f"opens measured (first {firsts} ms), but the host side was not read ({host_note}): "
                       "without the agent's line and CH's log the threads asked for cannot be told")
        if not seen:
            raise Skip(f"opens measured (first {firsts} ms), but no create was a restore of a template capture")
        if not on:
            ctx.note("no host asked for prefault threads (PT_CH_PREFAULT_THREADS off, the default): one thread, as before")
        return {"first_open_ms": firsts, "restores": seen, "on": on}
