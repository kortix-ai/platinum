#!/usr/bin/env bash
# Execute install-storage-node.sh's DEVICE path, for real, against a loopback
# file.
#
# Why this exists: every other test of that path stubs mkfs, mount and wipefs
# and asserts they were called with the right arguments. That proves the
# arguments and nothing else. This rig actually formats a filesystem, actually
# mounts it, actually writes the enrollment marker onto it and actually renders
# the systemd units — into a temporary root — and then takes it all down again.
#
# It is destructive by construction, so it refuses to run against anything that
# is not a loop device it created itself, and it requires root, a Linux kernel
# and losetup. On macOS there is no losetup and no /dev/loop-control; this rig
# is Linux-only and says so rather than pretending to pass.
#
# Usage:  sudo bash infra/test/storage-node-loop-rig.sh
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SCRIPT="$ROOT/infra/scripts/install-storage-node.sh"

fail() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }
skip() { printf 'SKIP: %s\n' "$*" >&2; exit 2; }
ok() { printf 'ok  %s\n' "$*"; }

# ── Preconditions ───────────────────────────────────────────────────────────
[ "$(uname -s)" = Linux ] || skip 'this rig is Linux-only (loop devices; macOS has no losetup)'
[ "$(id -u)" -eq 0 ] || skip 'this rig must run as root (losetup, mkfs.ext4, mount)'
for cmd in losetup mkfs.ext4 mount umount blkid wipefs flock sha256sum findmnt lsblk install; do
  command -v "$cmd" >/dev/null 2>&1 || skip "missing required command: $cmd"
done
[ -e /dev/loop-control ] || skip '/dev/loop-control is absent; this kernel has no loop driver'

# ── The safety gate: nothing but a loop device we made ──────────────────────
#
# The whole point of this rig is to run `wipefs -a` and `mkfs.ext4` for real.
# A wrong path here is somebody's disk, so the target is checked three ways
# before anything writes to it: it has to be named loopN, it has to carry a
# backing file in sysfs (only loop devices do), and that backing file has to be
# the sparse file this script created moments ago.
assert_is_our_loop_device() {
  local dev="$1" expect_backing="$2" name backing
  [[ "$dev" =~ ^/dev/loop[0-9]+$ ]] || fail "refusing to touch $dev: not named /dev/loopN"
  [ -b "$dev" ] || fail "refusing to touch $dev: not a block device"
  name="$(basename "$dev")"
  backing="$(cat "/sys/class/block/$name/loop/backing_file" 2>/dev/null || true)"
  [ -n "$backing" ] || fail "refusing to touch $dev: /sys/class/block/$name/loop/backing_file is absent, so this is not a loop device"
  [ "$backing" = "$expect_backing" ] || fail "refusing to touch $dev: it is backed by '$backing', not by the file this rig created ('$expect_backing')"
}

TMP="$(mktemp -d /tmp/pt-storage-loop-rig.XXXXXX)"
BACKING="$TMP/backing.img"
MOUNTPOINT="$TMP/mnt"
LOOP=''
BY_ID=''

teardown() {
  set +e
  [ -n "$MOUNTPOINT" ] && mountpoint -q "$MOUNTPOINT" && umount "$MOUNTPOINT"
  [ -n "$BY_ID" ] && [ -L "$BY_ID" ] && rm -f "$BY_ID"
  if [ -n "$LOOP" ] && [ -b "$LOOP" ]; then
    # Re-prove it is still ours before detaching: a losetup -d against a
    # recycled minor would take somebody else's device away.
    local name backing
    name="$(basename "$LOOP")"
    backing="$(cat "/sys/class/block/$name/loop/backing_file" 2>/dev/null || true)"
    [ "$backing" = "$BACKING" ] && losetup -d "$LOOP"
  fi
  rm -rf "$TMP"
}
trap teardown EXIT

# ── Build the device ────────────────────────────────────────────────────────
# 2 GiB sparse: large enough for a real ext4 with a journal, costing nothing.
truncate -s 2G "$BACKING"
LOOP="$(losetup --find --show "$BACKING")" || fail 'losetup could not attach the backing file'
assert_is_our_loop_device "$LOOP" "$BACKING"
ok "attached $LOOP to $BACKING"

# The installer addresses devices only by /dev/disk/by-id, which is the point
# (a slot path can move between plan and apply). A loop device gets no by-id
# link of its own, so the rig makes one and the installer resolves it exactly
# as it would resolve a real disk's.
install -d -m 0755 /dev/disk/by-id
BY_ID="/dev/disk/by-id/pt-storage-loop-rig-$$"
ln -sfn "$LOOP" "$BY_ID"
[ "$(readlink -f "$BY_ID")" = "$LOOP" ] || fail 'the by-id symlink does not resolve to the loop device'
ok "addressed it as $BY_ID"

# ── Drive the installer's real functions ────────────────────────────────────
# shellcheck source=../scripts/install-storage-node.sh
source "$SCRIPT"

# Everything the run would otherwise write to the live system is redirected
# into $TMP. Nothing outside it is touched.
FSTAB_PATH="$TMP/fstab"
: > "$FSTAB_PATH"
ENV_DEST="$TMP/etc/platinum/storage-agent.env"
DROPIN_DIR="$TMP/etc/systemd/system/platinum-storage-agent.service.d"
UNIT_DEST="$TMP/etc/systemd/system/platinum-storage-agent.service"
ALERT_UNIT_DEST="$TMP/etc/systemd/system/platinum-storage-agent-alert.service"
INSTALL_TEMP_DIR="$TMP/work"
install -d -m 0700 "$INSTALL_TEMP_DIR"

DATA_ROOT="$MOUNTPOINT/objects"
ensure_service_user
ok "service user $SERVICE_USER exists"

# systemctl must not reload or start anything on the machine running the rig.
systemctl() { printf 'systemctl %s\n' "$*" >> "$TMP/systemctl.log"; }

# 1. The forensic gate, against a device that really is blank.
assert_device_is_safe_to_format "$BY_ID" '' || fail 'the safety gate refused a blank loop device'
ok 'the device-mode safety gate accepts a blank loop device'

# …and refuses the same device once it carries a signature and no operator is
# there to re-type the serial. This is the gate that stands between a plan and
# somebody else's filesystem, so it is proven on a real signature.
mkfs.ext4 -q -F -L pt-rig-prior "$LOOP"
ALLOW_WIPE_SIGNATURES=0
if (assert_device_is_safe_to_format "$BY_ID" '') >/dev/null 2>&1; then
  fail 'a device carrying a filesystem signature passed the safety gate'
fi
ok 'a device already carrying a filesystem signature is refused'
wipefs -a "$LOOP" >/dev/null

# 2. Format, mount, marker.
prepare_filesystem "$BY_ID" pt-rig "$MOUNTPOINT" "$DATA_ROOT"
mountpoint -q "$MOUNTPOINT" || fail "$MOUNTPOINT is not mounted after prepare_filesystem"
ok "formatted and mounted $MOUNTPOINT"

[ "$(findmnt -n -o FSTYPE --target "$MOUNTPOINT")" = ext4 ] || fail 'the new filesystem is not ext4'
[ "$(blkid -s LABEL -o value "$LOOP")" = pt-rig ] || fail 'the filesystem does not carry the planned label'
ok 'it is ext4 and carries the planned label'

UUID="$(blkid -s UUID -o value "$LOOP")"
grep -Fq "UUID=$UUID $MOUNTPOINT ext4 defaults,noatime,nofail 0 2" "$FSTAB_PATH" \
  || fail "the fstab entry was not written: $(cat "$FSTAB_PATH")"
[ "$(wc -l < "$FSTAB_PATH")" -eq 1 ] || fail 'more than one fstab line was written'
# Idempotence: a re-run must not append a second line for the same filesystem.
grep -q "^UUID=$UUID " "$FSTAB_PATH" || fail 'the fstab guard would not match its own entry'
ok 'exactly one fstab entry was written, and it is self-matching'

MARKER="$MOUNTPOINT/.platinum-storage-node"
[ -f "$MARKER" ] || fail 'the enrollment marker was not written'
[ "$(cat "$MARKER")" = unenrolled ] || fail "the marker reads '$(cat "$MARKER")', not 'unenrolled'"
[ "$(stat -c '%a %U:%G' "$MARKER")" = '644 root:root' ] \
  || fail "the marker is $(stat -c '%a %U:%G' "$MARKER"), not 644 root:root"
[ "$(stat -c '%a %U:%G' "$DATA_ROOT")" = "700 $SERVICE_USER:$SERVICE_USER" ] \
  || fail "the data root is $(stat -c '%a %U:%G' "$DATA_ROOT"), not 700 $SERVICE_USER:$SERVICE_USER"
ok 'the marker is root-owned 0644 and reads "unenrolled", and the data root is agent-owned 0700'

[ "$MARKER_DIR" = "$MOUNTPOINT" ] || fail "MARKER_DIR is $MARKER_DIR"
[ "$STORAGE_ROOT" = "$DATA_ROOT" ] || fail "STORAGE_ROOT is $STORAGE_ROOT"
[ "$GUARD_MOUNT" = "$MOUNTPOINT" ] || fail "GUARD_MOUNT is $GUARD_MOUNT, so a device node would not arm the boot-drift guard"
ok 'a device node arms the boot-drift guard against its own mount'

# 3. The registration half of the marker lifecycle.
NODE_ID=stor_looprig0000
write_enrollment_marker "$MARKER_DIR" "$NODE_ID"
[ "$(cat "$MARKER")" = "$NODE_ID" ] || fail 'the marker was not rewritten with the node id'
ok 'the marker names the node once registration returns'

# 4. The units and the env file, rendered from the real writers.
TARGET_KIND=device
MOUNT="$MOUNTPOINT"
LISTEN=127.0.0.1:18055
CAPACITY_BYTES=1000000000
MIN_FREE_BYTES=8589934592
MAX_OBJECT_BYTES=67108864
REVALIDATE_TTL_SECONDS=300
UPSTREAM_ENDPOINT=https://s3.fr-par.scw.cloud
UPSTREAM_REGION=fr-par
CONTROL_PLANE_URL=https://api.example.test
NODE_KEY_DEST="$TMP/etc/platinum/storage-node-api-key"
UPSTREAM_CREDS_DEST="$TMP/etc/platinum/storage-upstream-credentials"
LOCAL_CREDS_DEST="$TMP/etc/platinum/storage-local-credentials"
install -d -m 0755 "$TMP/etc/platinum" "$TMP/etc/systemd/system"
write_env_file
install_units

grep -Fqx "PT_STORAGE_ROOT=$DATA_ROOT" "$ENV_DEST" || fail 'the env file points at the wrong storage root'
grep -Fqx "PT_STORAGE_GUARD_MOUNT=$MOUNTPOINT" "$ENV_DEST" || fail 'the env file does not arm the guard'
grep -Fq "ConditionPathIsMountPoint=$MOUNTPOINT" "$DROPIN_DIR/20-storage.conf" \
  || fail 'the drop-in does not condition the unit on the mount being present'
grep -Fq "ReadWritePaths=$DATA_ROOT" "$DROPIN_DIR/20-storage.conf" \
  || fail 'the drop-in does not grant write access to the data root'
grep -Fq 'ExecStart=/usr/local/bin/platinum-storage-agent' "$UNIT_DEST" || fail 'the agent unit was not installed'
grep -Fq 'daemon-reload' "$TMP/systemctl.log" || fail 'systemd was never reloaded'
ok 'the env file, the drop-in and the units render against the real mount'

# 5. It really is a filesystem: write through it and read it back.
dd if=/dev/urandom of="$DATA_ROOT/probe" bs=1M count=8 status=none
sync
SUM_BEFORE="$(sha256sum "$DATA_ROOT/probe" | awk '{print $1}')"
umount "$MOUNTPOINT"
mount -o defaults,noatime "UUID=$UUID" "$MOUNTPOINT"
SUM_AFTER="$(sha256sum "$DATA_ROOT/probe" | awk '{print $1}')"
[ "$SUM_BEFORE" = "$SUM_AFTER" ] || fail 'the probe file did not survive a remount'
[ "$(cat "$MARKER")" = "$NODE_ID" ] || fail 'the marker did not survive a remount'
ok 'data and the marker survive an unmount/remount cycle'

printf '\nstorage-node loop rig passed end to end on %s.\n' "$LOOP"
