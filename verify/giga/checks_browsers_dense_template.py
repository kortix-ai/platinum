"""A fresh browser restores from a dense template rootfs.

Browser templates are platform templates (no org), so an org's templateDensify never reached them and their
rootfs kept the capture's holes and extents. Prod 2026-12-11: the headless template's rootfs had 2,338 extents
and one reflink of it took 144 ms (a dense capture 4 ms); under a burst the kernel ran those reflinks one at a
time and restore clone= reached p95 1,727 ms on a us-east host. The host agent now densifies every capture made
with the guest page cache kept, which is exactly a platform browser template.

Per fresh browser (console_events, which no warm-pool bucket serves, so it is a new restore), with host access:
  - its restoreClone TOTAL line reports clone= at most CLONE_MAX_MS;
  - every platform browser template on its host (a snapshot-template dir with page-cache-kept) whose densify
    is done has its rootfs fully allocated (no holes), the shape a reflink copies in one step.
"""
import re
import shlex

import gutil as g
from core import Fail, check
from checks_browsers import _create_running, browsers_on, failure_metric

N = 2
# A dense rootfs reflinks in about 5 ms on a host; a fragmented one in 100 ms or more (above). A restore that
# took longer than this was not cloning a dense template.
CLONE_MAX_MS = 60
CLONE_LINE = re.compile(r"restoreClone TOTAL=\d+ms ch=\d+ms clone=(\d+)ms")
# Each kept-cache capture's rootfs: "<dir> <apparent bytes> <allocated 512-byte blocks>", and whether a densify
# copy is still in flight beside it.
TEMPLATES = ("cd /var/platinum/data/snapshot-templates && for d in */; do d=${d%/}; [ -f $d/page-cache-kept ] || continue; "
             "f=$d/rootfs-template.ext4; [ -f $f ] || continue; busy=0; [ -e $d/.rootfs-template.densify.tmp ] && busy=1; "
             "echo $d $(stat -c '%s %b' $f) $busy; done")


def _clone_ms(ctx, sid):
    def read():
        out = g.host_ssh("sudo -n journalctl -u platinum-host-agent --since '-15min' --no-pager -o cat | "
                         f"grep -F '{sid} restoreClone TOTAL='", timeout=60, ctx=ctx, sid=sid)
        m = CLONE_LINE.search(out or "")
        return int(m.group(1)) if m else None
    return g.until(read, 20, 2, f"{sid}'s restoreClone TOTAL line in the host-agent journal")


@check("browsers.dense_template_clone", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_dense_template_clone(ctx):
    """A fresh browser's restore clones a dense template rootfs: clone= at most CLONE_MAX_MS, and every finished
    platform browser template on its host fully allocated. Reads the host (skipped on a target without host access)."""
    clones, sparse = [], []
    with browsers_on(ctx), failure_metric(ctx):
        for i in range(N):
            bid, sid, _ = _create_running(ctx, {"console_events": True})
            try:
                ms = _clone_ms(ctx, sid)
                clones.append(ms)
                for line in (g.host_ssh(f"sudo -n sh -c {shlex.quote(TEMPLATES)}", timeout=60, ctx=ctx, sid=sid) or "").splitlines():
                    parts = line.split()
                    if len(parts) != 4:
                        continue
                    name, apparent, blocks, busy = parts[0], int(parts[1]), int(parts[2]), parts[3] == "1"
                    if not busy and blocks * 512 < apparent:
                        sparse.append(f"{name}: {blocks * 512 >> 20} of {apparent >> 20} MiB allocated")
                ctx.note(f"browser {i} ({sid}): clone {ms} ms")
            finally:
                ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)
    if sparse:
        raise Fail("a platform browser template on the host is not dense: " + "; ".join(sorted(set(sparse))))
    slow = [ms for ms in clones if ms > CLONE_MAX_MS]
    if slow:
        raise Fail(f"a fresh browser's rootfs clone took {max(slow)} ms (over {CLONE_MAX_MS} ms): its template is not dense")
    return {"browsers": N, "clone_ms_max": max(clones)}
