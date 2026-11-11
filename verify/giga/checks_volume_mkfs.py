"""A new empty volume image is built without writing its inode tables: the host's own pt-volfs mkfs
(what the volume gateway runs for a size class's empty image) leaves them as holes of its scratch
file, marked zeroed, so the build takes megabytes of host disk and the guest's kernel has no inode
table left to zero after the first mount."""
import re

import gutil as g
from core import Fail, check

GIB = 1 << 30
SIZE_GIB = 100
MAX_SCRATCH = 64 << 20
# pt-volfs mkfs on a scratch file of the host's volume data dir, as volgw.MkEmpty does; the
# allocated bytes, then every group's flags and the flex group size, then the file is removed.
# Every step runs as root, as the gateway does: on a host whose /var/platinum is closed to the
# login user (mode 750), a step run as that user cannot reach the scratch dir.
SCRIPT = (
    "set -e; d=$(sudo -n mktemp -d /var/platinum/data/giga-mkfs.XXXXXX); trap 'sudo -n rm -rf \"$d\"' EXIT; "
    f"sudo -n /usr/local/bin/pt-volfs mkfs --size {SIZE_GIB * GIB} --out \"$d/img\"; "
    "echo alloc=$(( $(sudo -n stat -c %b \"$d/img\") * 512 )); "
    "echo groups=$(sudo -n dumpe2fs \"$d/img\" 2>/dev/null | grep -c '^Group [0-9]*: (Blocks '); "
    "echo zeroed=$(sudo -n dumpe2fs \"$d/img\" 2>/dev/null | grep '^Group [0-9]*: (Blocks ' | grep -c ITABLE_ZEROED); "
    "sudo -n dumpe2fs -h \"$d/img\" 2>/dev/null | grep '^Flex block group size:'"
)


@check("volume.empty_image_mkfs_sparse", "volume", kind="correctness", cost="heavy")
def empty_image_mkfs_sparse(ctx):
    """A 100 GiB empty image builds in at most 64 MiB of host scratch, every inode table marked zeroed."""
    out = g.host_ssh(SCRIPT, timeout=120, ctx=ctx)
    vals = dict(re.findall(r"^(alloc|groups|zeroed)=(\d+)$", out, re.M))
    flex = re.search(r"^Flex block group size:\s+(\d+)$", out, re.M)
    if len(vals) != 3 or not flex:
        raise Fail(f"pt-volfs mkfs on the host printed {out!r}")
    alloc, groups, zeroed = int(vals["alloc"]), int(vals["groups"]), int(vals["zeroed"])
    ctx.note(f"{SIZE_GIB} GiB empty image: {alloc >> 20} MiB of scratch, {zeroed}/{groups} groups zeroed, flex {flex.group(1)}")
    if alloc > MAX_SCRATCH:
        raise Fail(f"{SIZE_GIB} GiB empty image took {alloc >> 20} MiB of host scratch, want at most {MAX_SCRATCH >> 20}"
                   " (mke2fs zeroed the inode tables)")
    if groups != SIZE_GIB * 8 or zeroed != groups:
        raise Fail(f"{zeroed} of {groups} groups have their inode table marked zeroed, want all {SIZE_GIB * 8}")
    if flex.group(1) != "4096":
        raise Fail(f"flex block group size {flex.group(1)}, want 4096")
