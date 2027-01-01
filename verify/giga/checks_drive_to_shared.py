"""Drive to shared: a drive volume (block, sync_mode "drive") moved onto a shared volume in place,
while a sandbox has it mounted and writes to it (apps/api/src/vol/driveToShared.ts,
docs/internal/drive-to-shared.md).

Needs the target's admin token (the converter is an admin route) and a host that serves shared
volumes; skips without either.
"""
from __future__ import annotations

import time

from checks_deep_volumes import _VOL, Vols, mount_of, wait_mounted
from checks_load_cp import admin_req
from core import Fail, Skip, check, clock

MNT = "/drives"
SEED = (f"set -e; cd {MNT}; mkdir -p d/e w; echo hello > d/a.txt; printf secret > d/e/p.txt; chmod 600 d/e/p.txt; "
        "ln -sf a.txt d/link; head -c 2000000 /dev/urandom > d/e/bin.dat; "
        "i=0; while [ $i -lt 200 ]; do echo f$i > d/f$i; i=$((i+1)); done; sync")
TREE = (f"cd {MNT} && find . \\( -path ./w -o -path ./lost+found \\) -prune -o -printf '%y %m %p %l\\n' | sort; "
        "find . -path ./w -prune -o -type f -print0 | sort -z | xargs -0 md5sum")
WRITER = ("cd /root; rm -f ok.txt stop; setsid sh -c 'i=0; while [ ! -e /root/stop ]; do i=$((i+1)); "
          f"if echo $i >> {MNT}/w/log.txt 2>/dev/null; then echo $i >> /root/ok.txt; fi; sleep 0.02; done' "
          "</dev/null >/dev/null 2>&1 &")


def _convert(ctx, vid):
    r = admin_req(ctx, "POST", "/internal/admin/vol/drive-to-shared", {"volumes": [vid]})
    if not isinstance(r, dict) or not r.get("run_id"):
        if isinstance(r, dict) and "404" in str(r.get("error", "")):
            raise Fail(f"the drive-to-shared admin route is missing on {ctx.t.name}: {r}")
        raise Fail(f"start a drive-to-shared run -> {str(r)[:200]}")
    end = time.time() + 600
    while time.time() < end:
        run = admin_req(ctx, "GET", f"/internal/admin/vol/drive-to-shared/{r['run_id']}")
        if isinstance(run, dict) and run.get("state") != "running":
            outs = run.get("outcomes") or []
            if not outs:
                raise Fail(f"the run took no volume: {str(run)[:200]}")
            return outs[0]
        time.sleep(1)
    raise Fail("the drive-to-shared run did not finish in 600 s")


@check("volume.drive_to_shared.live", "volume", cost="heavy", serial=True, needs=("fleet",))
def drive_to_shared_live(ctx):
    """A drive mounted at /drives in a running sandbox, a writer appending every 20 ms. The admin
    run moves it onto a shared volume: the volume keeps its id and reads type "sharedfs", the
    guest's /drives is the shared mount with no restart, every write the writer saw succeed is in
    the file, and the tree (types, modes, links, md5 of every file) is what it was. A mount whose
    directory cannot be sealed, or that a process holds, answers "busy" and stays block: a skip.
    The drive's history survives the move: its commits are still listed (after the new ones) and
    a read at its old head commit answers the bytes it did.
    Metrics: drive_to_shared_pause_ms (the writers' pause), drive_to_shared_ms (the whole run)."""
    if admin_req(ctx, "GET", "/internal/admin/hosts.json") is None:
        raise Skip(f"needs the admin token of {ctx.t.name}: the converter is an admin route")
    with _VOL:
        vols = Vols(ctx)
        try:
            _, v = vols.make("d2s", type="block", sync_mode="drive")
            vid = v["id"]
            sid, _ = ctx.create()
            code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/volumes/_", {"volume": vid, "mount_path": MNT}, timeout=90)
            if code not in (201, 202) or not (b or {}).get("id"):
                raise Fail(f"attach the drive -> {code}: {str(b)[:160]}")
            wait_mounted(ctx, sid, b["id"], timeout=120)
            ctx.exec(sid, SEED, timeout_ms=120000)
            before, _, _ = ctx.exec(sid, TREE)
            # the drive's history as it stands, and one file's bytes at its head commit
            time.sleep(8)
            code, h0, _ = ctx.req("GET", f"/v1/volumes/{vid}/commits?limit=100")
            old = [c["id"] for c in (h0 or {}).get("commits") or []]
            if code != 200 or not old:
                raise Fail(f"the drive lists no commits before the move: {code} {str(h0)[:160]}")
            code, was, _ = ctx.req("GET", f"/v1/volumes/{vid}/files/content?path=/d/a.txt&at={old[0]}", raw=True)
            ctx.exec(sid, WRITER)
            time.sleep(3)
            t0 = clock()
            o = _convert(ctx, vid)
            ctx.metric("drive_to_shared_ms", round((clock() - t0) * 1000, 1))
            time.sleep(2)
            ctx.exec(sid, "touch /root/stop; sleep 1")
            if o.get("result") == "busy":
                raise Skip(f"the mount could not be switched live on {ctx.t.name}: {str(o.get('detail'))[:200]}")
            if o.get("result") == "blocked":
                raise Skip(f"not a candidate on {ctx.t.name}: {str(o.get('detail'))[:200]}")
            if o.get("result") != "converted":
                raise Fail(f"the run answered {o.get('result')} at {o.get('step')}: {str(o.get('detail'))[:300]}")
            ctx.metric("drive_to_shared_pause_ms", o.get("pauseMs") or 0)
            code, got, _ = ctx.req("GET", f"/v1/volumes/{vid}")
            if code != 200 or got.get("id") != vid or got.get("type") != "sharedfs":
                raise Fail(f"after the run the volume reads {code} id={got.get('id')} type={got.get('type')}, not {vid} sharedfs")
            mt, _, _ = ctx.exec(sid, f"grep ' {MNT} ' /proc/mounts")
            if "fuse" not in mt:
                raise Fail(f"the guest's {MNT} is not the shared mount: {mt.strip()[:160]}")
            ok, _, _ = ctx.exec(sid, "cat /root/ok.txt")
            log, _, _ = ctx.exec(sid, f"cat {MNT}/w/log.txt")
            lost = sorted(set(ok.split()) - set(log.split()), key=int)
            if lost:
                raise Fail(f"{len(lost)} acknowledged writes are not in the file after the switch: {lost[:10]}")
            ctx.metric("drive_to_shared_writes_ok", len(ok.split()))
            after, _, _ = ctx.exec(sid, TREE)
            if after != before:
                diff = sorted(set(before.splitlines()) ^ set(after.splitlines()))
                raise Fail(f"the tree changed across the switch: {diff[:6]}")
            # history: the old commits are still listed, after the new ones, and still read
            code, h1, _ = ctx.req("GET", f"/v1/volumes/{vid}/commits?limit=100")
            ids = [c["id"] for c in (h1 or {}).get("commits") or []]
            if [i for i in ids if i in old] != old:
                raise Fail(f"after the move the history lost or reordered the drive's commits: before {old[:5]}, after {ids[:8]}")
            code, now_, _ = ctx.req("GET", f"/v1/volumes/{vid}/files/content?path=/d/a.txt&at={old[0]}", raw=True)
            if code != 200 or now_ != was:
                raise Fail(f"a read at the drive's old commit {old[0]} answers {code}, not the bytes it had")
            code, c0, _ = ctx.req("GET", f"/v1/volumes/{vid}/commits/{old[-1]}")
            if code != 200 or (c0 or {}).get("id") != old[-1]:
                raise Fail(f"the drive's first commit {old[-1]} does not resolve after the move: {code}")
            m = mount_of(ctx, sid, MNT)
            if not m or m.get("state") != "mounted":
                raise Fail(f"the sandbox's mount at {MNT} reads {m}")
        finally:
            vols.cleanup()
