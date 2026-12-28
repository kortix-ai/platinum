"""The change log of a drive (apps/api/src/vol/driveLog.ts): how one mount's small files reach the volume's other mounts
before their commit. A host reads it in pages of at most 4 MiB of file bytes."""
from __future__ import annotations

import time

from checks_deep_template import shared_template
from checks_deep_volumes import _VOL, Vols, mount_of, wait_mounted
from core import Fail, check, clock

FILES, SIZE = 288, 48 * 1024  # 13.5 MiB, each file small enough to travel in the log
WRITE = f"mkdir -p /data/%s && cd /data/%s && i=0; while [ $i -lt {FILES} ]; do head -c {SIZE} /dev/urandom > f$i; i=$((i+1)); done; sync"
TREE = "cd /data/%s 2>/dev/null && md5sum * | md5sum"


@check("volume.drive_log_pages", "volume", kind="correctness", cost="heavy", needs=("fleet",))
def drive_log_pages(ctx):
    """Two sandboxes mount one drive, and each writes 13.5 MiB of 48 KiB files at the same moment. The bytes that travel in the
    drive's change log (at most 4 MiB a commit) are more than one page, with each mount's own rows between the other's; the
    rest comes from the commits. Each sandbox then has the other's files, byte for byte, within 90 s and with no pull."""
    _, tpl = shared_template(ctx)
    with _VOL:
        vols = Vols(ctx)
        try:
            v, _ = vols.make("drivelog")
            boxes = {}
            for name in ("a", "b"):
                sid, _ = ctx.create(template=tpl, volumes={"/data": {"volume": v}})
                m = mount_of(ctx, sid, "/data")
                if not m:
                    raise Fail(f"no /data mount on {sid}")
                wait_mounted(ctx, sid, m["id"])
                boxes[name] = sid
            for name, sid in boxes.items():
                ctx.exec(sid, f"setsid sh -c '{WRITE % (name, name)}; touch /root/written' </dev/null >/dev/null 2>&1 &")
            t0, wanted = clock(), {}
            while len(wanted) < 2 or any(ctx.exec(boxes[to], TREE % name, check_rc=False)[0] != wanted[name] for name, to in (("a", "b"), ("b", "a"))):
                for name, sid in boxes.items():
                    if name not in wanted and ctx.exec(sid, "test -e /root/written", check_rc=False)[1] == 0:
                        wanted[name] = ctx.exec(sid, TREE % name)[0]
                if clock() - t0 > 90:
                    seen = {to: ctx.exec(boxes[to], f"ls /data/{name} 2>/dev/null | wc -l", check_rc=False)[0].strip() for name, to in (("a", "b"), ("b", "a"))}
                    raise Fail(f"after 90 s a sandbox still lacks the other's files or has other bytes: of {FILES}, seen {seen}, written {sorted(wanted)}")
                time.sleep(0.5)
            ctx.metric("drive_log_pages_s", round(clock() - t0, 1))
        finally:
            vols.cleanup()
