"""A browser's root disk has no journal barriers, so a fresh browser's first page does not wait on fsyncs.

Chromium fsyncs its profile files as a fresh browser starts and as its first page loads, and in a
restored guest each flush waited behind the disk's reads: a first page's request left 0.6 s (median)
and up to 8.2 s after the navigation began, its threads in D on jbd2_log_wait_commit (Dev, 2026-12-06,
direct browsers, 12 sites). The browser supervisor remounts / with barrier=0 before the template's
capture (apps/api/src/browsers/image.ts ROOT_NO_BARRIER), so every restore keeps it. The check creates
a browser and reads, in the guest, the root mount's options, whether its supervisor carries the
remount, and how long one 4 KiB write with fsync takes (reported, not judged). A guest whose
supervisor predates the remount (a template from before the change, which serves creates while the
current one builds) is skipped, so an old template never passes.
"""
import os
import re

from checks_browsers import browsers_on, failure_metric
from core import Fail, Skip, check, clock


def guest_disk(mounts="/proc/mounts", proc="/proc", scratch="/var/lib/platinum-browser"):
    """The guest script: the root mount's options, whether a supervisor carries the remount, and one
    fsync's time in ms. The bracket keeps the pattern from matching the exec's own shell."""
    return (
        f"awk '$2 == \"/\" {{ print \"root=\" $4 }}' {mounts}; "
        f"if grep -qae 'remount,b[a]rrier=0' {proc}/[0-9]*/cmdline 2>/dev/null; then echo sup=remount; else echo sup=none; fi; "
        f"f={scratch}/.pt-fsync-$$; s=$(date +%s%N); dd if=/dev/zero of=$f bs=4k count=1 conv=fsync 2>/dev/null; "
        f"e=$(date +%s%N); rm -f $f; echo fsync_ms=$(( (e - s) / 1000000 )); true"
    )


GUEST_DISK = guest_disk()


def parse_disk(out):
    """{'root': [options], 'sup': 'remount'|'none', 'fsync_ms': int} from GUEST_DISK's output; the
    first root line wins (an overmount would print another)."""
    got = {}
    for line in str(out).splitlines():
        m = re.fullmatch(r"\s*(root|sup|fsync_ms)=(\S*)\s*", line)
        if not m or m.group(1) in got:
            continue
        k, v = m.group(1), m.group(2)
        got[k] = v.split(",") if k == "root" else int(v) if k == "fsync_ms" and v.isdigit() else v
    return got


def verdict(d):
    """None when the root disk has no barriers; else why the check fails, or 'skip: why'."""
    if "root" not in d:
        return "no root mount in /proc/mounts"
    if "nobarrier" in d["root"] or "barrier=0" in d["root"]:
        return None
    if d.get("sup") != "remount":
        return "skip: served by a template from before the remount; the current template is still building"
    return f"the root disk keeps its journal barriers ({','.join(d['root'])})"


@check("browsers.root_no_barrier", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_root_no_barrier(ctx):
    with browsers_on(ctx), failure_metric(ctx):
        ctx.reserve()
        t0 = clock()
        code, made, _ = ctx.req("POST", "/v1/browsers", {"name": f"giga-disk-{os.urandom(4).hex()}"}, timeout=240, retry_503=False)
        if code == 503 and isinstance(made, dict) and made.get("code") == "browser_template_unavailable":
            raise Skip("the browser template is not ready on this target")
        sid = made.get("sandbox_id") if isinstance(made, dict) else None
        if sid:
            ctx.adopt(sid)
        if code != 201 or not isinstance(made, dict) or made.get("status") != "running" or not sid:
            raise Fail(f"create -> {code}: {str(made)[:200]}")
        ctx.time("browser_create", (clock() - t0) * 1000)
        try:
            out, _, _ = ctx.exec(sid, GUEST_DISK, timeout_ms=20000)
            d = parse_disk(out)
            ctx.metric("root_mount", ",".join(d.get("root", [])))
            if "fsync_ms" in d:
                ctx.metric("fsync_4k_ms", d["fsync_ms"])
            why = verdict(d)
            if why and why.startswith("skip: "):
                raise Skip(why[6:])
            if why:
                raise Fail(why)
        finally:
            ctx.req("DELETE", f"/v1/browsers/{made['id']}", timeout=120)
