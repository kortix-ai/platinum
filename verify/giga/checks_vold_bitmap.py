"""A volume mount's epoch bitmap on its host: the file vold keeps the epoch's dirty set in
(mounts/<mount>/g<gen>/epoch-<n>.bitmap under the host's volume data dir). vold opens it in either
of two layouts, dense (PTVB: the whole image's bitsets, allocated at open) and leaf (PTVL: a header
and a directory, then one 4 KiB page per 64 MiB of image a write touched)."""
import hashlib
import re

import gutil as g
from checks_deep_volumes import _VOL, Vols, get, mount_of
from core import Fail, check

MIB = 1 << 20
UNITS_PER_BLOCK = 256  # 1 MiB blocks of 4 KiB units
LEAF_BLOCKS = 64
LEAF_BYTES = 4096
HEADER = 4096
MOUNTS = "/var/platinum/data/vol/mounts"


def _align4k(n):
    return (n + 4095) & ~4095


def dense_bytes(n_blocks):
    """The dense layout's file size, all of it allocated at open (bitmap.go bitmapLayout)."""
    words = (n_blocks * UNITS_PER_BLOCK + 63) // 64
    written = _align4k(HEADER + n_blocks)
    zero = _align4k(written + words * 8)
    return _align4k(zero + words * 8)


def leaf_layout(n_blocks):
    """(header and directory, file size) of the leaf layout (bitmap.go leafLayout)."""
    leaves = (n_blocks + LEAF_BLOCKS - 1) // LEAF_BLOCKS
    off = _align4k(HEADER + (leaves + 63) // 64 * 8)
    return off, off + leaves * LEAF_BYTES


def epoch_bitmap(ctx, sid, mount_id):
    """The newest epoch bitmap of the mount's newest generation on sid's host: its path, layout magic,
    image blocks (the header's count), apparent size and allocated bytes. Read as root, as vold owns it."""
    if not re.fullmatch(r"[\w-]+", str(mount_id)):
        raise Fail(f"mount id {mount_id!r}")
    script = (
        f"d=$(ls -d {MOUNTS}/{mount_id}/g* 2>/dev/null | sort -V | tail -1); "
        "f=$(ls \"$d\"/epoch-*.bitmap 2>/dev/null | sort -V | tail -1); "
        "[ -n \"$f\" ] || exit 0; echo file=$f; echo magic=$(head -c 4 \"$f\"); "
        "echo blocks=$(od -An -t u8 -j 8 -N 8 \"$f\" | tr -d \" \"); "
        "echo size=$(stat -c %s \"$f\"); echo alloc=$(( $(stat -c %b \"$f\") * 512 )); "
        # Every epoch's bitmap of the generation: a guest flush switches epochs, so the epoch that
        # took a write may already be frozen (committing) behind a fresh active one.
        "t=0; n=0; for e in \"$d\"/epoch-*.bitmap; do t=$(( t + $(stat -c %b \"$e\") * 512 )); n=$(( n + 1 )); done; "
        "echo all=$t; echo epochs=$n"
    )
    out = g.host_ssh(f"sudo -n sh -c '{script}'", timeout=60, ctx=ctx, sid=sid)
    vals = dict(re.findall(r"^(file|magic|blocks|size|alloc|all|epochs)=(\S*)$", out, re.M))
    if set(vals) != {"file", "magic", "blocks", "size", "alloc", "all", "epochs"} or not vals["blocks"].isdigit():
        return None
    return {"file": vals["file"], "magic": vals["magic"], "blocks": int(vals["blocks"]), "size": int(vals["size"]),
            "alloc": int(vals["alloc"]), "all": int(vals["all"]), "epochs": int(vals["epochs"])}


def mounted_bitmap(ctx, vols, tag, path="/data"):
    """A new volume mounted at path in a new sandbox, and its active epoch's bitmap on the host."""
    _, made = vols.make(tag)
    sid, _ = ctx.create(volumes={path: {"volume": made["id"]}})
    g.until(lambda: (mount_of(ctx, sid, path) or {}).get("state") == "mounted", 90, 1, f"{path} mounted")
    mount = mount_of(ctx, sid, path)
    bm = g.until(lambda: epoch_bitmap(ctx, sid, mount["id"]), 30, 1, f"{mount['id']}: an epoch bitmap on the host")
    return made, sid, mount, bm


def describe(bm):
    return (f"{bm['magic']} bitmap of a {bm['blocks'] >> 10} GiB image: apparent {bm['size'] / MIB:.2f} MiB, "
            f"allocated {bm['alloc'] / 1024:.0f} KiB")


@check("volume.epoch_bitmap_layout_served", "volume", kind="correctness", cost="heavy")
def epoch_bitmap_layout_served(ctx):
    """A new mount's active epoch bitmap is in a layout vold opens (dense PTVB or leaf PTVL), sized for its
    image and allocated where a store can land (dense: in full; leaf: its header and directory), and a
    file written through that epoch commits and reads back through the API: the commit reads the epoch's
    bitmap in whichever layout the host wrote."""
    with _VOL:
        vols = Vols(ctx)
        try:
            made, sid, mount, bm = mounted_bitmap(ctx, vols, "bitmap-layout")
            ctx.note(f"{mount['id']}: {describe(bm)}")
            if bm["magic"] == "PTVB":
                want = dense_bytes(bm["blocks"])
                if bm["size"] != want or bm["alloc"] < want:
                    raise Fail(f"dense bitmap {describe(bm)}, want {want} bytes, all of them allocated")
            elif bm["magic"] == "PTVL":
                off, want = leaf_layout(bm["blocks"])
                if bm["size"] != want or bm["alloc"] < off:
                    raise Fail(f"leaf bitmap {describe(bm)}, want size {want} with its {off} bytes of header and directory allocated")
            else:
                raise Fail(f"{bm['file']}: layout magic {bm['magic']!r}, neither PTVB nor PTVL")
            ctx.exec(sid, "head -c 8388608 /dev/urandom > /data/bm.bin && sha256sum /data/bm.bin > /root/bm.sum && sync")
            want_sum = ctx.exec(sid, "cut -d' ' -f1 /root/bm.sum")[0].strip()
            code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/volumes/%2Fdata/commit", {"wait": True}, timeout=120)
            if code != 200:
                raise Fail(f"commit of the {bm['magic']} epoch -> {code}: {str(b)[:160]}")
            if hashlib.sha256(get(ctx, made["id"], "/bm.bin")[1]).hexdigest() != want_sum:
                raise Fail(f"the file written through a {bm['magic']} epoch did not read back after its commit")
            ctx.note(f"8 MiB written through the {bm['magic']} epoch committed and read back")
        finally:
            vols.cleanup()


@check("volume.epoch_bitmap_leaf_sparse", "volume", kind="correctness", cost="heavy")
def epoch_bitmap_leaf_sparse(ctx):
    """A new mount's active epoch bitmap is created in the leaf layout (PTVL) and its host disk follows the
    data written, not the volume size: at mount at most an eighth of what the dense layout allocates for the
    same image, and after 256 MiB written and synced in the guest the mount's epoch bitmaps together (the
    flush switched epochs: the written one and the new active one) still at most a quarter of one dense
    epoch."""
    with _VOL:
        vols = Vols(ctx)
        try:
            _, sid, mount, bm = mounted_bitmap(ctx, vols, "bitmap-leaf")
            dense = dense_bytes(bm["blocks"])
            off, want = leaf_layout(bm["blocks"])
            ctx.note(f"{mount['id']} at mount: {describe(bm)}; dense would allocate {dense / MIB:.2f} MiB")
            ctx.metric("bitmap_alloc_kib_at_mount", bm["alloc"] // 1024)
            if bm["magic"] != "PTVL":
                raise Fail(f"new epoch created as {describe(bm)}, want the leaf layout PTVL")
            if bm["size"] != want or bm["alloc"] < off:
                raise Fail(f"leaf bitmap {describe(bm)}, want size {want} with its {off} bytes of header and directory allocated")
            if bm["alloc"] * 8 > dense:
                raise Fail(f"at mount {describe(bm)}, want at most an eighth of the dense {dense} bytes")
            ctx.exec(sid, "dd if=/dev/urandom of=/data/leaf.bin bs=1M count=256 conv=fsync status=none && sync", timeout_ms=180000)
            after = epoch_bitmap(ctx, sid, mount["id"])
            if after is None:
                raise Fail(f"{mount['id']}: no epoch bitmap on the host after the write")
            ctx.note(f"after 256 MiB written: active {describe(after)}; {after['epochs']} epoch bitmaps allocate "
                     f"{after['all'] / 1024:.0f} KiB together")
            ctx.metric("bitmap_alloc_kib_after_256mib", after["all"] // 1024)
            if after["magic"] != "PTVL" or after["all"] * 4 > dense:
                raise Fail(f"after 256 MiB written: active {describe(after)}, {after['epochs']} epoch bitmaps allocate "
                           f"{after['all']} bytes, want PTVL and at most a quarter of the dense {dense} bytes")
        finally:
            vols.cleanup()
