#!/bin/bash
# A TEMPLATE BUILD'S CHROOT MOUNTS DIE WITH THE BUILD, AND NEVER REACH THE HOST.
#
# template-from-docker.sh mounts /proc, /sys and a bind of the host's /dev into
# the image tree for its chroot package install. The host-agent SIGKILLs a hung
# build, and a SIGKILLed bash runs no EXIT trap: with the mounts in the host's
# mount namespace they leaked, and six hours later the agent's build-scratch
# reaper deleted the leaked tree recursively, through the /dev bind, emptying
# the host's /dev (prod node-4, 2026-10-21). The mounts now live in a private
# mount namespace per chroot run, which the kernel tears down with its last
# process.
#
# This suite runs the script's own chroot-kfs block: statically everywhere,
# and live (Linux, root, unshare, chroot) against a minimal rootfs, SIGKILLing
# the "build" mid-chroot exactly as buildio.go does. PT_TFD_SCRIPT points it at
# another copy of the script (used to show the old block fails it).
set -u
cd "$(dirname "$0")/.." || exit 1
SCRIPT="${PT_TFD_SCRIPT:-scripts/template-from-docker.sh}"
fail=0
pass() { echo "  PASS $*"; }
bad() { echo "  FAIL $*"; fail=1; }

BLOCK=$(sed -n '/^# >>> chroot-kfs/,/^# <<< chroot-kfs/p' "$SCRIPT")
if [ -n "$BLOCK" ]; then pass "the script has a chroot-kfs block"; else bad "no chroot-kfs block in $SCRIPT"; fi
# Every chroot into the build tree goes through _chroot_sh: a bare
# `chroot "$WORK/rfs"` elsewhere would run without (or with leaked) mounts.
outside=$(sed '/^# >>> chroot-kfs/,/^# <<< chroot-kfs/d' "$SCRIPT" | grep -nE '^[^#]*\bchroot[[:space:]]+"' || true)
if [ -z "$outside" ]; then pass "every chroot of the build tree goes through _chroot_sh"
else bad "a chroot bypasses _chroot_sh:"; echo "$outside" | sed 's/^/        /'; fi
if grep -qE "^trap '.*umount_chroot_kfs; rm -rf --one-file-system \"\\\$WORK\"' EXIT" "$SCRIPT"; then
  pass "the EXIT trap unmounts first and its rm never crosses a mount"
else bad "the EXIT trap must umount_chroot_kfs, then rm -rf --one-file-system \"\$WORK\""; fi

if [ "$(uname -s)" != Linux ] || [ "$(id -u)" != 0 ] || ! command -v unshare >/dev/null || ! command -v chroot >/dev/null || ! command -v ldd >/dev/null; then
  echo "  SKIP live check (needs Linux, root, unshare, chroot, ldd)"
  [ "$fail" -eq 0 ] && echo "template-chroot-kfs: OK"
  exit "$fail"
fi

T=$(mktemp -d)
# mounts_under <dir>: mount points at or below dir in THIS (the host's) namespace.
mounts_under() { awk -v d="$1" '$5 == d || index($5, d "/") == 1 { print $5 }' /proc/self/mountinfo; }
cleanup() {
  # Never rm through a mount, even one this suite's red run leaked.
  local m
  for m in $(mounts_under "$T" | awk '{ print length, $0 }' | sort -rn | cut -d' ' -f2-); do umount -l "$m" 2>/dev/null; done
  rm -rf --one-file-system "$T"
}
trap cleanup EXIT

WORK="$T/work"
rfs="$WORK/rfs"
mkdir -p "$rfs/bin"
# A minimal rootfs: the host's sh and sleep, and the libraries they load.
for b in /bin/sh "$(command -v sleep)"; do
  cp -L "$b" "$rfs/bin/$(basename "$b")"
  for lib in $(ldd "$b" | grep -oE '/[^ ]+'); do
    mkdir -p "$rfs$(dirname "$lib")" && cp -L "$lib" "$rfs$lib"
  done
done

# The "build": the block, the mounts, then a chroot step that proves the kernel
# filesystems are there and parks, as a hung apt-get would.
cat > "$T/build.sh" <<EOF
WORK='$WORK'
$BLOCK
mount_chroot_kfs "\$WORK/rfs"
_chroot_sh 'if [ -r /proc/self/stat ] && [ -c /dev/null ] && [ -d /sys/kernel ]; then echo kfs-ok; else echo kfs-missing; fi > /ready; exec /bin/sleep 300'
EOF
setsid bash "$T/build.sh" </dev/null >"$T/build.log" 2>&1 &
pgid=$!
for _ in $(seq 1 100); do [ -s "$rfs/ready" ] && break; sleep 0.1; done
if [ "$(cat "$rfs/ready" 2>/dev/null)" = kfs-ok ]; then pass "the chroot sees /proc, /sys and /dev"
else bad "the chroot step did not see its kernel filesystems ($(cat "$rfs/ready" 2>/dev/null || echo 'never ran'); log: $(cat "$T/build.log"))"; fi

running=$(mounts_under "$WORK")
if [ -z "$running" ]; then pass "while the chroot runs, the host's namespace has no mount under the build tree"
else bad "the chroot's mounts are visible in the host's namespace:"; echo "$running" | sed 's/^/        /'; fi

# What buildio.go does to a hung build: SIGKILL the whole process group.
kill -KILL -- "-$pgid" 2>/dev/null
wait "$pgid" 2>/dev/null
for _ in $(seq 1 50); do kill -0 -- "-$pgid" 2>/dev/null || break; sleep 0.1; done
leaked=$(mounts_under "$WORK")
if [ -z "$leaked" ]; then pass "a SIGKILLed build leaves no mount under its build tree"
else bad "a SIGKILLed build leaked $(echo "$leaked" | wc -l) mount(s) into the host's namespace (a later rm -rf deletes the host's /dev through them):"; echo "$leaked" | sed 's/^/        /'; fi

[ "$fail" -eq 0 ] && echo "template-chroot-kfs: OK"
exit "$fail"
