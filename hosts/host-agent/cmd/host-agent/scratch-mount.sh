# Format (once) and mount a sandbox's scratch disk at /scratch.
#
# Run in the guest by the host agent (scratch_disk.go scratchAfterBoot) after
# every boot that attached a scratch disk. The disk is found by its virtio
# serial, pt-scratch, never by its vd letter. It holds only rebuildable data
# (caches, package stores, node_modules, build output, Docker, dev databases)
# and is never saved, so a disk with no ext4 on it is simply formatted.
#
# Idempotent: an already-mounted /scratch is only grown (resize2fs) to its
# device. Exit codes: 0 mounted, 3 no device, 4 mkfs failed, 5 mount failed.
set -u
dev=""
for s in /sys/block/*/serial; do
  [ -r "$s" ] || continue
  # The raw virtio id: NUL-padded to 20 bytes, no newline.
  if [ "$(tr -d '\000\n' < "$s" 2>/dev/null)" = "pt-scratch" ]; then
    dev="/dev/$(basename "$(dirname "$s")")"
    break
  fi
done
if [ -z "$dev" ] || [ ! -b "$dev" ]; then
  echo "scratch: no pt-scratch device"
  exit 3
fi
mkdir -p /scratch
if grep -qs " /scratch " /proc/mounts; then
  resize2fs "$dev" >/dev/null 2>&1 || true
  echo "scratch: $dev already mounted"
else
  # The ext4 superblock magic (0xEF53, little-endian) at byte 1080.
  magic="$(dd if="$dev" bs=1 skip=1080 count=2 2>/dev/null | od -An -tx1 | tr -d ' \n')"
  if [ "$magic" != "53ef" ]; then
    mkfs.ext4 -q -F -L pt-scratch -m 0 -E nodiscard,lazy_itable_init=1,lazy_journal_init=1 "$dev" || {
      echo "scratch: mkfs.ext4 $dev failed"
      exit 4
    }
    echo "scratch: formatted $dev"
  else
    # A host loss or crash leaves it unclean: preen (0 clean, 1 fixed).
    e2fsck -p "$dev" >/dev/null 2>&1
    rc=$?
    if [ "$rc" -gt 1 ]; then
      # Not preenable: it is rebuildable, so start it empty.
      mkfs.ext4 -q -F -L pt-scratch -m 0 -E nodiscard,lazy_itable_init=1,lazy_journal_init=1 "$dev" || {
        echo "scratch: e2fsck $rc and mkfs.ext4 $dev failed"
        exit 4
      }
      echo "scratch: e2fsck $rc, reformatted $dev"
    fi
  fi
  resize2fs "$dev" >/dev/null 2>&1 || true
  mount -t ext4 -o discard,nodev,noatime "$dev" /scratch || {
    echo "scratch: mount $dev failed"
    exit 5
  }
  echo "scratch: mounted $dev"
fi
# Anyone on the box may make their own directories here (the PTXP setup routes
# caches, stores and Docker under it). /scratch/tmp is a tmp-like directory a
# box may bind on /tmp (left to the PTXP wiring).
chmod 1777 /scratch
mkdir -p /scratch/tmp && chmod 1777 /scratch/tmp
exit 0
