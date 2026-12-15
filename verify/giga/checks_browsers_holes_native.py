"""A fresh browser's restore has its snapshot's holes served by the kernel, not by Cloud Hypervisor's fault handler
(flags.restore_holes_native, org override `restoreHolesNative`; hosts/host-agent holes_native.go, CH patch 0013).

An on-demand restore registers all of guest RAM with CH's userfaultfd, so the first touch of a snapshot hole (a page
the guest never touched before the snapshot: zero) is a round trip through CH's single fault handler thread, 4 KiB at a
time. A restored guest takes its fresh memory from those holes: on Prod us-node1 (EPYC 7452, 2026-12-15) each browser
restore took 4.1-4.6k of them while Chromium started. With the org's restoreHolesNative on, the host asks CH (a marker
beside the clone's memory-ranges) to register only the image's data, and the kernel serves the holes.

browsers.holes_native turns the org's `restoreHolesNative` override on with the target's operator credential (put back
as it was after) and makes ROUNDS fresh browsers (console_events, which no warm-pool bucket serves, so each is a
restore). Each one's host-agent `holes-native` line must be there (what tells the setting on from off: off, the control
plane sends no holesNative and the agent logs none). When it says `on`, the browser's CH log must say how many data
spans it registered and that it registered less than the whole image, and the guest's memory must be whole: no kernel
BUG/Oops/general protection fault in its log, and Chromium's binary read through the guest's page cache (restored
memory) hashes the same as read from its disk with O_DIRECT. A host whose CH lacks 0013 logs `off(ch cannot)`, and the
restore that records its template's wake-up list `off(recording the wake-up list)`: both pass (the setting reached
the host and the host told why it did not apply), and the result counts how many restores were `on`. A create the
host booted cold (no restoreClone TOTAL line) is not a restore and is noted; none a restore at all is a Skip. The
probe's file is one the browser template keeps in its page cache (image.ts READ_CHROMIUM). Each browser's first CDP WebSocket open is
timed (cdp_first_open), not judged. No operator credential: Skip (the setting is per org and off by default). No host
access: the opens are measured and timed, then Skip, as nothing else tells the setting on from off.
"""
import re
import shlex
import time

import gutil as g
from checks_browsers import _operator_key, _resolves, browsers_on, failure_metric
from checks_browsers_first_cdp import _open
from core import Fail, Skip, check

FIELD = "restoreHolesNative"
ROUNDS = 3
SETTLE_S = 60  # app_config refreshes every 20 s on every control-plane node (config.ts REFRESH_MS)
LINE_WAIT_S = 30
READ_OK = "__journal_read__"
AGENT = re.compile(r"\[perf\] (sbx_[0-9A-Za-z]+) holes-native (on|off\([^)]*\))")
RESTORE = re.compile(r"\[perf\] (sbx_[0-9A-Za-z]+) restoreClone TOTAL=")
PASSING_OFF = ("off(ch cannot)", "off(recording the wake-up list)")
# Run as root in the browser's guest: kernel faults since boot, and Chromium's binary hashed through the page cache
# (guest memory the restore installed) and from the disk, past the page cache.
INTEGRITY = ("d=$(dmesg 2>/dev/null | grep -ciE 'BUG:|Oops|general protection fault|kernel panic'); "
             "f=/opt/chrome-for-testing/chromium; a=$(sha256sum < $f | cut -c1-64); "
             "b=$(dd if=$f iflag=direct bs=4M 2>/dev/null | sha256sum | cut -c1-64); echo \"integrity faults=$d cache=$a disk=$b\"")
INTEGRITY_LINE = re.compile(r"integrity faults=(\d+) cache=([0-9a-f]{64}) disk=([0-9a-f]{64})")
CH = re.compile(r"UFFD restore: holes served by the kernel: registered (\d+) data span\(s\), (\d+) of (\d+) bytes "
                r"\((\d+) region\(s\) whole\); (\d+) of (\d+) wake-up pages kept")
_sleep = time.sleep  # a seam for the offline run (test_browsers_holes_native.py)


def parse_agent(out, sid):
    """sid's holes-native decision ("on" or "off(<why>)"), or None."""
    for line in (out or "").splitlines():
        m = AGENT.search(line)
        if m and m.group(1) == sid:
            return m.group(2)
    return None


def parse_ch(out):
    """(spans, registered bytes, image bytes, whole regions, wake-up pages kept, listed) from a CH log, or None."""
    m = CH.search(out or "")
    return tuple(int(x) for x in m.groups()) if m else None


def parse_integrity(out):
    """(kernel faults, page-cache hash, disk hash) from the INTEGRITY probe's output, or None."""
    m = INTEGRITY_LINE.search(out or "")
    return (int(m.group(1)), m.group(2), m.group(3)) if m else None


def integrity_verdict(seen):
    """What is wrong with a restored guest's memory by the INTEGRITY probe, or None."""
    if seen is None:
        return "the guest's integrity probe printed nothing"
    faults, cache, disk = seen
    if faults:
        return f"the guest's kernel logged {faults} BUG/Oops/general protection lines"
    if cache != disk:
        return f"Chromium's binary hashes {cache[:12]} through the page cache and {disk[:12]} from its disk: restored memory differs"
    return None


def verdict(decision, ch):
    """What is wrong with one restore's holes-native lines, or None."""
    if decision is None:
        return "its host-agent logged no holes-native line (an agent without holes_native.go, or no holesNative sent)"
    if decision != "on":
        return None if decision in PASSING_OFF else f"the agent did not ask CH: {decision}"
    if ch is None:
        return "the agent asked CH, and its log has no 'holes served by the kernel' line (a CH without 0013?)"
    spans, registered, total, whole, _kept, _listed = ch
    if spans < 1 or whole or registered >= total:
        return f"CH registered {registered} of {total} bytes in {spans} span(s), {whole} region(s) whole: the holes were not left out"
    return None


def _patch(ctx, admin, org, body):
    code, b, _ = ctx.req("PATCH", f"/internal/admin/org-overrides/{g.q(org)}", body, retry_503=False,
                         headers={"Authorization": f"Bearer {admin}"})
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"PATCH /internal/admin/org-overrides/{org} {body} -> {code}: {str(b)[:200]}")
    return b


def _host(ctx, sid):
    """(sid's holes-native decision, its CH log's holes line, whether it was a restore); raises Skip without host
    access or when the journal could not be read (ssh or sudo refused)."""
    q = shlex.quote(sid)
    out = g.host_ssh("J=$(sudo -n journalctl -u platinum-host-agent --since '-15min' --no-pager -o cat) && "
                     f"echo {READ_OK} && printf '%s\\n' \"$J\" | grep -F -- {q} | grep -E 'holes-native|restoreClone TOTAL='; "
                     f"sudo -n grep -a -F 'holes served by the kernel' /var/platinum/data/vms/{q}/ch.log 2>/dev/null || true",
                     timeout=60, ctx=ctx, sid=sid) or ""
    if READ_OK not in out:
        raise Skip(f"{sid}'s host-agent journal was not read (ssh or sudo refused: {out.strip()[:120]!r})")
    restored = any((m := RESTORE.search(line)) and m.group(1) == sid for line in out.splitlines())
    return parse_agent(out, sid), parse_ch(out), restored


def _integrity(ctx, sid):
    """The INTEGRITY probe's reading in sid's guest."""
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{g.q(sid)}/exec", {"cmd": ["sh", "-c", INTEGRITY], "timeout_ms": 60000},
                         timeout=120, retry_503=False)
    out = ((b.get("result") or b).get("stdout") if isinstance(b, dict) else "") if code == 200 else ""
    return parse_integrity(out)


@check("browsers.holes_native", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_holes_native(ctx):
    """With the org's holes served natively, each fresh browser's restore carries the decision, and one whose CH was
    asked registered only the image's data."""
    with browsers_on(ctx), failure_metric(ctx):
        admin = _operator_key(ctx)
        if not admin:
            raise Skip("needs the operator key (meta.admin_key_file): restoreHolesNative is per org and off by default")
        code, me, _ = ctx.req("GET", "/v1/auth/me", retry_503=False)
        org = (me or {}).get("orgId") if code == 200 and isinstance(me, dict) else None
        if not org:
            raise Fail(f"GET /v1/auth/me -> {code}: {str(me)[:160]}")
        old, put_back, host_note = None, None, None
        firsts, seen, on = [], [], 0
        try:
            patched = _patch(ctx, admin, org, {"set": {FIELD: True}})
            old = patched.get("old") or {}
            _sleep(SETTLE_S)
            for n in range(ROUNDS):
                ctx.reserve()
                code, b, _ = ctx.req("POST", "/v1/browsers", {"name": f"giga-holes-native-{n}", "console_events": True},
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
                            if (decision and (decision != "on" or ch)) or time.monotonic() >= deadline:
                                break
                            _sleep(2)
                        if not restored:
                            ctx.note(f"{sid} was not a restore (no restoreClone TOTAL line): not counted")
                            continue
                        bad = verdict(decision, ch)
                        if bad:
                            raise Fail(f"{sid}: {bad}")
                        integrity = None
                        if decision == "on":
                            on += 1
                            integrity = _integrity(ctx, sid)
                            bad = integrity_verdict(integrity)
                            if bad:
                                raise Fail(f"{sid}: {bad}")
                        seen.append({"decision": decision, "ch": list(ch) if ch else None,
                                     "integrity": "whole" if integrity else None})
                    except Skip as e:
                        host_note = str(e)
                finally:
                    # Deleted only now: the CH log is read before the teardown removes the jail.
                    ctx.req("DELETE", f"/v1/browsers/{b['id']}", timeout=120)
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
            raise Skip(f"opens measured (first {firsts} ms), but the host side was not read ({host_note}): "
                       "without the agent's line the setting on cannot be told from off")
        if not seen:
            raise Skip(f"opens measured (first {firsts} ms), but no create was a restore of a template capture: "
                       "nothing told the setting on from off")
        if not on:
            ctx.note("no restore had its holes served natively: every host's CH lacks 0013, or each restore recorded a list")
        return {"first_open_ms": firsts, "restores": seen, "on": on}
