"""A volume of the largest size class (10 PiB) through the API: create, mount, write and commit, then
mount it in a second sandbox and read the file back.

The class is reached only by an org override (config.ts volSizeClass), so the check sets the bench
org's volMaxGiB through the admin API for its run and puts the old value back afterwards. It holds the
volume lock: no other volume check creates a volume while the override is in place. The empty image
of the class is built on its first create (the create answers 503 until it exists).
"""
import os
import time

import gutil as g
from checks_deep_volumes import _VOL, Vols, get, mount_of, sandbox_commit, sha, wait_mounted
from core import Fail, Skip, check, clock

GIB = 1024 ** 3
MIB = 1024 * 1024
CLASS_GIB = 10485760  # 10 PiB, the largest size class (config.ts VOL_SIZE_CLASSES_GIB)


def _create(ctx, vols, tag, timeout=600):
    """POST /v1/volumes for a block volume (a size class is a block image; a shared volume has none), waiting out the 503 a class's first create answers while its empty image is built."""
    name = f"giga-{tag}-{os.urandom(4).hex()}"
    t0, end = clock(), time.time() + timeout
    while True:
        code, b, _ = ctx.req("POST", "/v1/volumes", {"name": name, "type": "block"}, timeout=90, retry_503=False)
        if code == 201 and isinstance(b, dict) and b.get("name") == name:
            vols.names.append(b.get("id") or name)
            ctx.time("big_volume_create", (clock() - t0) * 1000)
            return b
        if code == 404:
            raise Skip(f"volumes are not enabled for this org on {ctx.t.name}")
        if code != 503 or time.time() > end:
            raise Fail(f"create volume {name} at the {CLASS_GIB} GiB class -> {code}: {str(b)[:200]}")
        time.sleep(5)


@check("volume.big_class_mount_commit_cold_read", "volume", kind="correctness", cost="heavy", needs=("fleet",))
def big_class_mount_commit_cold_read(ctx):
    """A 10 PiB volume (org override) is created with that size limit, mounts in a sandbox whose
    filesystem reports at least 9 PiB, commits a 16 MiB file, and a second sandbox's fresh mount reads
    the same bytes; the files API reads them too. Times the create, both mounts and the commit."""
    from checks_load_cp import admin_req
    if not g.admin_token(ctx):
        raise Skip("no admin token for this target: the size class needs an org override")
    org = (ctx.req("GET", "/v1/me")[1] or {}).get("orgId")
    if not org:
        raise Fail("GET /v1/me named no orgId")
    with _VOL:
        r = admin_req(ctx, "PATCH", f"/internal/admin/org-overrides/{g.q(org)}", {"set": {"volMaxGiB": CLASS_GIB}})
        if not isinstance(r, dict) or not r.get("ok"):
            raise Fail(f"PATCH org-overrides volMaxGiB={CLASS_GIB} -> {str(r)[:200]}")
        old = (r.get("old") or {}).get("volMaxGiB")
        vols = Vols(ctx)
        try:
            code, lim, _ = ctx.req("GET", "/v1/volumes/limits")
            if code == 200 and isinstance(lim, dict) and lim.get("max_bytes_per_volume") not in (None, CLASS_GIB * GIB):
                raise Fail(f"limits say max_bytes_per_volume={lim.get('max_bytes_per_volume')}, want {CLASS_GIB * GIB}")
            made = _create(ctx, vols, "big")
            vid = made.get("id") or made["name"]
            if made.get("size_limit_bytes") != CLASS_GIB * GIB:
                raise Fail(f"size_limit_bytes={made.get('size_limit_bytes')}, want {CLASS_GIB * GIB}")

            t0 = clock()
            a, _ = ctx.create(volumes={"/big": {"volume": vid}})
            ma = mount_of(ctx, a, "/big")
            if not ma:
                raise Fail(f"sandbox {a} lists no mount at /big")
            wait_mounted(ctx, a, ma["id"], timeout=180)
            ctx.time("big_mount_a", (clock() - t0) * 1000)
            out = ctx.exec(a, "stat -f -c '%b %S' /big")[0].split()
            fs_bytes = int(out[0]) * int(out[1]) if len(out) == 2 and all(x.isdigit() for x in out) else 0
            if fs_bytes < 9 * 1024 ** 5:
                raise Fail(f"the mounted filesystem holds {fs_bytes} bytes ({out}), want at least 9 PiB")
            ctx.note(f"mounted ext4: {fs_bytes} bytes")
            data_cmd = "head -c 16M /dev/urandom > /big/blob.bin && sha256sum /big/blob.bin | cut -d' ' -f1"
            want = ctx.exec(a, data_cmd)[0].strip()
            sandbox_commit(ctx, a, ma["id"])
            ctx.delete(a)

            t0 = clock()
            b, _ = ctx.create(volumes={"/big": {"volume": vid}})
            mb = mount_of(ctx, b, "/big")
            if not mb:
                raise Fail(f"sandbox {b} lists no mount at /big")
            wait_mounted(ctx, b, mb["id"], timeout=180)
            ctx.time("big_mount_b", (clock() - t0) * 1000)
            t0 = clock()
            got = ctx.exec(b, "sha256sum /big/blob.bin | cut -d' ' -f1", check_rc=False)[0].strip()
            ctx.time("big_cold_read_16mib", (clock() - t0) * 1000)
            if got != want:
                raise Fail(f"the second mount read sha {got[:16]!r}, the first wrote {want[:16]!r}")
            body = get(ctx, vid, "/blob.bin")[1]
            if sha(body) != want:
                raise Fail(f"the files API read {len(body)} bytes of /blob.bin that do not hash to what was written")
        finally:
            vols.cleanup()
            patch = {"set": {"volMaxGiB": old}} if old is not None else {"unset": ["volMaxGiB"]}
            back = admin_req(ctx, "PATCH", f"/internal/admin/org-overrides/{g.q(org)}", patch)
            if not isinstance(back, dict) or not back.get("ok"):
                ctx.note(f"the org override volMaxGiB was not restored: {str(back)[:200]}")
