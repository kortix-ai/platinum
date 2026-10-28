# Format (once) and mount a sandbox's scratch disk at /scratch.
#
# Run in the guest by the host agent (scratch_disk.go scratchAfterBoot) after
# every boot that attached a scratch disk, with PT_SCRATCH_FRESH set on the
# first line: 1 when the host made the file empty for this boot. The disk is
# found by its virtio serial, pt-scratch, never by its vd letter.
#
# It NEVER formats a disk that might hold data. mkfs runs only when the host
# made the disk fresh, or the device carries no filesystem signature at all
# (blkid finds nothing, or, without blkid, its first MiB is all zero). An
# ext4 that e2fsck cannot preen is mounted as it is (and reported); a foreign
# filesystem is left unmounted (and reported). Nothing is ever reformatted
# because a check failed.
#
# Idempotent: an already-mounted /scratch is only grown (resize2fs) to its
# device. Exit codes: 0 mounted, 3 no device, 4 mkfs failed, 5 mount failed,
# 6 foreign filesystem (left unmounted), 7 mounted but e2fsck reported errors.
set -u
# Paths are overridable only so the decisions can be tested without a VM
# (scratch_disk_test.go); in a guest every default applies.
SYSBLOCK="${PT_SCRATCH_SYSBLOCK:-/sys/block}"
DEVDIR="${PT_SCRATCH_DEVDIR:-/dev}"
MOUNTS="${PT_SCRATCH_MOUNTS:-/proc/mounts}"
TARGET="${PT_SCRATCH_TARGET:-/scratch}"
dev=""
for s in "$SYSBLOCK"/*/serial; do
  [ -r "$s" ] || continue
  # The raw virtio id: NUL-padded to 20 bytes, no newline.
  if [ "$(tr -d '\000\n' < "$s" 2>/dev/null)" = "pt-scratch" ]; then
    dev="$DEVDIR/$(basename "$(dirname "$s")")"
    break
  fi
done
if [ -z "$dev" ] || { [ ! -b "$dev" ] && ! { [ "${PT_SCRATCH_TEST:-0}" = 1 ] && [ -f "$dev" ]; }; }; then
  echo "scratch: no pt-scratch device"
  exit 3
fi
mkdir -p "$TARGET"
if grep -qs " $TARGET " "$MOUNTS"; then
  if command -v resize2fs >/dev/null 2>&1; then resize2fs "$dev" >/dev/null 2>&1 || true; fi
  echo "scratch: $dev already mounted"
else
  fsck_rc=0
  fstype=""
  if command -v blkid >/dev/null 2>&1; then
    fstype="$(blkid -p -o value -s TYPE "$dev" 2>/dev/null)"
    sig_rc=$?
    # blkid -p: 0 found, 2 nothing found; anything else is unknown.
    if [ "$sig_rc" -ne 0 ] && [ "$sig_rc" -ne 2 ]; then
      echo "scratch: blkid $dev failed ($sig_rc); leaving it unmounted"
      exit 6
    fi
  else
    # No blkid: ext4 by its superblock magic (0xEF53 at byte 1080), and
    # "nothing" only when the first MiB is all zero.
    magic="$(dd if="$dev" bs=1 skip=1080 count=2 2>/dev/null | od -An -tx1 | tr -d ' \n')"
    if [ "$magic" = "53ef" ]; then
      fstype=ext4
    elif [ -n "$(dd if="$dev" bs=1048576 count=1 2>/dev/null | tr -d '\000' | head -c 1)" ]; then
      fstype=unknown
    fi
  fi
  if [ "${PT_SCRATCH_FRESH:-0}" = "1" ] || [ -z "$fstype" ]; then
    mkfs.ext4 -q -F -L pt-scratch -m 0 -E nodiscard,lazy_itable_init=1,lazy_journal_init=1 "$dev" || {
      echo "scratch: mkfs.ext4 $dev failed"
      exit 4
    }
    echo "scratch: formatted $dev (fresh=${PT_SCRATCH_FRESH:-0})"
  elif [ "$fstype" != "ext4" ]; then
    echo "scratch: $dev holds a $fstype filesystem, not ours; left unmounted and untouched"
    exit 6
  else
    # A host loss or crash leaves it unclean: preen (0 clean, 1 fixed). A
    # guest without e2fsprogs mounts it as it is (the kernel replays the
    # journal); the host grows it offline (scratch_disk.go scratchGrowFS).
    if command -v e2fsck >/dev/null 2>&1; then
      e2fsck -p "$dev" >/dev/null 2>&1
      fsck_rc=$?
    fi
  fi
  if command -v resize2fs >/dev/null 2>&1; then resize2fs "$dev" >/dev/null 2>&1 || true; fi
  mount -t ext4 -o discard,nodev,noatime "$dev" "$TARGET" || {
    echo "scratch: mount $dev failed"
    exit 5
  }
  if [ "$fsck_rc" -gt 1 ]; then
    echo "scratch: mounted $dev, but e2fsck -p returned $fsck_rc; nothing was reformatted"
    chmod 1777 "$TARGET"; mkdir -p "$TARGET/tmp" && chmod 1777 "$TARGET/tmp"
    exit 7
  fi
  echo "scratch: mounted $dev"
fi
# Anyone on the box may make their own directories here (the PTXP setup routes
# caches, stores and Docker under it). /scratch/tmp is a tmp-like directory a
# box may bind on /tmp (left to the PTXP wiring).
chmod 1777 "$TARGET"
mkdir -p "$TARGET/tmp" && chmod 1777 "$TARGET/tmp"
exit 0
