"""A volume grows a size class on demand: past half full, the next writable mount opens on the next class."""
import gutil as g
from checks_deep_volumes import _VOL, Vols, mount_of, sandbox_commit, wait_mounted
from core import Fail, Skip, check, clock

GIB = 1024 ** 3
CLASSES_GIB = (10, 50, 100, 250, 500, 1024)


def size_of(ctx, v):
    code, b, _ = ctx.req("GET", f"/v1/volumes/{v}")
    if code != 200 or not isinstance((b or {}).get("size_limit_bytes"), int):
        raise Fail(f"GET volume {v} -> {code}: {str(b)[:160]}")
    return b["size_limit_bytes"]


def fs_bytes(ctx, sid, path):
    out, _, _ = ctx.exec(sid, f"df -B1 --output=size {path} | tail -1")
    return int(out.strip())


@check('volume.grows_at_mount_when_half_full', 'volume', kind='correctness', cost='heavy')
def grows_at_mount_when_half_full(ctx):
    """A volume past half full moves one size class at its next writable mount; its files and their bytes stay."""
    code, lim, _ = ctx.req("GET", "/v1/volumes/limits")
    ceiling = (lim or {}).get("max_bytes_per_volume")
    if code != 200 or not isinstance(ceiling, int):
        raise Fail(f"GET /v1/volumes/limits -> {code}: {str(lim)[:160]}")
    with _VOL:
        vols = Vols(ctx)
        try:
            v, _ = vols.make('grow')
            size = size_of(ctx, v)
            nxt = next((c * GIB for c in CLASSES_GIB if c * GIB > size), None)
            if nxt is None or nxt > ceiling:
                raise Skip(f"this org's volumes cannot grow: made at {size // GIB} GiB, ceiling {ceiling // GIB} GiB")
            a, _ = ctx.create(volumes={'/data': {'volume': v}})
            ma = mount_of(ctx, a, '/data')
            wait_mounted(ctx, a, ma['id'])
            # Past half the class without writing it: allocated space counts as data.
            fill = size // 2 + GIB
            want = ctx.exec(a, f"fallocate -l {fill} /data/fill.bin && head -c 4M /dev/urandom > /data/keep.bin "
                               f"&& sha256sum /data/keep.bin | cut -d' ' -f1", timeout_ms=180000)[0].strip()
            sandbox_commit(ctx, a, ma['id'])
            ctx.delete(a)
            # A volume grows only once no other writer holds it: wait for the first mount to end.
            g.until(lambda: (ctx.req("GET", f"/v1/volumes/{v}")[1] or {}).get("live_mounts") == 0, 120, 2, f"{v} with no live mount")
            if size_of(ctx, v) != size:
                raise Fail(f"{v} grew before any mount asked: {size_of(ctx, v)} bytes")
            # The writer has left; a new writable mount opens on the next class.
            t0 = clock()
            b, _ = ctx.create(volumes={'/data': {'volume': v}})
            mb = mount_of(ctx, b, '/data')
            wait_mounted(ctx, b, mb['id'])
            ctx.time('create_with_grow_to_mounted', (clock() - t0) * 1000)
            grown = size_of(ctx, v)
            if grown != nxt:
                raise Fail(f"{v} is {grown} bytes after a mount at {fill} of {size}, want {nxt}")
            fs = fs_bytes(ctx, b, '/data')
            if fs <= size:
                raise Fail(f"the guest's ext4 on /data is {fs} bytes, not grown past {size}")
            got = ctx.exec(b, "sha256sum /data/keep.bin | cut -d' ' -f1; stat -c %s /data/fill.bin")[0].split()
            if got != [want, str(fill)]:
                raise Fail(f"after the grow /data holds {got!r}, want {[want, str(fill)]!r}")
            code, hist, _ = ctx.req("GET", f"/v1/volumes/{v}/commits?limit=5")
            grew = [c for c in (hist or {}).get("commits") or [] if (c.get("stats") or {}).get("grown_from_bytes") == size]
            if not grew or grew[0].get("kind") != 'restore':
                raise Fail(f"no restore commit with stats.grown_from_bytes={size} in {str(hist)[:240]}")
            ctx.note(f"{v}: {size // GIB} -> {grown // GIB} GiB at mount, guest ext4 {fs // GIB} GiB")
        finally:
            vols.cleanup()
