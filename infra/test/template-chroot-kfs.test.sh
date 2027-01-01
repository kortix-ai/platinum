#!/bin/bash
# A TEMPLATE BUILD'S CHROOT MOUNTS DIE WITH THE BUILD, NEVER REACH THE HOST, AND
# THE CHROOT'S /dev IS SYNTHETIC — NO HOST BLOCK DEVICE IS EVER IN IT.
#
# template-from-docker.sh mounts /proc + /sys and gives the chroot a minimal
# synthetic /dev for its package install. It used to `mount --bind` the host's
# real /dev, which (a) leaked: the host-agent SIGKILLs a hung build, a SIGKILLed
# bash runs no EXIT trap, so with the mounts in the host's mount namespace they
# leaked and six hours later the build-scratch reaper deleted the leaked tree
# recursively, through the /dev bind, emptying the host's /dev (prod node-4,
# 2026-10-21); and (b) exposed: the chroot runs the customer's /bin/sh and
# package hooks AS ROOT and could open /dev/nvme*, /dev/vda, /dev/mapper/* and
# read or write the host's or another tenant's raw disk. The mounts now live in
# a private mount namespace per chroot run, and /dev is a fresh char-only set
# (null/zero/full/random/urandom/tty/console/ptmx + pts + std* links) with NO
# block device, /dev/mem or /dev/kmsg.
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

# The host's /dev is NEVER bind-mounted into the chroot. A `mount --bind /dev`
# (on any non-comment line) would re-expose every host block device to build
# code running as root — the exact exposure the synthetic /dev closes.
hostbind=$(grep -nE '^[^#]*mount[[:space:]]+(-[^ ]*[[:space:]]+)*--bind[[:space:]]+/dev\b' "$SCRIPT" || true)
if [ -z "$hostbind" ]; then pass "the build chroot never binds the host's /dev"
else bad "a live 'mount --bind /dev' re-exposes the host's devices to the chroot:"; echo "$hostbind" | sed 's/^/        /'; fi

# The synthetic-/dev whitelist must stay character-only and name nothing a build
# has any business touching: no block node, no mem/port/kmsg. Parse $_PT_DEV_NODES
# straight out of the block so the assertion tracks whatever the script ships.
NODES=$(printf '%s\n' "$BLOCK" | sed -n "s/^_PT_DEV_NODES='\(.*\)'$/\1/p")
if [ -n "$NODES" ]; then
  pass "the block defines a _PT_DEV_NODES whitelist"
  devbad=""
  # shellcheck disable=SC2086
  set -- $NODES
  while [ $# -ge 5 ]; do
    n="$1"; t="$2"; maj="$3"; min="$4"; shift 5
    [ "$t" = c ] || devbad="$devbad $n(type=$t)"             # character devices only
    case "$maj $min" in
      "1 1"|"1 4"|"1 11") devbad="$devbad $n(maj/min=$maj/$min)" ;;  # mem, port, kmsg
    esac
    case "$n" in
      null|zero|full|random|urandom|tty|console|ptmx) ;;      # the allowed set
      *) devbad="$devbad $n(not-in-allowed-set)" ;;
    esac
  done
  if [ -z "$devbad" ]; then pass "every whitelisted node is a safe char device (no block/mem/port/kmsg)"
  else bad "the device whitelist contains entries a build must not have:$devbad"; fi
else bad "no _PT_DEV_NODES whitelist in the chroot-kfs block"; fi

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

# Baseline the host's /dev BEFORE the build: its entry count (must be byte-for-
# byte the same afterwards — no leak and no delete-through) and the basenames of
# its real block devices (not one may surface inside the chroot).
host_dev_before=$(find /dev -maxdepth 1 -mindepth 1 2>/dev/null | wc -l | tr -d ' ')
host_blk=$(for f in /dev/* /dev/mapper/*; do [ -b "$f" ] && printf '%s\n' "${f##*/}"; done)
if [ -n "$host_blk" ]; then pass "the host has real block devices to keep out of the chroot ($(printf '%s' "$host_blk" | tr '\n' ' '))"
else echo "  NOTE host exposes no block device node — the 'no host block dev in chroot' check is vacuous here"; fi

# The no-namespace fallback builder, exercised directly (mknod needs only root,
# no mount): it must lay the char nodes and NOT a single block device.
eval "$BLOCK"
devdir=$(mktemp -d "$T/devXXXXXX")
_mk_dev_nodes "$devdir"
fb_blk=$(for f in "$devdir"/*; do [ -b "$f" ] && printf '%s ' "${f##*/}"; done)
if [ -c "$devdir/null" ] && [ -c "$devdir/urandom" ] && [ -z "$fb_blk" ]; then
  pass "the fallback _mk_dev_nodes lays char nodes and no block device"
else bad "fallback _mk_dev_nodes wrong (/dev/null char? $([ -c "$devdir/null" ] && echo y || echo n); block:${fb_blk:-none})"; fi

# The "build": the block, the mounts, then a chroot step that proves the kernel
# filesystems are there, records what /dev it was handed, and parks as a hung
# apt-get would. It writes its probes BEFORE /ready, so once /ready exists the
# parent can read them all.
cat > "$T/build.sh" <<EOF
WORK='$WORK'
$BLOCK
mount_chroot_kfs "\$WORK/rfs"
_chroot_sh '
  blk=
  for f in /dev/* /dev/mapper/* /dev/pts/*; do [ -b "\$f" ] && blk="\$blk \${f##*/}"; done
  printf "%s" "\$blk" > /blk
  : > /devnodes; for f in /dev/*; do printf "%s\n" "\${f##*/}" >> /devnodes; done
  if [ -c /dev/null ] && [ -c /dev/zero ] && [ -c /dev/urandom ]; then echo devok; else echo devbad; fi > /devok
  if [ -r /proc/self/stat ] && [ -c /dev/null ] && [ -d /sys/kernel ]; then echo kfs-ok; else echo kfs-missing; fi > /ready
  exec /bin/sleep 300'
EOF
setsid bash "$T/build.sh" </dev/null >"$T/build.log" 2>&1 &
pgid=$!
for _ in $(seq 1 100); do [ -s "$rfs/ready" ] && break; sleep 0.1; done
if [ "$(cat "$rfs/ready" 2>/dev/null)" = kfs-ok ]; then pass "the chroot sees /proc, /sys and /dev"
else bad "the chroot step did not see its kernel filesystems ($(cat "$rfs/ready" 2>/dev/null || echo 'never ran'); log: $(cat "$T/build.log"))"; fi

# The package manager needs these char nodes; a bind of host /dev used to supply
# them, the synthetic /dev must too.
if [ "$(cat "$rfs/devok" 2>/dev/null)" = devok ]; then pass "the synthetic /dev provides null, zero and urandom as char devices"
else bad "the chroot's /dev is missing a char node a package install needs (got: $(cat "$rfs/devnodes" 2>/dev/null | tr '\n' ' '))"; fi

# THE EXPOSURE CHECK: not one block device in the chroot's /dev. A bind of the
# host /dev put /dev/nvme*, /dev/vda, /dev/mapper/* in reach of code running as
# root in the chroot — raw host/other-tenant disk. The synthetic /dev has none.
chroot_blk=$(cat "$rfs/blk" 2>/dev/null)
if [ -z "$chroot_blk" ]; then pass "the chroot's /dev contains NO block device"
else bad "the chroot's /dev exposes block device(s) — raw host/tenant disk:$chroot_blk"; fi

# And specifically none of the host's real block devices surfaced in it.
surfaced=""
for b in $host_blk; do grep -qxF "$b" "$rfs/devnodes" 2>/dev/null && surfaced="$surfaced $b"; done
if [ -z "$surfaced" ]; then pass "no host block device name appears in the chroot's /dev"
else bad "host block device(s) visible inside the chroot:$surfaced"; fi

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

# The host's /dev is untouched — same entry count as before the build (the
# delete-through-bind that emptied prod node-4's /dev would drop this).
host_dev_after=$(find /dev -maxdepth 1 -mindepth 1 2>/dev/null | wc -l | tr -d ' ')
if [ "$host_dev_before" = "$host_dev_after" ]; then pass "the host's /dev is unchanged across the build ($host_dev_after entries)"
else bad "the host's /dev changed across the build: $host_dev_before entries before, $host_dev_after after"; fi

[ "$fail" -eq 0 ] && echo "template-chroot-kfs: OK"
exit "$fail"
