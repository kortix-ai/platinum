#!/usr/bin/env bash
# Build a Platinum template from any Docker/OCI image.
# Pulls the image with podman, extracts the rootfs, injects our in-VM agent +
# pt-init + kernel modules, mkfs.ext4, returns path that can be registered as a template.
#
# Usage:
#   sudo template-from-docker.sh <image:tag> <template_name> \
#         [--size-mb 1024] [--entrypoint auto|none|"cmd args..."]
#
#   --entrypoint auto       (default) inspect the image's CMD/ENTRYPOINT and
#                           launch it as a child of invm-agent. Daemonised
#                           images (postgres, redis, mysql, ...) keep working.
#   --entrypoint none       don't run the image's CMD. Pure code-runner mode
#                           (current behaviour pre-this-flag).
#   --entrypoint "<cmd>"    explicit override. The string is wrapped in
#                           `sh -c '<cmd>'` and runs as PID-2.
#   --kernel-modules runtime|container
#                           `runtime` copies the minimal Platinum transport
#                           set. `container` also copies the complete guest
#                           module tree for dockerd/Podman inside the VM.
#   --userns                run the package-install chroot in its own user and
#                           PID namespace (see _chroot_sh). Same as
#                           PT_BUILD_USERNS=1, which the host agent passes on.
#   --rootless              the image is in pt-builder's rootless store, where a
#                           PT_BUILD_ROOTLESS=1 `podman build` committed it: every
#                           podman call below goes through pt-builder-podman.sh.
#   --store <name>          with --rootless: the image is in the build's own store,
#                           and so is this script's scratch.
#   --keep-free-mb N        fail before the template is written if that would leave
#                           less than N MB on its filesystem.
#
# Examples:
#   sudo template-from-docker.sh python:3.13-slim    aec-python --size-mb 768
#   sudo template-from-docker.sh postgres:16-alpine  aec-pg     --size-mb 1024
#   sudo template-from-docker.sh redis:7-alpine      aec-redis  --size-mb 384 --entrypoint auto
#
# Reference: BUILD.md §8.1.

set -euo pipefail

_PT_SCRIPTS="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$_PT_SCRIPTS/kernel-lib.sh"
[ "$(id -u)" -eq 0 ] || { echo "Run as root"; exit 1; }

IMAGE="${1:?usage: $0 <image:tag> <template_name> [--size-mb N] [--entrypoint auto|none|cmd]}"
NAME="${2:?usage: $0 <image:tag> <template_name> [--size-mb N] [--entrypoint auto|none|cmd]}"
shift 2
SIZE_MB=1024          # numeric, or "auto" to size from the built image
MAX_SIZE_MB=0         # 0 = unlimited; else hard ceiling (e.g. per-org cap)
ENTRYPOINT_MODE="auto"
SKIP_PULL=0
KERNEL_MODULES="runtime"
USERNS=0; [ "${PT_BUILD_USERNS:-}" = 1 ] && USERNS=1
ROOTLESS=0
STORE=""
KEEP_FREE_MB=0
while [ $# -gt 0 ]; do
  case "$1" in
    --size-mb)     SIZE_MB="$2"; shift 2;;
    --max-size-mb) MAX_SIZE_MB="$2"; shift 2;;
    --entrypoint)  ENTRYPOINT_MODE="$2"; shift 2;;
    --kernel-modules) KERNEL_MODULES="$2"; shift 2;;
    --skip-pull)   SKIP_PULL=1;   shift;;
    --userns)      USERNS=1;      shift;;
    --rootless)    ROOTLESS=1;    shift;;
    --store)       STORE="$2"; shift 2;;
    --keep-free-mb) KEEP_FREE_MB="$2"; shift 2;;
    *)             echo "unknown flag: $1"; exit 1;;
  esac
done
case "$KERNEL_MODULES" in
  runtime|container) ;;
  *) echo "invalid --kernel-modules profile: $KERNEL_MODULES (expected runtime or container)"; exit 1;;
esac
[ -z "$STORE" ] || [ "$ROOTLESS" = 1 ] || { echo "--store needs --rootless"; exit 1; }
# A caller passing 0 (or a negative) means "size it for me" — same as "auto".
[ "$SIZE_MB" -eq 0 ] 2>/dev/null && SIZE_MB="auto"

INVM_AGENT="${INVM_AGENT:-/var/platinum/data/builds/invm-agent}"
TEMPLATE_DIR="/var/platinum/data/templates/${NAME}"
ROOTFS="${TEMPLATE_DIR}/rootfs.ext4"

mkdir -p "$TEMPLATE_DIR"
# Stage the build scratch (rootfs tar + extracted tree) on the DATA disk, not the
# root filesystem. The default `mktemp -d` lands in /tmp on the OS root disk, which
# is small (~98G) and shared with podman's graphroot; a grown base rootfs (~6G) plus
# the tar extraction overran it → 142× "No space left on device" during extraction,
# failing every kortix-default build (2026-07-07). The data disk (/var/platinum/data)
# holds the template output anyway and has terabytes free. `sudo` env_reset drops any
# inherited TMPDIR, so we can't rely on the environment — pin the base here explicitly,
# falling back to the system default only if the data dir is somehow unavailable.
PT_BUILD_TMP="${PT_BUILD_TMP:-/var/platinum/data/build-tmp}"
[ -z "$STORE" ] || PT_BUILD_TMP="/run/pt-store/$STORE/build-tmp"
if mkdir -p "$PT_BUILD_TMP" 2>/dev/null; then
  WORK=$(mktemp -d -p "$PT_BUILD_TMP")
else
  WORK=$(mktemp -d)
fi

# --- optional per-step profiling (PT_PROFILE=1) ---------------------------
# Emits timing markers to STDERR only; never alters stdout or build behaviour.
# Each log() call closes timing on the previous step and opens the next, so the
# existing phase banners double as profiling boundaries. Lines look like:
#   PT_PROFILE<TAB>step<TAB><seconds><TAB><label>
#   PT_PROFILE<TAB>total<TAB><seconds><TAB>total
PT_PROFILE="${PT_PROFILE:-0}"
_pt_t0=$(date +%s.%N); _pt_prev="$_pt_t0"; _pt_label=""
_pt_emit() {
  [ "$PT_PROFILE" = "1" ] && [ -n "$_pt_label" ] || return 0
  local now; now=$(date +%s.%N)
  awk -v a="$_pt_prev" -v b="$now" -v l="$_pt_label" \
    'BEGIN{printf "PT_PROFILE\tstep\t%.3f\t%s\n", b-a, l}' >&2
  _pt_prev="$now"
}
_pt_total() {
  [ "$PT_PROFILE" = "1" ] || return 0
  _pt_emit
  awk -v a="$_pt_t0" -v b="$(date +%s.%N)" \
    'BEGIN{printf "PT_PROFILE\ttotal\t%.3f\ttotal\n", b-a}' >&2
}
log() { _pt_emit; _pt_label="$*"; printf "\n\033[36m▶\033[0m %s\n" "$*"; }

# >>> chroot-kfs
# --- chroot kernel-filesystem mounts -------------------------------------
# The package-manager step below runs inside `chroot $WORK/rfs`. Without
# /proc mounted, apt cannot run gpgv to verify Release signatures ("gpgv …
# neither seems installed" although gpgv IS in the image) — apt-get update
# fails, the install is skipped, and the `|| true` below ships a template
# with no ip/insmod (the kortix/computer incident, reproduced 2026-06-10 on
# debian:12 / ubuntu:22.04 / node:22). dnf verifies signatures in-process
# and tolerates the missing mounts; apk works either way (the 60s alpine
# stalls observed during diagnosis were an unrelated, intermittent network
# wait inside apk's 60s io-timeout — they occur with and without these
# mounts). We mount the kernel filesystems just for the install.
#
# CRITICAL — the mounts live in a MOUNT NAMESPACE OF THEIR OWN, made for each
# chroot run by `unshare --mount --propagation private`, never in the host's.
# The host-agent kills a hung build with SIGKILL (buildio.go: the 45 min
# active ceiling, template.build_cancel), and a SIGKILLed bash runs no EXIT
# trap. With the mounts in the host's namespace (buildio.go launches this
# script with Setpgid only, no CLONE_NEWNS) that left /proc, /sys and a bind
# of the HOST's /dev at $WORK/rfs/dev, and six hours later the agent's
# build-scratch reaper deleted the leaked $WORK recursively — through the
# bind — emptying the host's /dev (prod node-4, 2026-10-21: ~219 entries to
# 11, and again on every hourly GC; see hosts/host-agent/cmd/host-agent/
# nocross.go). In a private namespace no other process on the host ever sees
# the mounts, and the kernel unmounts them when the last process in the
# namespace exits, however it exits. `mount --make-rslave` (2026-07-22) was the
# earlier attempt: it only stops mount EVENTS from propagating. An unlink
# through a bind is an unlink on the bound filesystem itself, so it never
# protected the host's /dev.
#
# CRITICAL — /dev is SYNTHETIC; we NEVER bind the host's /dev into the chroot.
# This chroot runs the customer's own /bin/sh and the customer's package
# maintainer scripts (apt/apk/dnf post-install hooks) AS ROOT ON THE BUILD HOST.
# A bind of the host /dev handed that code every host device node — /dev/nvme*,
# /dev/vda, /dev/dm-*, /dev/mapper/*, /dev/mem, /dev/kmsg — so a build could open
# the raw block device under the host and read or write the host's own root or
# another tenant's disk, straight past every filesystem ACL. The private
# namespace above stops the mount from LEAKING to the host; it does nothing about
# what the chroot can SEE, and devtmpfs or a bind would re-expose the lot. So the
# chroot gets a fresh, minimal /dev with only the character devices a package
# install needs and NO block device, no /dev/mem, no /dev/kmsg, no /dev/port. In
# the namespace that /dev is a private tmpfs the kernel drops with the namespace;
# in the fallback the char nodes are mknod'd straight into the rootfs dir (the
# build is root, so mknod needs no mount at all) and removed in umount_chroot_kfs
# so the finished rootfs ships a /dev as empty as it did when /dev was a bind.
#
# Where no namespace can be made (no unshare, no CAP_SYS_ADMIN) the kernel
# filesystems fall back to in-place /proc + /sys, tracked and lazily unmounted
# before any rm, plus the mknod'd synthetic /dev. Mounts are best-effort either
# way: if one fails the install still runs (just slow, as before), so this never
# makes a build fail that would otherwise pass.
#
# The device whitelist, shared verbatim by the namespaced and fallback paths —
# one source of truth; the twin node loops below (_mk_dev_nodes and the inline
# one in _chroot_sh) both read it, and the infra suite asserts they stay a char-
# only, block-free set. Fields: <name> <type> <major> <minor> <octal-mode>.
# Majors/minors are fixed kernel ABI (admin-guide/devices.txt). DELIBERATELY no
# block (type b) node, no mem (c 1 1), no port (c 1 4), no kmsg (c 1 11).
_PT_DEV_NODES='null c 1 3 666 zero c 1 5 666 full c 1 7 666 random c 1 8 666 urandom c 1 9 666 tty c 5 0 666 console c 5 1 600 ptmx c 5 2 666'
export _PT_DEV_NODES
_kfs_ns=0
unshare --mount --propagation private -- true 2>/dev/null && _kfs_ns=1
_kfs_mounted=""
_kfs_devrfs=""
# --userns (PT_BUILD_USERNS=1): the chroot runs as root of a fresh USER namespace
# whose ids are an unprivileged host range, in a fresh PID namespace with its own
# /proc. Off, every path below is exactly what it was. On:
#   - the rootfs dir is bind-mounted over itself with that range as its idmap, so
#     a file the install writes as namespace root lands on disk owned by 0, and
#     what is already there keeps its owner, mode, setuid bit and file capability:
#     mkfs.ext4 -d copies the same tree it copies today;
#   - /sys is read-only and the namespace holds no capability over the host's, so
#     neither /sys nor /proc/sys is writable; /dev is the same synthetic set;
#   - network and cgroup are unchanged, so pt_build_out still filters the egress.
# The range is root:2147483647:4194304 in /etc/subuid and /etc/subgid
# (infra/scripts/ensure-build-userns.sh): 64 slots of 65536 ids. It is root's
# because `unshare --map-users` writes the map through newuidmap, which grants
# only the caller's own subordinate ids. A run holds its slot by flock until it
# exits, so two concurrent builds never share host ids. A host without the range
# or without unshare refuses the build; the flag never falls back to host root.
_PT_SUBID_DIR="${PT_SUBID_DIR:-/etc}"
_PT_USERNS_LOCKS="${PT_USERNS_LOCK_DIR:-/run/pt-build-userns}"
_PT_USERNS_FIRST=2147483647
_PT_USERNS_SLOTS=64
_PT_USERNS=""
_userns_slot() {
  local line="root:$_PT_USERNS_FIRST:$((_PT_USERNS_SLOTS * 65536))" i=0
  # util-linux 2.39 is the first with this --map-users syntax and X-mount.idmap.
  if [ "$_kfs_ns" != 1 ] || ! unshare --help 2>/dev/null | grep -qF -- '--map-users=<inneruid>:<outeruid>' \
     || ! grep -qxF "$line" "$_PT_SUBID_DIR/subuid" 2>/dev/null || ! grep -qxF "$line" "$_PT_SUBID_DIR/subgid" 2>/dev/null; then
    echo "ERROR: --userns needs util-linux >= 2.39 unshare and '$line' in $_PT_SUBID_DIR/subuid and $_PT_SUBID_DIR/subgid (infra/scripts/ensure-build-userns.sh). Refusing to run the package install as host root." >&2
    exit 1
  fi
  mkdir -p "$_PT_USERNS_LOCKS"
  while [ "$i" -lt "$_PT_USERNS_SLOTS" ]; do
    exec 9>>"$_PT_USERNS_LOCKS/$i.lock"
    if flock -n 9; then _PT_USERNS=$((_PT_USERNS_FIRST + i * 65536)); return 0; fi
    i=$((i + 1))
  done
  echo "ERROR: all $_PT_USERNS_SLOTS build user-namespace slots are in use" >&2
  exit 1
}
# --- rootfs paths, resolved the way the guest will see them ----------------
# Everything below that writes into the extracted rootfs runs as HOST root, outside
# any chroot. The rootfs is tenant-controlled: an image (or the package install
# that runs tenant code inside it) can make `/sbin -> /etc/cron.hourly` or
# `/etc/hosts -> /root/.ssh/authorized_keys`, and a plain `cat > "$WORK/rfs/sbin/x"`
# then writes onto the host. So every write goes through rfs_w / rfs_d, which
# resolve the path component by component with chroot semantics: an absolute
# symlink target restarts at the rootfs root, `..` never climbs above it, 40 links
# at most. The result is always a real path under $WORK/rfs whose directories are
# real directories. Relative merged-usr links (`lib -> usr/lib`) resolve exactly as
# before, so normal images build the same rootfs.
_rfs_resolve() { # <path in rootfs> <follow the last component: 0|1>
  local root="$WORK/rfs" follow="$2" cur c link n=0
  local -a todo lt
  IFS=/ read -r -a todo <<< "$1"
  cur="$root"
  while [ "${#todo[@]}" -gt 0 ]; do
    c="${todo[0]}"; todo=("${todo[@]:1}")
    case "$c" in
      ''|.) continue ;;
      ..) [ "$cur" = "$root" ] || cur="${cur%/*}"; continue ;;
    esac
    if [ -L "$cur/$c" ] && { [ "${#todo[@]}" -gt 0 ] || [ "$follow" = 1 ]; }; then
      n=$((n + 1))
      [ "$n" -le 40 ] || { echo "ERROR: rootfs path $1: too many levels of symbolic links" >&2; return 1; }
      link=$(readlink -- "$cur/$c") || return 1
      case "$link" in /*) cur="$root" ;; esac
      lt=()
      IFS=/ read -r -a lt <<< "$link"
      todo=("${lt[@]}" "${todo[@]}")
      continue
    fi
    cur="$cur/$c"
  done
  printf '%s\n' "$cur"
}
# rfs_w <path>: the host path to (over)write <path> in the rootfs as a regular
# file, its directory created. A symlink at <path> itself is followed IN-ROOT,
# the way the guest will see it: `etc/resolv.conf -> ../run/…` keeps writing
# where it did before, and `etc/hosts -> /root/.ssh/authorized_keys` lands on
# the rootfs's own /root, never the host's. A result that is still a link
# (the 40-link cap) is refused.
rfs_w() {
  local p
  p=$(_rfs_resolve "$1" 1) || return 1
  mkdir -p -- "${p%/*}" || return 1
  if [ -L "$p" ]; then echo "ERROR: rootfs path $1 does not resolve to a file" >&2; return 1; fi
  # A device node, FIFO or socket the image left at this path: host root's `>`
  # would write INTO the device (a rootful pull keeps an image's block/char
  # nodes, so /etc/resolv.conf could be the host's own disk) or block forever
  # opening the FIFO (rootless pulls keep those). Replace it with the regular
  # file the caller is about to write, as `install` already does.
  if [ -b "$p" ] || [ -c "$p" ] || [ -p "$p" ] || [ -S "$p" ]; then rm -f -- "$p" || return 1; fi
  printf '%s\n' "$p"
}
# rfs_d <path>: the host path of directory <path> in the rootfs (symlinks inside
# the rootfs followed), created.
rfs_d() {
  local p
  p=$(_rfs_resolve "$1" 1) || return 1
  mkdir -p -- "$p" || return 1
  printf '%s\n' "$p"
}
# The mount points every chroot run uses: real directories, never links. An image
# whose /proc, /sys or /dev is a symlink would otherwise have the host-root mkdir,
# mount and mknod (and the fallback's cleanup `rm -f /dev/null …`) land wherever
# it points.
_rfs_kfs_dirs() {
  local rfs="$1" d
  for d in proc sys dev; do
    if [ -L "$rfs/$d" ] || { [ -e "$rfs/$d" ] && [ ! -d "$rfs/$d" ]; }; then rm -f -- "$rfs/$d"; fi
  done
  mkdir -p "$rfs/proc" "$rfs/sys" "$rfs/dev"
}
# Anything the package install left running in the rootfs (a postinst daemon, or
# a tenant's background loop racing the host-side writes below): killed once the
# last chroot run is over. Best effort; the namespaced userns path already kills
# its whole PID namespace.
#
# One find per pass reads every /proc/<pid>/root link itself (a readlink fork per
# host process was seconds on a busy host). A process that exits between the
# read and the kill is not an error: under `set -e` a failed kill at the end of
# an && list used to abort the whole build.
_kill_rfs_procs() {
  local r pids i
  r=$(readlink -f -- "$WORK/rfs") || return 0
  for i in 1 2 3; do
    pids=$(find /proc -mindepth 2 -maxdepth 2 -name root -lname "$r" -printf '%h\n' 2>/dev/null | sed 's|^/proc/||') || true
    [ -n "$pids" ] || return 0
    # shellcheck disable=SC2086 # one pid per word
    kill -9 $pids 2>/dev/null || true
    sleep 0.2
  done
  return 0
}
# _rfs_modtree_unlink <module dir of the guest kernel version>: drop the links an
# image planted where the module copy writes, so `cp -a`, the .ko.zst
# decompression and the modules.* indexes write real files in real directories
# (as host root, a planted `kernel/net -> /etc` would land on the host). Only
# kernel/ and the top-level modules.* indexes are touched: no distro ships a link
# there. The image's own modules (updates/, extra/, a DKMS or NVIDIA build) and
# its build/ and source/ header links stay, exactly as before.
_rfs_modtree_unlink() {
  local base="$1"
  [ -n "$base" ] && [ -d "$base" ] && [ ! -L "$base" ] || return 0
  find "$base/kernel" -type l -delete 2>/dev/null || true
  find "$base" -mindepth 1 -maxdepth 1 -name 'modules.*' -type l -delete 2>/dev/null || true
  return 0
}
# The environment a chroot run gets: nothing of the build host's (the agent's
# credentials must never reach an image's /bin/sh or package manager). The
# host binary that enters the chroot (chroot, unshare) is looked up first, in
# the build's own PATH, then run under `env -i` with only these.
_PT_CHROOT_ENV="PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin HOME=/root TERM=dumb LANG=${LANG:-C.UTF-8}"
export _PT_CHROOT_ENV

# Lay the synthetic /dev into rootfs dir $1 WITHOUT mounting anything: just the
# char nodes (mknod needs only CAP_MKNOD, which root has even where no mount can
# be made) + the std* symlinks. Used by the no-namespace fallback; the namespaced
# path has a twin inlined in _chroot_sh that lays the SAME nodes into a private
# tmpfs. Keep the two in sync — the infra suite cross-checks them.
_mk_dev_nodes() {
  local d="$1" name typ maj min mode
  set -- $_PT_DEV_NODES
  while [ $# -ge 5 ]; do
    name="$1"; typ="$2"; maj="$3"; min="$4"; mode="$5"; shift 5
    rm -f "$d/$name" 2>/dev/null || true
    mknod -m "$mode" "$d/$name" "$typ" "$maj" "$min" 2>/dev/null || true
  done
  mkdir -p "$d/pts" "$d/shm" 2>/dev/null || true
  ln -sf /proc/self/fd   "$d/fd"     2>/dev/null || true
  ln -sf /proc/self/fd/0 "$d/stdin"  2>/dev/null || true
  ln -sf /proc/self/fd/1 "$d/stdout" 2>/dev/null || true
  ln -sf /proc/self/fd/2 "$d/stderr" 2>/dev/null || true
}
mount_chroot_kfs() {
  local rfs="$1"
  _rfs_kfs_dirs "$rfs"
  if [ "${USERNS:-0}" = 1 ]; then _userns_slot; fi
  # Namespace mode: _chroot_sh mounts /proc + /sys and lays the synthetic /dev
  # per run, inside its own namespace.
  [ "$_kfs_ns" = 1 ] && return 0
  mount -t proc  proc  "$rfs/proc" 2>/dev/null && { mount --make-rslave "$rfs/proc" 2>/dev/null || true; _kfs_mounted="$rfs/proc $_kfs_mounted"; }
  mount -t sysfs sysfs "$rfs/sys"  2>/dev/null && { mount --make-rslave "$rfs/sys"  2>/dev/null || true; _kfs_mounted="$rfs/sys $_kfs_mounted"; }
  # NO `mount --bind /dev`: a synthetic, host-device-free /dev mknod'd into the
  # rootfs dir — nothing mounted here, so nothing to leak and nothing for a later
  # rm to recurse into. Removed again in umount_chroot_kfs.
  _mk_dev_nodes "$rfs/dev"
  _kfs_devrfs="$rfs"
  return 0
}
umount_chroot_kfs() {
  # set -e–proof: this also runs inside the EXIT trap, where a single failing
  # command would abort the rest of the cleanup (umounts AND the rm -rf).
  # Verified the hard way: an instrumented trap died mid-cleanup on a
  # non-zero findmnt and leaked all three mounts.
  local m d
  for m in $_kfs_mounted; do umount -l "$m" 2>/dev/null || true; done
  _kfs_mounted=""
  # Remove the fallback's mknod'd synthetic /dev so it is not captured into the
  # final ext4 (the namespaced path uses a private tmpfs, which never touches
  # the rootfs tree). Guarded on _kfs_devrfs so the namespaced path is a no-op.
  if [ -n "$_kfs_devrfs" ]; then
    d="$_kfs_devrfs/dev"
    # Never through a link: tenant code inside the chroot can swap /dev for
    # `dev -> /dev`, and this cleanup runs as host root.
    if [ ! -L "$d" ]; then
      set -- $_PT_DEV_NODES
      while [ $# -ge 5 ]; do rm -f "$d/$1" 2>/dev/null || true; shift 5; done
      rm -f "$d/fd" "$d/stdin" "$d/stdout" "$d/stderr" 2>/dev/null || true
      rmdir "$d/pts" "$d/shm" 2>/dev/null || true
    fi
    _kfs_devrfs=""
  fi
}
# _chroot_sh <script>: run `/bin/sh -c <script>` chrooted into $WORK/rfs, with
# /proc, /sys and a synthetic /dev mounted for that run. Every chroot of the
# build goes through here.
_chroot_sh() {
  # A previous run's tenant code may have swapped a mount point for a link.
  _rfs_kfs_dirs "$WORK/rfs"
  if [ -n "$_PT_USERNS" ]; then
    # --userns (see _userns_slot). The same synthetic /dev as the branch below,
    # laid by host root before the user namespace exists (mknod is not allowed
    # inside one). Then, from inside the rootfs: cd + --root=. because the
    # namespace's root cannot traverse /var/platinum (0750) to look the path up,
    # and --setuid/--setgid 0 because --map-users leaves the caller's own uid
    # (host 0) unmapped, and an unmapped uid can create no file. --mount-proc is
    # the new PID namespace's /proc. fd 9 (the slot lock) stays out of it.
    unshare --mount --propagation private -- /bin/sh -c '
      rfs="$1"; cmd="$2"; map="0:$3:65536"
      mount --bind -o X-mount.idmap="b:$map" "$rfs" "$rfs" || exit 125
      mount -t sysfs -o ro,nosuid,nodev,noexec sysfs "$rfs/sys" 2>/dev/null
      mount -t tmpfs -o mode=755,nosuid tmpfs "$rfs/dev" 2>/dev/null
      set -- $_PT_DEV_NODES
      while [ $# -ge 5 ]; do
        mknod -m "$5" "$rfs/dev/$1" "$2" "$3" "$4" 2>/dev/null || true
        shift 5
      done
      mkdir -p "$rfs/dev/pts" "$rfs/dev/shm" 2>/dev/null
      mount -t devpts -o gid=5,mode=620,ptmxmode=666 devpts "$rfs/dev/pts" 2>/dev/null
      mount -t tmpfs  -o mode=1777,nosuid,nodev   tmpfs  "$rfs/dev/shm" 2>/dev/null
      ln -sf /proc/self/fd   "$rfs/dev/fd"     2>/dev/null
      ln -sf /proc/self/fd/0 "$rfs/dev/stdin"  2>/dev/null
      ln -sf /proc/self/fd/1 "$rfs/dev/stdout" 2>/dev/null
      ln -sf /proc/self/fd/2 "$rfs/dev/stderr" 2>/dev/null
      cd "$rfs" || exit 125
      exec env -i $_PT_CHROOT_ENV "$(command -v unshare)" --user --map-users="$map" --map-groups="$map" --setuid 0 --setgid 0 \
        --pid --fork --kill-child --root=. --mount-proc=/proc -- /bin/sh -c "$cmd"' pt-chroot "$WORK/rfs" "$1" "$_PT_USERNS" 9>&-
  elif [ "$_kfs_ns" = 1 ]; then
    # /proc + /sys, then a synthetic /dev on a PRIVATE TMPFS (never a bind of the
    # host's /dev — see the whitelist rationale above; this is the twin of
    # _mk_dev_nodes). devpts for /dev/pts and a tmpfs /dev/shm round it out. All
    # of it in this run's private mount namespace, gone when the namespace exits.
    # $_PT_DEV_NODES is read from the (exported) environment by the unshared sh.
    unshare --mount --propagation private -- /bin/sh -c '
      rfs="$1"; cmd="$2"
      mount -t proc  proc  "$rfs/proc" 2>/dev/null
      mount -t sysfs sysfs "$rfs/sys"  2>/dev/null
      mount -t tmpfs -o mode=755,nosuid tmpfs "$rfs/dev" 2>/dev/null
      set -- $_PT_DEV_NODES
      while [ $# -ge 5 ]; do
        mknod -m "$5" "$rfs/dev/$1" "$2" "$3" "$4" 2>/dev/null || true
        shift 5
      done
      mkdir -p "$rfs/dev/pts" "$rfs/dev/shm" 2>/dev/null
      mount -t devpts -o gid=5,mode=620,ptmxmode=666 devpts "$rfs/dev/pts" 2>/dev/null
      mount -t tmpfs  -o mode=1777,nosuid,nodev   tmpfs  "$rfs/dev/shm" 2>/dev/null
      ln -sf /proc/self/fd   "$rfs/dev/fd"     2>/dev/null
      ln -sf /proc/self/fd/0 "$rfs/dev/stdin"  2>/dev/null
      ln -sf /proc/self/fd/1 "$rfs/dev/stdout" 2>/dev/null
      ln -sf /proc/self/fd/2 "$rfs/dev/stderr" 2>/dev/null
      exec env -i $_PT_CHROOT_ENV "$(command -v chroot)" "$rfs" /bin/sh -c "$cmd"' pt-chroot "$WORK/rfs" "$1"
  else
    # shellcheck disable=SC2086 # word-split on purpose: K=V pairs for env
    env -i $_PT_CHROOT_ENV "$(command -v chroot)" "$WORK/rfs" /bin/sh -c "$1"
  fi
}
# <<< chroot-kfs
# --one-file-system: should a mount still sit under $WORK (legacy mode, a
# failed lazy umount), rm skips it instead of deleting through it.
trap '_pt_total; umount_chroot_kfs; rm -rf --one-file-system "$WORK"' EXIT
# Route fatal signals through `exit` so the EXIT trap above actually runs:
# bash does NOT reliably run EXIT traps when killed by an unhandled signal,
# and the host-agent / timeout(1) deliver SIGTERM on build cancellation.
# (SIGKILL is unhandleable: it skips the trap and leaks $WORK, which the
# host-agent's build-scratch reaper removes after 6 h — detaching anything
# still mounted there first, and never deleting across a mount.)
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

# --rootless: the image lives in pt-builder's store, not root's. A rootless
# export writes the container's own ids into the tar, exactly as root's does.
_podman() {
  if [ "$ROOTLESS" = 1 ]; then bash "$_PT_SCRIPTS/pt-builder-podman.sh" ${STORE:+--store "$STORE"} "$@"; else podman "$@"; fi
}

if [ "$SKIP_PULL" -eq 0 ]; then
  log "Pulling image $IMAGE via podman"
  _podman pull "$IMAGE"
else
  log "Using local image $IMAGE (--skip-pull set)"
fi

log "Exporting image rootfs"
CTID=$(_podman create "$IMAGE")
_podman export "$CTID" > "$WORK/rootfs.tar"
_podman rm "$CTID" >/dev/null

# --- PRE-BUILD CAPACITY GUARD ------------------------------------------------
# Fail FAST and CLEAN if the build disk can't hold the whole build, instead of
# extracting until tar hits ENOSPC mid-stream. A mid-extraction ENOSPC produced
# 142× "No space left on device" then "tar: Exiting with failure status", failing
# every kortix-default base build once the rootfs (texlive+libreoffice+playwright
# +opencv/scipy/pandas ≈ 5.8 GB) plus the ext4 output overran the disk (2026-07-07).
# The tar is already the UNCOMPRESSED rootfs (podman export is a plain tar), so its
# byte size is a tight estimate of the extracted tree. We need room, on the WORK
# filesystem, for concurrently: the tar itself (kept until extraction ends) + the
# extracted tree (~tar size) + the final ext4 (FIT ≈ tar×1.4 + 256 MB, capped by
# MAX_SIZE_MB) + a safety margin. If the ext4 output dir ($TEMPLATE_DIR) is on a
# DIFFERENT filesystem than WORK (the normal case — both are on the data disk, but
# a caller could split them), we don't double-count the ext4 against WORK.
# The EXIT trap removes $WORK, so a guard trip leaves NO half-written debris.
TAR_MB=$(( $(stat -c%s "$WORK/rootfs.tar" 2>/dev/null || echo 0) / 1048576 ))
EXT4_EST_MB=$(( TAR_MB * 14 / 10 + 256 ))
[ "$MAX_SIZE_MB" -gt 0 ] && [ "$EXT4_EST_MB" -gt "$MAX_SIZE_MB" ] && EXT4_EST_MB="$MAX_SIZE_MB"
GUARD_MARGIN_MB=2048          # fs metadata, chroot apt writes, pt-init/agent/modules
WORK_FS=$(df -P "$WORK"          | awk 'NR==2{print $6}')
TPL_FS=$(df -P "$TEMPLATE_DIR"   | awk 'NR==2{print $6}')
# NEED on the WORK fs: tar (already written) + extracted tree + margin, and the
# ext4 too IFF the output lives on the same fs as WORK.
NEED_WORK_MB=$(( TAR_MB + TAR_MB + GUARD_MARGIN_MB ))
[ "$WORK_FS" = "$TPL_FS" ] && NEED_WORK_MB=$(( NEED_WORK_MB + EXT4_EST_MB ))
AVAIL_WORK_MB=$(( $(df -Pm "$WORK" | awk 'NR==2{print $4}') ))
log "capacity guard: rootfs tar ${TAR_MB} MB, est ext4 ${EXT4_EST_MB} MB → need ~${NEED_WORK_MB} MB on $(df -P "$WORK" | awk 'NR==2{print $6}'), have ${AVAIL_WORK_MB} MB"
if [ "$AVAIL_WORK_MB" -lt "$NEED_WORK_MB" ]; then
  echo "ERROR: insufficient build-disk space. Need ~${NEED_WORK_MB} MB on the build filesystem (rootfs tar ${TAR_MB} MB + extraction + ext4 ${EXT4_EST_MB} MB + ${GUARD_MARGIN_MB} MB margin) but only ${AVAIL_WORK_MB} MB is free at ${WORK}. Free space (reap deprecated/failed templates + prune podman images + clear build scratch) or point PT_BUILD_TMP at a larger filesystem, then retry. Aborting BEFORE extraction so nothing is half-written." >&2
  exit 1
fi
AVAIL_TPL_MB=$(df -Pm "$TEMPLATE_DIR" | awk 'NR==2{print $4}')
if [ "$KEEP_FREE_MB" -gt 0 ] && [ "$(( AVAIL_TPL_MB - EXT4_EST_MB ))" -lt "$KEEP_FREE_MB" ]; then
  echo "ERROR: insufficient disk space for the template: ~${EXT4_EST_MB} MB of the ${AVAIL_TPL_MB} MB free at ${TEMPLATE_DIR}, where ${KEEP_FREE_MB} MB must stay free." >&2
  exit 1
fi
# -----------------------------------------------------------------------------

log "Extracting tar → working dir"
mkdir "$WORK/rfs"
# File capabilities survive the extraction, and no other xattr does. podman
# export writes each file's security.capability into the tar (ping's
# cap_net_raw, newuidmap's cap_setuid, newgidmap's cap_setgid), and a plain
# `tar -xf` dropped it: every template shipped those binaries without their
# capability, so a non-root user could not ping or map a user namespace for
# rootless Docker/podman. GNU tar sets security.capability after its chown,
# which would clear it, and mkfs.ext4 -d copies it into the image.
# --xattrs-include restores that one key only: no security.selinux,
# security.ima, trusted.* or user.* from an image reaches the build host. A
# capability grants no more than the setuid-root bit tar already restores, and
# $WORK is root's 0700 scratch.
tar --xattrs --xattrs-include=security.capability -xf "$WORK/rootfs.tar" -C "$WORK/rfs"

log "Detecting distro family"
if [ -f "$WORK/rfs/etc/alpine-release" ]; then
  FAMILY=alpine
elif [ -f "$WORK/rfs/etc/debian_version" ]; then
  FAMILY=debian
elif [ -f "$WORK/rfs/etc/redhat-release" ]; then
  FAMILY=rhel
else
  FAMILY=unknown
fi
log "  → $FAMILY"

# Nameserver + hostname + hosts FIRST — apt-get update inside the chroot
# below needs DNS to reach archive.ubuntu.com; without resolv.conf the install
# silently fails and we end up with no `ip` / no `kmod` in the rootfs (that's
# how the kortix/computer build kept landing without iproute2).
# options: a lost UDP reply costs glibc its default 5 s timeout before it
# asks again (prod 2026-11-29: 2 of 3,194 fresh API calls from a sandbox
# stalled 5.03 s in name lookup, everything else ~4 ms). timeout:1 makes
# that ~1 s; attempts:3 keeps the total before giving up near the default.
cat > "$(rfs_w /etc/resolv.conf)" << 'EOF'
nameserver 1.1.1.1
nameserver 8.8.8.8
options timeout:1 attempts:3
EOF
echo "aec-sandbox" > "$(rfs_w /etc/hostname)"
# /etc/hosts: many slim base images ship this empty. Without `localhost` →
# 127.0.0.1, every in-VM service that calls `fetch("http://localhost:...")`
# (Bun, Node, Python requests with happy-eyeballs disabled) falls into the
# IPv6 ::1 path first and stalls on connect — that's exactly what kept
# kortix-master stuck at runtimeReady=false even after OpenCode was up.
cat > "$(rfs_w /etc/hosts)" << 'EOF'
127.0.0.1   localhost
::1         localhost ip6-localhost ip6-loopback
ff02::1     ip6-allnodes
ff02::2     ip6-allrouters
EOF

# Install minimal runtime tools required by pt-init (ip, mount, insmod).
# Slim base images often strip these — we bring them in.
#
# The chroot package manager reaches out over the network. A transient mirror
# flake there is fatal in the worst way: `apt-get update` prints
# "W: Some index files failed to download" but exits 0, so the following
# `apt-get install` runs against a half-populated index and reports
# "E: Unable to locate package kmod" — the rootfs then ships without insmod and
# the presence-gate below correctly refuses it, failing the whole build over a
# blip. (Reproduced 2026-07-07: one kortix-default build hit exactly this while
# every neighbouring build succeeded; the chroot apt worked again minutes later.)
# So: run the metadata refresh in its own retriable step and treat a failed
# refresh as retriable rather than blindly installing against a stale index.
_pkg_retry() { # <label> <cmd...> — up to 3 attempts w/ backoff, tolerant of blips
  local label="$1"; shift
  local i
  for i in 1 2 3; do
    if _chroot_sh "$*" 2>&1 | tail -6; then return 0; fi
    log "  ↻ $label failed (attempt $i/3) — retrying after ${i}s"
    sleep "$i"
  done
  return 1
}
log "Ensuring runtime deps (iproute2, kmod, mount) are present"
mount_chroot_kfs "$WORK/rfs"
case "$FAMILY" in
  alpine)
    _pkg_retry "apk add" "apk add --no-cache iproute2 kmod util-linux" || true
    ;;
  debian)
    # Refresh + install, each retry re-doing the refresh. The failure we're
    # guarding against (2026-07-07) is subtle: `apt-get update` returns 0 even
    # when it only fetched SOME indexes ("W: Some index files failed to
    # download … old ones used instead"), so a plain retry-on-exit-code never
    # fires — and the very next `apt-get install` then dies with "E: Unable to
    # locate package kmod" against the half-populated index. So (a) make the
    # refresh itself hard-fail on ANY missing index (`--error-on=any`) so a
    # partial blip actually triggers our retry, and (b) fold the refresh into
    # the install retry so each install attempt runs against a freshly
    # re-fetched index. `Acquire::Retries=3` handles same-attempt TCP blips.
    _pkg_retry "apt-get update" \
      "DEBIAN_FRONTEND=noninteractive apt-get update -o Acquire::Retries=3 --error-on=any" || true
    _pkg_retry "apt-get install" \
      "DEBIAN_FRONTEND=noninteractive apt-get update -o Acquire::Retries=3 >/dev/null 2>&1; DEBIAN_FRONTEND=noninteractive apt-get install -y -q --no-install-recommends iproute2 kmod mount procps" || true
    _chroot_sh "rm -rf /var/lib/apt/lists/* /var/cache/apt/* 2>/dev/null" || true
    ;;
  rhel)
    _pkg_retry "dnf install" "(microdnf install -y iproute kmod util-linux || dnf install -y iproute kmod util-linux)" || true
    ;;
esac
umount_chroot_kfs
# The last tenant code of the build has run: nothing of it may keep running
# while host root writes into the rootfs below.
_kill_rfs_procs

# Hard gate: Step 3 contractually leaves `ip`, `insmod` and `mount` in the
# rootfs. The kortix/computer incident shipped templates without iproute2 for
# months because the install failure was swallowed by `|| true` — and the
# mounts above are best-effort, so a silent failure is still reachable.
# Presence-check the final rootfs and FAIL the build instead of shipping.
# [ -e || -L ] like the /bin/sh guard below: alpine's tools are absolute
# symlinks into /bin/busybox that resolve in-guest but dangle from out here.
# PT_DEP_GATE=0 is a loud, explicit emergency override — never the default.
_missing_deps=""
_have_tool() { # <name> <candidate paths...>
  local n="$1" p; shift
  for p in "$@"; do
    [ -e "$WORK/rfs/$p" ] || [ -L "$WORK/rfs/$p" ] && return 0
  done
  _missing_deps="$_missing_deps $n"
  return 0   # accumulate; the gate below decides (set -e safe)
}
if [ "$FAMILY" != "unknown" ]; then
  _have_tool ip     sbin/ip usr/sbin/ip bin/ip usr/bin/ip
  _have_tool insmod sbin/insmod usr/sbin/insmod bin/insmod usr/bin/insmod usr/bin/kmod bin/kmod
  _have_tool mount  bin/mount usr/bin/mount sbin/mount usr/sbin/mount
  if [ -n "$_missing_deps" ]; then
    if [ "${PT_DEP_GATE:-1}" = "0" ]; then
      echo "WARNING: rootfs is missing:${_missing_deps} — shipping anyway because PT_DEP_GATE=0. This template may have no guest networking tools." >&2
    else
      echo "ERROR: runtime deps missing from rootfs after install:${_missing_deps}." >&2
      echo "       The $FAMILY package install above failed (its output is earlier in this log)." >&2
      echo "       Refusing to ship a template without its contractual tools (kortix/computer regression guard)." >&2
      exit 1
    fi
  fi
else
  echo "WARN: unknown distro family — runtime-deps install was skipped, dep gate not enforced." >&2
fi
# sinstall = symlink-safe `install -D`. NEVER use install -D into the rfs:
# coreutils ≥9.x REPLACES a symlinked ancestor with a real directory when
# creating parents. On merged-usr images (debian:12, ubuntu:22+ — i.e. nearly
# every modern base) that turned `lib -> usr/lib` into a real dir holding only
# our kernel modules, so /lib64/ld-linux → /lib/x86_64-linux-gnu/… dangled,
# EVERY dynamic binary ENOENT'd, and the guest kernel-panicked on pt-init
# ("Requested init /sbin/pt-init failed (error -2)" — hit by a real org's
# debian:12-slim template). mkdir -p follows an existing symlink-to-dir, so
# parents land where the image intends them.
sinstall() { # <mode> <src> <dst>
  local dst="$3"
  # Into the rootfs: resolved in-root (rfs_w), never through an image's link.
  case "$dst" in "$WORK/rfs"/*) dst=$(rfs_w "${dst#"$WORK/rfs"}") || return 1 ;; esac
  mkdir -p "$(dirname "$dst")"
  install -m "$1" "$2" "$dst"
}

# Belt-and-braces: copy host's `ip` as /sbin/pt-ip so pt-init has a
# fallback when the chroot apt-install still doesn't yield a working `ip`
# (e.g. webtop's libbpf-linked iproute2 is missing libbpf.so.1 in the image).
if [ -x /sbin/ip ]; then
  sinstall 0755 /sbin/ip "$WORK/rfs/sbin/pt-ip" 2>/dev/null || true
elif [ -x /usr/sbin/ip ]; then
  sinstall 0755 /usr/sbin/ip "$WORK/rfs/sbin/pt-ip" 2>/dev/null || true
fi
# And a 60-line Python fallback that uses raw ioctl(SIOCSIFADDR/...) to
# configure lo + eth0 when neither `ip` nor `pt-ip` runs (libc / libbpf
# version mismatch). Python ships in nearly every modern image.
_pt_netconf=$(rfs_w /sbin/pt-netconf)
cat > "$_pt_netconf" << 'NETEOF'
#!/usr/bin/env python3
"""Fallback network bring-up: configure lo + eth0 via raw ioctl + netlink.
Used by pt-init when neither /sbin/ip nor /sbin/pt-ip is runnable.

Two modes:
  pt-netconf <iface> <ip> <prefix>          # bring up + assign IPv4
  pt-netconf route default via <gw> <iface> # add default route

The route mode uses NETLINK_ROUTE (RTM_NEWROUTE) so it works without
iproute2 installed in the guest. Without this, GUEST→INTERNET breaks
on minimal images (no `ip` → no default route → pip install fails)."""
import fcntl, socket, struct, sys, ipaddress, os

SIOCSIFADDR    = 0x8916
SIOCSIFNETMASK = 0x891C
SIOCSIFFLAGS   = 0x8914
IFF_UP         = 0x1
IFF_RUNNING    = 0x40

# netlink constants — values from <linux/netlink.h>, <linux/rtnetlink.h>
NETLINK_ROUTE  = 0
RTM_NEWROUTE   = 24
NLM_F_REQUEST  = 0x01
NLM_F_CREATE   = 0x400
NLM_F_EXCL     = 0x200
NLM_F_ACK      = 0x04
RT_TABLE_MAIN  = 254
RT_SCOPE_UNIVERSE = 0
RTPROT_BOOT    = 3
RTN_UNICAST    = 1
RTA_DST        = 1
RTA_OIF        = 4
RTA_GATEWAY    = 5

def _pack_sockaddr(ip):
    return struct.pack("16sH2s4s8s", b"", socket.AF_INET, b"\0\0",
                       socket.inet_aton(ip), b"\0"*8)

def setflags(iface, mask):
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        ifr = struct.pack("16sh", iface.encode()[:15].ljust(16, b"\0"), 0)
        cur = struct.unpack("16sh", fcntl.ioctl(s.fileno(), 0x8913, ifr))[1]
        new = cur | mask
        fcntl.ioctl(s.fileno(), SIOCSIFFLAGS,
                    struct.pack("16sh", iface.encode()[:15].ljust(16, b"\0"), new))
    finally:
        s.close()

def setaddr(iface, ip, prefix):
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        nm = str(ipaddress.IPv4Network(f"0.0.0.0/{prefix}", strict=False).netmask)
        for op, addr in ((SIOCSIFADDR, ip), (SIOCSIFNETMASK, nm)):
            ifr = iface.encode()[:15].ljust(16, b"\0") + _pack_sockaddr(addr)[16:]
            fcntl.ioctl(s.fileno(), op, ifr)
    finally:
        s.close()

def _iface_index(iface):
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        SIOCGIFINDEX = 0x8933
        ifr = struct.pack("16si", iface.encode()[:15].ljust(16, b"\0"), 0)
        return struct.unpack("16si", fcntl.ioctl(s.fileno(), SIOCGIFINDEX, ifr))[1]
    finally:
        s.close()

def add_default_route(gw, iface):
    """RTM_NEWROUTE for 0.0.0.0/0 via gw, dev iface. Idempotent — EEXIST OK."""
    ifindex = _iface_index(iface)
    # rtmsg struct (sz=12): family u8, dst_len u8, src_len u8, tos u8,
    # table u8, protocol u8, scope u8, type u8, flags u32
    rtmsg = struct.pack("BBBBBBBBI",
        socket.AF_INET, 0, 0, 0,
        RT_TABLE_MAIN, RTPROT_BOOT, RT_SCOPE_UNIVERSE, RTN_UNICAST, 0)
    def attr(typ, payload):
        # rtattr: u16 len, u16 type, payload, padded to 4 bytes
        a = struct.pack("HH", 4 + len(payload), typ) + payload
        pad = (-len(a)) & 3
        return a + b"\0" * pad
    gw_attr  = attr(RTA_GATEWAY, socket.inet_aton(gw))
    oif_attr = attr(RTA_OIF, struct.pack("I", ifindex))
    payload = rtmsg + gw_attr + oif_attr
    # nlmsghdr: u32 len, u16 type, u16 flags, u32 seq, u32 pid
    hdr = struct.pack("IHHII",
        16 + len(payload), RTM_NEWROUTE,
        NLM_F_REQUEST | NLM_F_CREATE | NLM_F_ACK,
        1, os.getpid())
    msg = hdr + payload
    s = socket.socket(socket.AF_NETLINK, socket.SOCK_RAW, NETLINK_ROUTE)
    try:
        s.bind((os.getpid(), 0))
        s.send(msg)
        # Read ack — single nlmsghdr + nlmsgerr(error i32, orig nlmsghdr).
        # error == 0 means ok; -EEXIST (-17) means route already there — ok too.
        resp = s.recv(4096)
        if len(resp) >= 20:
            err = struct.unpack("i", resp[16:20])[0]
            if err and err != -17:
                raise OSError(-err, f"RTM_NEWROUTE failed: {os.strerror(-err)}")
    finally:
        s.close()

if __name__ == "__main__":
    args = sys.argv[1:]
    if len(args) >= 4 and args[0] == "route" and args[1] == "default" and args[2] == "via":
        # pt-netconf route default via <gw> <iface>
        gw = args[3]; iface = args[4] if len(args) > 4 else "eth0"
        add_default_route(gw, iface)
    else:
        # pt-netconf <iface> <ip> <prefix>
        iface, ip, prefix = args[0], args[1], int(args[2])
        setaddr(iface, ip, prefix)
        setflags(iface, IFF_UP | IFF_RUNNING)
NETEOF
chmod +x "$_pt_netconf"

# Embed kernel modules (vsock + virtio chain) for the GUEST kernel so
# invm-agent can load them at boot.
#
# CRITICAL: these MUST match the kernel the GUEST boots (the platinum vmlinux),
# NOT whatever kernel THIS build host happens to run. Keying off `uname -r`
# silently baked mismatched modules whenever the build host's kernel != the
# guest's (a host on a newer kernel, or a different-fleet host like one running
# 7.0.x while the guest is 6.8.x). The vsock module then fails to load,
# /dev/vsock never appears, invm-agent can't bind :18047, and EVERY sandbox
# from the template fails to start ("in-VM agent didn't respond").
#
# The REQUIRED kernel version comes from the guest vmlinux ITSELF (`file`
# prints "version <kver>"), so a wrong module source can be detected instead
# of guessed around. The old logic fell back to this host's `uname -r` when
# the canonical modules dir wasn't shipped — on waw-3 (host kernel 7.0.x,
# guest 6.8.x) that silently baked 7.0 modules into a 6.8 guest and every
# sandbox from the template hung at pt-init (vsock never loaded). Caught
# live 2026-06-10; the canonical dir is now shipped to every host and a
# version mismatch FAILS THE BUILD instead of shipping a brick.
GUEST_KERNEL_IMG=/var/platinum/data/templates/_kernel/vmlinux
WANT_KVER=$(pt_guest_kver "$GUEST_KERNEL_IMG" || true)
GUEST_MODROOT=""
if [ -n "$WANT_KVER" ]; then
  for cand in "/var/platinum/data/templates/_kernel/modules/$WANT_KVER" "/lib/modules/$WANT_KVER"; do
    [ -d "$cand" ] && { GUEST_MODROOT="$cand"; break; }
  done
  if [ -z "$GUEST_MODROOT" ]; then
    echo "ERROR: guest kernel is $WANT_KVER (from $GUEST_KERNEL_IMG) but no matching modules exist on this build host. Ship them to /var/platinum/data/templates/_kernel/modules/$WANT_KVER — building with $(uname -r) modules would brick every sandbox from this template." >&2
    exit 1
  fi
  GUEST_KVER="$WANT_KVER"
else
  # vmlinux missing/unreadable (non-standard install) — legacy behavior:
  # canonical dir if shipped, else this host's kernel (single-kernel fleets).
  GUEST_MODROOT=$(ls -d /var/platinum/data/templates/_kernel/modules/*/ 2>/dev/null | head -1 || true)
  if [ -n "$GUEST_MODROOT" ]; then
    GUEST_KVER=$(basename "$GUEST_MODROOT")
  else
    GUEST_KVER=$(uname -r)
    GUEST_MODROOT="/lib/modules/$GUEST_KVER"
  fi
fi
GUEST_MODROOT="${GUEST_MODROOT%/}"
log "Embedding kernel modules for GUEST kernel $GUEST_KVER (from $GUEST_MODROOT; build host runs $(uname -r))"
HOST_MOD_DIR="$GUEST_MODROOT/kernel"
# In-root: an image's `lib -> /lib` (absolute) must not point the module copy,
# the .ko.zst decompression and its `rm -f` at the HOST's module tree. The tree
# the image ships for this guest kernel version is KEPT (a DKMS or NVIDIA module
# for the guest kernel lives there, and modprobe.go loads it); only the links in
# the places written below are dropped, so every write lands in real directories.
[ -n "$GUEST_KVER" ] || { echo "ERROR: no guest kernel version" >&2; exit 1; }
_pt_guest_modbase=$(rfs_d "/lib/modules/$GUEST_KVER")
_rfs_modtree_unlink "$_pt_guest_modbase"
GUEST_MOD_DIR=$(rfs_d "/lib/modules/$GUEST_KVER/kernel")
# Hard guard: without a vsock module for the guest kernel the template is DOA
# (agent never binds). Fail the build loudly instead of shipping a brick.
if ! find "$HOST_MOD_DIR" -name 'vsock.ko*' 2>/dev/null | grep -q .; then
  echo "ERROR: no vsock module for guest kernel $GUEST_KVER under $HOST_MOD_DIR (this build host runs $(uname -r)). Ship the guest kernel's modules to /var/platinum/data/templates/_kernel/modules/$GUEST_KVER, or build on a host running the guest kernel." >&2
  exit 1
fi
copy_mod() {
  # $1 = module name (e.g. "vsock") — pattern matches "vsock.ko", "vsock.ko.zst", etc.
  for f in $(find "$HOST_MOD_DIR" -name "$1.ko*" 2>/dev/null); do
    rel="${f#$HOST_MOD_DIR/}"
    sinstall 0644 "$f" "$GUEST_MOD_DIR/$rel"
  done
}
copy_mod 'vsock'
copy_mod 'vmw_vsock_virtio_transport_common'
copy_mod 'vmw_vsock_virtio_transport'
copy_mod 'virtio' && copy_mod 'virtio_ring' && copy_mod 'virtio_pci'
copy_mod 'virtio_blk' && copy_mod 'virtio_net'
# FUSE + virtio-fs. fuse is usually built-in on Ubuntu's cloud kernels, but
# copy it anyway so invm-agent's init_module(2) loader has a real file to
# point at on kernels that ship fuse as a module.
copy_mod 'fuse'
copy_mod 'virtiofs'
for f in modules.dep modules.dep.bin modules.alias modules.alias.bin \
         modules.symbols modules.symbols.bin modules.builtin modules.devname; do
  sinstall 0644 "$GUEST_MODROOT/$f" "$WORK/rfs/lib/modules/$GUEST_KVER/$f" 2>/dev/null || true
done

# invm-agent's init_module(2) loader expects plain .ko, not .ko.zst. Pre-decompress
# the few modules it loads so we don't need zstd-aware tooling in the guest.
log "Decompressing kernel modules (.ko.zst → .ko)"
if command -v unzstd >/dev/null 2>&1; then
  find "$GUEST_MOD_DIR" -name '*.ko.zst' -print0 | while IFS= read -r -d '' zst; do
    out="${zst%.zst}"
    unzstd -q -o "$out" "$zst" 2>/dev/null && rm -f "$zst"
  done
elif command -v zstd >/dev/null 2>&1; then
  find "$GUEST_MOD_DIR" -name '*.ko.zst' -print0 | while IFS= read -r -d '' zst; do
    out="${zst%.zst}"
    zstd -d -q -o "$out" "$zst" 2>/dev/null && rm -f "$zst"
  done
else
  echo "WARN: no zstd/unzstd on build host — modules will stay .ko.zst and invm-agent won't be able to load them"
fi

# Nested container engines need the guest kernel's complete module dependency
# graph. Copying only top-level files is invalid: modprobe then resolves entries
# such as overlay.ko but fails on absent dependencies such as x_tables,
# nfnetlink, stp, and llc. The opt-in profile keeps ordinary templates small.
# Keep the source's compressed tree and modules.* indexes intact. The minimal
# transport modules above also remain as plain .ko files for pt-init's direct
# init_module path.
if [ "$KERNEL_MODULES" = "container" ]; then
  log "Embedding complete guest kernel module tree for nested containers"
  cp -a "$HOST_MOD_DIR/." "$GUEST_MOD_DIR/"
  find "$GUEST_MODROOT" -maxdepth 1 -type f -name 'modules.*' -exec \
    cp -a '{}' "$_pt_guest_modbase/" ';'
fi

# Inject our PID-1 init (works for any distro — replaces image's CMD/ENTRYPOINT)
log "Installing /sbin/pt-init + /usr/local/bin/invm-agent"
_pt_init=$(rfs_w /sbin/pt-init)
cat > "$_pt_init" << 'EOF'
#!/bin/sh
# pt-init bootstraps the VM: kernel mounts, vsock modules, network, cgroups
# v2, env vars — then forks invm-agent in the background and execs the image's
# entrypoint. The image becomes PID 1 in its own right (what s6/systemd/dockerd
# all expect). invm-agent runs as a regular daemon with vsock listening; it
# does not need PID 1 to bind AF_VSOCK.
mount -t proc proc /proc 2>/dev/null
mount -t sysfs sysfs /sys 2>/dev/null
mount -t devtmpfs devtmpfs /dev 2>/dev/null
mkdir -p /tmp /run /var/log
# Read the agent image beside the mandatory guest preparation, not after it.
# Best-effort only: a read failure must not prevent the normal exec attempt.
# The worker never runs the agent, so /tmp and all boot env are still ready
# before anything can reach the sandbox. Joined before the agent starts.
cat /usr/local/bin/invm-agent >/dev/null 2>&1 &
PT_AGENT_READ_PID=$!
# >>> pt-tmp — keep byte-identical in build-guest-rootfs.sh and
# template-from-docker.sh (infra/test/guest-tmp-on-disk.test.sh enforces it).
#
# /tmp on a size-capped DISK image, not on RAM. The rootfs is a fixed-size
# ext4; guest services that leak temp files (bun PTY mmap detritus, browser
# caches, opencode logs) used to fill it and wedge every SQLite user with
# ENOSPC, so /tmp needs its own cap. It used to get that cap from a tmpfs at
# 50% of RAM, and that cost RAM: a VM has no swap and a memory snapshot keeps
# tmpfs across stop/start, so every byte an agent writes to /tmp (virtualenvs,
# pip caches, uploads) is RAM the workload can never use again. Prod
# 2026-09-24: 2 of 17 active 4 GiB sandboxes had /tmp at 100% (1.96 GiB) and
# ran their agents out of memory.
#
# The image is capped at 25% of the rootfs (at least 1 GiB, never within
# 1 GiB of a full disk), recreated empty on every boot like a tmpfs, and
# mounted with `discard` so deleting a file returns its blocks to the rootfs.
# An image without mkfs.ext4, truncate or a loop device keeps the old tmpfs.
#
# A memory snapshot means a long-lived guest may never boot again, so an
# empty /tmp at boot is not a cleanup. Every hour, the sweeper deletes what
# nobody read, wrote or changed in 10 days (systemd-tmpfiles' /tmp default).
# `relatime` keeps atime current for files in use. The sweep needs GNU find:
# busybox 1.36 matches `-ctime +10` on a file changed today (Alpine 3.20,
# 2026-09-24), which would delete a just-extracted archive that keeps its
# original mtimes. Without GNU find or flock the sweep does nothing.
#
# Age alone lets one busy session fill the cap in a day. Above 80% full, the
# sweep also deletes the least recently read files until their disk blocks
# bring /tmp down to 60%. It never touches a file read, written or changed in
# the last hour, nor a name with a newline (the list is newline-separated).
#
# Either way a file goes only if `flock -n` can take it: a lock means someone
# is using it, whatever its timestamps say (the net keepalive holds
# /tmp/pt-ka.lock for its whole life and never touches it). Symlinks are not
# probed, since flock on a dangling one would create its target.
pt_tmp_img=${PT_TMP_IMG:-/var/lib/pt-tmp.ext4}
pt_tmp_dev=${PT_TMP_DEV:-/dev}
pt_tmp_on_disk() {
  command -v mkfs.ext4 >/dev/null 2>&1 || return 1
  command -v truncate >/dev/null 2>&1 || return 1
  [ -e "$pt_tmp_dev/loop-control" ] || [ -e "$pt_tmp_dev/loop0" ] || return 1
  set -- $(df -Pk / 2>/dev/null | awk 'NR==2 {print $2, $4}')
  [ -n "${2:-}" ] || return 1
  pt_tmp_cap=$(( $1 / 4 ))
  [ "$pt_tmp_cap" -ge 1048576 ] || pt_tmp_cap=1048576
  [ "$pt_tmp_cap" -le $(( $2 - 1048576 )) ] || pt_tmp_cap=$(( $2 - 1048576 ))
  [ "$pt_tmp_cap" -ge 262144 ] || return 1
  mkdir -p "${pt_tmp_img%/*}" && rm -f "$pt_tmp_img" \
    && truncate -s "$(( pt_tmp_cap * 1024 ))" "$pt_tmp_img" \
    && mkfs.ext4 -q -F -m 0 -O ^has_journal -E lazy_itable_init=1,nodiscard "$pt_tmp_img" \
    && mount -t ext4 -o loop,relatime,nosuid,nodev "$pt_tmp_img" /tmp \
    && chmod 1777 /tmp && return 0
  rm -f "$pt_tmp_img"
  return 1
}
pt_tmp_used() { df -Pk "$1" 2>/dev/null | awk 'NR==2 && $2 > 0 {print int($3 * 100 / $2)}'; }
pt_tmp_sweep() {
  # /tmp is mounted without discard: online discard on the loop device becomes
  # fallocate(PUNCH_HOLE) on its image in /, issued without freeze protection,
  # so it wrote into / while vold held it frozen for a commit (prod 2026-11-04,
  # ext4_journal_check_start warning). The space of deleted files goes back to
  # / here instead, once an hour.
  command -v fstrim >/dev/null 2>&1 && fstrim "$1" >/dev/null 2>&1
  find --version 2>/dev/null | grep -q 'GNU findutils' || return 0
  command -v flock >/dev/null 2>&1 || return 0
  find "$1" -xdev -mindepth 1 -atime +10 -mtime +10 -ctime +10 \
    \( -type l -delete -o -type f -exec flock -n {} rm -f -- {} \; \)
  find "$1" -xdev -mindepth 1 -type d -empty -mtime +10 -ctime +10 -delete
  [ "$(pt_tmp_used "$1")" -gt 80 ] 2>/dev/null || return 0
  pt_tmp_need=$(df -Pk "$1" | awk 'NR==2 {print int(($3 - $2 * 0.6) * 1024)}')
  find "$1" -xdev -mindepth 1 -type f -amin +60 -mmin +60 -cmin +60 \
      ! -name "$(printf '*\n*')" -printf '%A@\t%b\t%p\n' \
    | sort -n \
    | awk -F '\t' -v need="$pt_tmp_need" 'freed >= need {exit}
        {freed += $2 * 512; sub(/^[^\t]*\t[^\t]*\t/, ""); print}' \
    | while IFS= read -r f; do flock -n "$f" rm -f -- "$f"; done
}
# Built in the BACKGROUND: the image's mkfs + loop mount is ~100 ms that nothing
# before invm-agent needs (measured in a dev guest 2026-10-28: truncate 5 ms,
# mkfs 81 ms, loop mount 21 ms on a 10 GiB root, more on a larger one), so it
# runs while the rest of boot does and is waited for just before invm-agent
# starts -- the moment the sandbox can be reached at all (wait "$PT_TMP_PID").
#
# What the image itself shipped in /tmp is hidden by that mount, so
# template-from-docker.sh moves it to /var/lib/pt-image-tmp at build time and it
# is copied into the fresh /tmp here, as Docker would show it. Only onto a fresh
# mount, never into the rootfs's own /tmp directory.
pt_tmp_seed=${PT_TMP_SEED:-/var/lib/pt-image-tmp}
pt_tmp_seed() {
  [ -d "$pt_tmp_seed" ] || return 0
  awk '$2 == "/tmp" {f = 1} END {exit !f}' "${PT_TMP_MOUNTS:-/proc/mounts}" 2>/dev/null || return 0
  cp -a "$pt_tmp_seed/." /tmp/ 2>/dev/null
  chmod 1777 /tmp
}
( { pt_tmp_on_disk >/dev/null 2>&1 \
  || mount -t tmpfs -o size=50%,mode=1777,nosuid,nodev tmpfs /tmp 2>/dev/null; }; pt_tmp_seed ) &
PT_TMP_PID=$!
( while sleep 3600; do pt_tmp_sweep /tmp; done ) >/dev/null 2>&1 &
# <<< pt-tmp

# cgroups v2 unified hierarchy. Required by dockerd-in-dockerd (devices
# controller lives here) and by systemd-as-payload images. Idempotent —
# if the image's init re-mounts, that's fine.
mkdir -p /sys/fs/cgroup
mount -t cgroup2 none /sys/fs/cgroup 2>/dev/null

# Pick a network-config tool. Order:
#   1. image's own `ip` (apt-installed or shipped)
#   2. /sbin/pt-ip — host's `ip` copied in at template build time. May fail
#      with linker errors on slim images (e.g. webtop has no libbpf.so.1).
#   3. /sbin/pt-netconf — Python ioctl fallback. Works as long as the
#      image has python3 (most do).
# We probe by actually running each candidate, not just by `command -v`.
IP=""; NETCONF=""
if command -v ip >/dev/null 2>&1 && ip -V >/dev/null 2>&1; then
  IP=ip
elif [ -x /sbin/pt-ip ] && /sbin/pt-ip -V >/dev/null 2>&1; then
  IP=/sbin/pt-ip
elif [ -x /sbin/pt-netconf ] && command -v python3 >/dev/null 2>&1; then
  NETCONF=/sbin/pt-netconf
fi

# Loopback: kernel doesn't auto-assign 127.0.0.1/::1; without these, every
# in-VM service that binds to localhost (kortix-master, opencode, dockerd
# api socket via TCP, …) is unreachable from inside the same VM.
if [ -n "$IP" ]; then
  $IP link set lo up 2>/dev/null
  $IP addr add 127.0.0.1/8 dev lo 2>/dev/null
  $IP -6 addr add ::1/128 dev lo 2>/dev/null
elif [ -n "$NETCONF" ]; then
  $NETCONF lo 127.0.0.1 8 2>/dev/null
fi

# Load virtio + vsock chain directly (skip modprobe to avoid modules.dep parse).
# A driver the kernel already has (built in, as in the Platinum guest kernel)
# is on the virtio bus before init runs. Its .ko would only be refused, after
# insmod has read and decompressed it: ~20 ms of every boot for the vsock trio
# and virtiofs, which most templates carry as both .ko and .ko.zst.
read -r KVER < /proc/sys/kernel/osrelease || KVER=$(uname -r)
for mod in \
  /lib/modules/$KVER/kernel/drivers/virtio/virtio.ko* \
  /lib/modules/$KVER/kernel/drivers/virtio/virtio_ring.ko* \
  /lib/modules/$KVER/kernel/drivers/virtio/virtio_pci.ko* \
  /lib/modules/$KVER/kernel/net/vmw_vsock/vsock.ko* \
  /lib/modules/$KVER/kernel/net/vmw_vsock/vmw_vsock_virtio_transport_common.ko* \
  /lib/modules/$KVER/kernel/net/vmw_vsock/vmw_vsock_virtio_transport.ko* \
  /lib/modules/$KVER/kernel/drivers/net/virtio_net.ko* \
  /lib/modules/$KVER/kernel/drivers/block/virtio_blk.ko* \
  /lib/modules/$KVER/kernel/fs/fuse/fuse.ko* \
  /lib/modules/$KVER/kernel/fs/fuse/virtiofs.ko*; do
  case "$mod" in
    */vsock.ko*|*/vmw_vsock_virtio_transport*.ko*) [ -e /sys/bus/virtio/drivers/vmw_vsock_virtio_transport ] && continue ;;
    */virtiofs.ko*) [ -e /sys/bus/virtio/drivers/virtiofs ] && continue ;;
  esac
  [ -e "$mod" ] && insmod "$mod" 2>/dev/null
done

read -r CMDLINE < /proc/cmdline || CMDLINE=$(cat /proc/cmdline)
PT_IP=""; PT_GW=""; PT_MASK="24"
for tok in $CMDLINE; do
  case "$tok" in
    pt_ip=*)   PT_IP="${tok#pt_ip=}";;
    pt_gw=*)   PT_GW="${tok#pt_gw=}";;
    pt_mask=*) PT_MASK="${tok#pt_mask=}";;
  esac
done
if [ -n "$PT_IP" ]; then
  for _ in 1 2 3 4 5; do
    if [ -e /sys/class/net/eth0 ]; then
      if [ -n "$IP" ]; then
        $IP link set eth0 up
        $IP addr add "${PT_IP}/${PT_MASK}" dev eth0
        [ -n "$PT_GW" ] && $IP route add default via "$PT_GW"
      elif [ -n "$NETCONF" ]; then
        $NETCONF eth0 "$PT_IP" "$PT_MASK" 2>/dev/null
        # Default route via the Python helper uses NETLINK_ROUTE (RTM_NEWROUTE)
        # so guests without iproute2 still get internet egress. Without this,
        # `pip install` and any HTTP outbound from minimal images failed.
        [ -n "$PT_GW" ] && $NETCONF route default via "$PT_GW" eth0 2>/dev/null
      fi
      break
    fi
    sleep 0.02
  done
fi

mkdir -p /dev/pts
mount -t devpts -o gid=5,mode=620,ptmxmode=666 devpts /dev/pts 2>/dev/null
ln -sf /dev/pts/ptmx /dev/ptmx 2>/dev/null

# Sandbox env vars.
#
# Two sources, in priority order:
#   1. /etc/pt-env (file) — written by the host-agent INTO the rootfs
#      overlay via debugfs BEFORE CH boots. No size limit, no race with
#      service start. This is the canonical path going forward.
#   2. pt_env=<base64> kernel cmdline token — legacy fallback for old
#      host-agents (~1KB cmdline ceiling, silently truncates above that).
#
# Either way the result is appended to /etc/environment so PAM-style
# loaders see it, and exported into pt-init's own env below so the
# entrypoint inherits it on exec.
_pt_env_seeded=
if [ -f /etc/pt-env ]; then
  # Already KEY=VALUE per line — copy as-is.
  : > /etc/environment
  cat /etc/pt-env > /etc/environment
  _pt_env_seeded=1
else
  for tok in $CMDLINE; do
    case "$tok" in
      pt_env=*)
        enc="${tok#pt_env=}"
        decoded=$(echo "$enc" | base64 -d 2>/dev/null || echo "$enc" | base64 --decode 2>/dev/null)
        if [ -n "$decoded" ]; then
          : > /etc/environment
          IFS='&'
          for pair in $decoded; do echo "$pair" >> /etc/environment; done
          unset IFS
          _pt_env_seeded=1
        fi
        ;;
    esac
  done
fi

# Export the parsed env vars into pt-init's own environment so the
# image's entrypoint inherits them on exec — same contract as Docker's
# `-e VAR=VALUE`. Without this, /etc/environment is only loaded by PAM
# login shells, and long-running services (s6, systemd, raw daemons)
# launched by the image entrypoint see an empty env. The image then
# can't read INTERNAL_SERVICE_KEY / KORTIX_TOKEN / etc. and fails auth.
#
# CRITICAL — do NOT `. /etc/environment` (shell-source it). The values are
# UNTRUSTED sandbox env (e.g. KORTIX_COMPILED_AGENT_CONFIG is an 8 KB JSON blob
# full of spaces, backticks, $(...), ; and ()). Sourcing runs them as shell:
# the space after the first word ends the assignment and the rest is EXECUTED,
# backticks/$() do command substitution, and an unbalanced quote/brace anywhere
# in the blob is a syntax error that ABORTS pt-init. pt-init is PID 1, so its
# death is "Attempted to kill init" → kernel panic → panic=-1 reboot loop → the
# guest never brings up invm-agent → every such session failed-start after 2×30s
# (isolated on prod 2026-07-08: KORTIX_COMPILED_AGENT_CONFIG alone reproduced it).
#
# Instead parse KEY=VALUE line-by-line with NO shell evaluation: split on the
# FIRST '=' and export the value verbatim. The value is only ever assigned,
# never expanded or globbed, so no metacharacter can execute.
#
# The file is read ONCE and split into lines by the shell. A `while read` loop
# costs dash one read(2) per byte (read must not consume past the newline), and
# Kortix's 6 vCPU sandboxes carry ~196 KB of env: on prod 2026-11-10 their
# guests answered 600 ms after boot against 386 ms for the same org's small-env
# boxes, about +0.75 ms per KB, all of it before invm-agent could start.
# IFS is a newline only, so spaces and tabs stay in a value; set -f, so no
# value is globbed; blank lines vanish in the split, as they were skipped
# before. IFS (which may be unset here) and noglob are put back as found.
# infra/test/pt-init-env-export.test.sh holds it to the old loop's output.
_pt_export_env_file() {   # $1 = KEY=VALUE file; export each, no shell eval
  [ -f "$1" ] || return 0
  if [ -n "${IFS+x}" ]; then _pt_ifs=$IFS; _pt_ifs_set=1; else _pt_ifs_set=; fi
  case $- in *f*) _pt_noglob=1 ;; *) _pt_noglob= ;; esac
  set -f
  IFS='
'
  set -- $(cat "$1" 2>/dev/null)
  if [ -n "$_pt_ifs_set" ]; then IFS=$_pt_ifs; else unset IFS; fi
  [ -n "$_pt_noglob" ] || set +f
  for _line in "$@"; do
    case "$_line" in
      ''|'#'*) continue ;;   # skip blanks / comments
      *=*)
        _k=${_line%%=*}
        _v=${_line#*=}
        # Only accept well-formed shell identifiers as keys; ignore junk lines.
        case "$_k" in
          *[!A-Za-z0-9_]*|[0-9]*|'') continue ;;
        esac
        # Multiline values (e.g. the Slack initial prompt) arrive base64-encoded
        # behind an `!b64!` marker so they survive the line-based /etc/pt-env
        # format — decode them back to their real (newline-containing) value.
        # base64 -d handles this WITHOUT shell-evaluating the payload, so the
        # no-shell-eval safety property (see the block header) is preserved.
        case "$_v" in
          '!b64!'*) _v=$(printf '%s' "${_v#!b64!}" | base64 -d 2>/dev/null) ;;
        esac
        export "$_k=$_v"
        ;;
    esac
  done
}
# Docker env precedence: the image's own Config.Env (baked to /etc/pt-image-env
# at build time) is the BASE, then the create-time /etc/pt-env vars (landed in
# /etc/environment above) override on key collision — because a later export of
# the same key wins. This is why the entrypoint sees the image's declared PATH
# (e.g. /home/kortix/.local/share/pnpm/bin) unless a create-time -e PATH was set.
_pt_export_env_file /etc/pt-image-env
# /etc/environment holds create-time env only when one of the two sources above
# wrote it this boot. Otherwise it is the image's own file, in pam_env syntax,
# which Docker never applies to a container's env. Exported raw, Ubuntu's
#     PATH="/usr/local/sbin:/usr/local/bin:...:/snap/bin"
# put literal quotes into PATH (its first and last entries stopped resolving)
# and replaced the image's own ENV PATH (an image's /opt/venv/bin vanished).
# Seen 2026-11-16 by the Harbor integration build on Terminal-Bench images.
[ -z "$_pt_env_seeded" ] || _pt_export_env_file /etc/environment

# >>> pt-app-otel
# PT_APP_OTEL: what the platform would have an app's OpenTelemetry SDK send its
# traces with, KEY=VALUE words (apps/api/src/apps/traceVars.ts). Only for an app
# that says nothing of its own about it, in its variables or in the image's ENV:
# beside a setting of theirs, ours would take their traces away from where they
# go now. All of it or nothing. `export -p` also shows values, so a value with
# such a name in it counts too: then nothing is set.
if [ -n "${PT_APP_OTEL:-}" ]; then
  _pt_otel=$PT_APP_OTEL; unset PT_APP_OTEL
  case " $(export -p)" in
    *[!A-Za-z0-9_]OTEL_EXPORTER_*|*[!A-Za-z0-9_]OTEL_TRACES_EXPORTER=*|*[!A-Za-z0-9_]OTEL_SDK_DISABLED=*) ;;
    *[!A-Za-z0-9_]OTEL_CONFIG_FILE=*|*[!A-Za-z0-9_]OTEL_EXPERIMENTAL_CONFIG_FILE=*) ;;
    *)
      for _kv in $_pt_otel; do
        case "${_kv%%=*}" in
          OTEL_*[!A-Z_]*) ;;
          OTEL_*) case "$_kv" in *=*) export "$_kv" ;; esac ;;
        esac
      done ;;
  esac
  unset _pt_otel _kv
fi
# <<< pt-app-otel

# >>> pt-home
# HOME: the kernel starts init with HOME=/, and an image rarely declares it;
# Docker derives it from /etc/passwd at run time. Do the same for root, the
# user the agent and the entrypoint start as, unless the image or the
# create-time env set HOME. Without it `~`, `git config --global` and
# `pip install --user` wrote to / (giga exec.deep.home_is_users_home).
# /etc/environment counts only when this boot seeded it with the create-time env
# (_pt_env_seeded): otherwise it is the image's own file, which pt-init no longer
# exports, so a HOME line there must not stop the fix.
if [ "${HOME:-/}" = / ] && ! grep -qs '^HOME=' "${PT_VM_ROOT:-}/etc/pt-image-env" \
   && { [ -z "${_pt_env_seeded:-}" ] || ! grep -qs '^HOME=' "${PT_VM_ROOT:-}/etc/environment"; }; then
  while IFS=: read -r _pu _px _puid _pgid _pg _ph _ps; do
    [ "$_puid" = 0 ] || continue
    [ -n "$_ph" ] && export HOME="$_ph"
    break
  done 2>/dev/null < "${PT_VM_ROOT:-}/etc/passwd"
fi
# <<< pt-home

# --- Standard-Linux boot floor -------------------------------------------
# A bare microVM lacks baseline guarantees a normal Linux boot provides.
# Verified missing 2026-07-21 (Kortix incident): without these, Chromium/
# Playwright/Python-multiprocessing and many CLIs break in EVERY image, not
# just Kortix's. Set here — as root, BEFORE launching invm-agent + the image
# entrypoint — so both inherit them. All idempotent + fail-soft (a guest that
# already has any of these must not abort PID 1).
# /dev/shm as a world-writable tmpfs (was a mode-700 root dir): POSIX shm,
# multiprocessing semaphores, Chromium's default shared memory.
mkdir -p /dev/shm 2>/dev/null
mount -t tmpfs -o rw,nosuid,nodev,mode=1777 tmpfs /dev/shm 2>/dev/null || true
# /dev/fd + std* symlinks that many shells/tools reference literally.
ln -sf /proc/self/fd   /dev/fd     2>/dev/null || true
ln -sf /proc/self/fd/0 /dev/stdin  2>/dev/null || true
ln -sf /proc/self/fd/1 /dev/stdout 2>/dev/null || true
ln -sf /proc/self/fd/2 /dev/stderr 2>/dev/null || true
# nofile: kernel default 1024 soft / 4096 hard EMFILEs modern file-watchers,
# bundlers and Chromium. Root raises the hard cap high and sets a sane soft
# default; children inherit it and non-root can raise its own soft up to hard.
ulimit -Hn 1048576 2>/dev/null || true
ulimit -Sn 65536   2>/dev/null || true
# Resolvable hostname — the kernel boots as "(none)", so sudo/JVMs/some tooling
# warn or stall. Set it and make it resolve in /etc/hosts.
_hn=; [ -r /etc/hostname ] && { read -r _hn < /etc/hostname || :; }; [ -n "$_hn" ] || _hn=aec-sandbox
hostname "$_hn" 2>/dev/null || true
grep -qi "[[:space:]]$_hn\(\$\|[[:space:]]\)" /etc/hosts 2>/dev/null || echo "127.0.1.1 $_hn" >> /etc/hosts 2>/dev/null || true
# machine-id: dbus/Electron/Chromium derive identity from it; empty → warnings.
[ -s /etc/machine-id ] || head -c16 /dev/urandom 2>/dev/null | od -An -tx1 2>/dev/null | tr -d ' \n' > /etc/machine-id 2>/dev/null || true
# Default locale so Unicode-handling tools don't fall back to C and corrupt I/O
# (respects an image/sandbox-supplied LANG exported just above).
[ -n "$LANG" ] || export LANG=C.UTF-8

# Background invm-agent. It loads vsock modules itself via init_module(2) and
# binds AF_VSOCK :18047. It is the ONE load-bearing guest process: a sandbox is
# "running" iff invm-agent answers, not iff the image's CMD is alive.
# It starts with SIGHUP and SIGINT ignored (nohup, `&`) so nothing can stop it
# before it is up; it then handles both itself, which gives every command it
# runs the default dispositions back (invm-agent childenv.go).
# /tmp is ready before anything can reach the sandbox (pt-tmp block).
wait "$PT_AGENT_READ_PID" 2>/dev/null || :
wait "$PT_TMP_PID" 2>/dev/null
nohup /usr/local/bin/invm-agent >/var/log/invm-agent.log 2>&1 &
AGENT_PID=$!

# The host's module disk, when attached: the agent shows its module tree under
# /lib/modules/<kver> and makes pt-modprobe the kernel's loader, setting
# kernel.modprobe last (invm-agent modprobe.go). Wait for that, at most 3 s,
# so the entrypoint's own `modprobe` and everything below can load any module.
for _s in /sys/block/vd*/serial; do
  [ "$(cat "$_s" 2>/dev/null)" = pt-kmod ] || continue
  _i=0
  while [ "$(cat /proc/sys/kernel/modprobe 2>/dev/null)" != /usr/local/bin/pt-modprobe ] && [ "$_i" -lt 150 ]; do
    sleep 0.02; _i=$((_i + 1))
  done
done
# modules-load.d, which systemd-modules-load reads before sysctl.d: a
# Kubernetes node lists br_netfilter there and sets net.bridge.* in sysctl.d.
if [ "$(cat /proc/sys/kernel/modprobe 2>/dev/null)" = /usr/local/bin/pt-modprobe ]; then
  cat /etc/modules-load.d/*.conf /run/modules-load.d/*.conf /usr/lib/modules-load.d/*.conf 2>/dev/null \
    | sed 's/[#;].*//' | while read -r _m _rest; do [ -n "$_m" ] && /usr/local/bin/pt-modprobe -q "$_m"; done
fi
# >>> pt-gpu
# An NVIDIA GPU passed through to this VM: load the image's own driver and make
# the device nodes, as udev would (there is none). After the module disk above,
# because nvidia.ko needs modules the image does not carry (ecc). The image's
# modules.dep is the host's and does not know the driver, so it is loaded from
# its own list of dependencies. A VM without a GPU does nothing here.
#
# The guest agent answers before this is done, so a sandbox is "running" while
# its driver still loads. /dev/pt-gpu says when it is: "ok", or one line on what
# went wrong; no file yet means still loading. In /dev, which is empty at every
# boot: / would show the last boot's answer.
pt_gpu_loaded() { grep -q "^$(echo "$1" | tr - _) " "${PT_GPU_PROC:-/proc}/modules" 2>/dev/null; }
pt_gpu_mod() {
  pt_gpu_loaded "$1" && return 0
  modprobe "$1" 2>/dev/null && return 0
  _f=$(find "/lib/modules/$(uname -r)" -name "$1.ko*" 2>/dev/null | head -1)
  [ -n "$_f" ] || { pt_gpu_err="this image has no $1 module for kernel $(uname -r)"; return 1; }
  for _d in $(modinfo -F depends "$_f" | tr ',' ' '); do
    # The module disk may still be on its way: 30 s for all of them.
    until pt_gpu_loaded "$_d" || _e=$(modprobe "$_d" 2>&1); do
      [ "$pt_gpu_waits" -lt 60 ] || { pt_gpu_err="$1 needs $_d, which did not load: $_e"; return 1; }
      sleep 0.5; pt_gpu_waits=$((pt_gpu_waits + 1))
    done
  done
  _e=$(insmod "$_f" 2>&1) || { pt_gpu_err="$1 did not load: $_e"; return 1; }
}
pt_gpu_node() {  # name major minor
  _n=${PT_GPU_DEV:-/dev}/$1 _e=''
  [ -c "$_n" ] || _e=$(mknod -m 666 "$_n" c "$2" "$3" 2>&1)
  [ -c "$_n" ] || pt_gpu_err=${pt_gpu_err:-"no device node $_n: $_e"}
}
pt_gpus=$(awk '$2 ~ /^10de/' "${PT_GPU_PROC:-/proc}/bus/pci/devices" 2>/dev/null | wc -l)
if [ "$pt_gpus" -gt 0 ]; then
  pt_gpu_err='' pt_gpu_waits=0
  if pt_gpu_mod nvidia; then
    pt_gpu_mod nvidia-uvm
    # nvidia is major 195, one minor per GPU; nvidia-uvm's major is dynamic.
    _i=0
    while [ "$_i" -lt "$pt_gpus" ] && grep -q '^Device Minor:[[:space:]]*'"$_i"'$' "${PT_GPU_PROC:-/proc}"/driver/nvidia/gpus/*/information 2>/dev/null; do
      pt_gpu_node "nvidia$_i" 195 "$_i"
      _i=$((_i + 1))
    done
    pt_gpu_node nvidiactl 195 255
    _m=$(awk '$2 == "nvidia-uvm" {print $1}' "${PT_GPU_PROC:-/proc}/devices")
    if [ -n "$_m" ]; then
      pt_gpu_node nvidia-uvm "$_m" 0
      pt_gpu_node nvidia-uvm-tools "$_m" 1
    fi
    [ -n "$pt_gpu_err" ] || [ -n "$_m" ] || pt_gpu_err="nvidia-uvm registered no device"
    [ -n "$pt_gpu_err" ] || [ "$_i" -eq "$pt_gpus" ] || pt_gpu_err="the driver took $_i of $((pt_gpus)) GPUs"
  fi
  [ -z "$pt_gpu_err" ] || echo "[pt-init] GPU: $pt_gpu_err" >&2
  _r=${PT_GPU_READY:-/dev/pt-gpu}
  printf '%s\n' "${pt_gpu_err:-ok}" | tr '\n' ' ' | sed 's/ *$//' > "$_r.new" && mv "$_r.new" "$_r"
fi
# <<< pt-gpu
# >>> pt-vm-baseline — keep byte-identical in build-guest-rootfs.sh and
# template-from-docker.sh (infra/test/guest-vm-baseline.test.sh enforces it).
#
# What systemd and udev do on a normal VM before its services start
# (platinum#1444). The host puts the kernel's limits on its command line
# (host-agent guest_baseline.go); the image's sysctl.d still wins, as on any VM.
#
# binfmt_misc, which systemd mounts: multi-arch builds and emulation (docker
# buildx --platform, qemu-user-static). Without the module in the template,
# the kernel loads it through the module disk's loader.
pt_r=${PT_VM_ROOT:-}
mount -t binfmt_misc binfmt_misc "$pt_r/proc/sys/fs/binfmt_misc" 2>/dev/null
# The image's sysctl.d: procps `sysctl --system`, or, for a busybox sysctl,
# which has no --system, the same files in the same order (a name in /etc
# hides the same name further down; files sorted by name; sysctl.conf last).
# kernel.panic is the host's, so it is put back: it reboots a panicked guest
# into the host's boot watchdog, and alpine's 00-alpine.conf would make the
# guest wait 120 s first.
pt_panic=$(cat "$pt_r/proc/sys/kernel/panic" 2>/dev/null)
if sysctl --help 2>&1 | grep -q -- --system; then
  sysctl -q --system >/dev/null 2>&1
elif command -v sysctl >/dev/null 2>&1; then
  for _f in $(for _d in /etc/sysctl.d /run/sysctl.d /usr/local/lib/sysctl.d /usr/lib/sysctl.d /lib/sysctl.d; do
                ls "$pt_r$_d"/*.conf 2>/dev/null
              done | awk -F/ '!seen[$NF]++ {print $NF "\t" $0}' | LC_ALL=C sort | cut -f2) "$pt_r/etc/sysctl.conf"; do
    [ -f "$_f" ] && sysctl -q -p "$_f" >/dev/null 2>&1
  done
fi
[ -n "$pt_panic" ] && echo "$pt_panic" > "$pt_r/proc/sys/kernel/panic" 2>/dev/null
# /dev/fuse: devtmpfs creates it 0600 and udev makes it 0666, so a non-root
# user can mount FUSE (sshfs, rclone mount, AppImage).
[ -e "$pt_r/dev/fuse" ] && chmod 0666 "$pt_r/dev/fuse" 2>/dev/null
# <<< pt-vm-baseline

# Launch the image's baked entrypoint (if any) as a SUPERVISED CHILD — never as
# PID 1. The old code did `exec /sbin/pt-app`, handing PID 1 to the image CMD.
# That's fatal for the common case: base images (python, bun, node, debian,
# alpine) ship a short-lived or interactive CMD (a REPL, a shell) which hits EOF
# on the console and exits → "Attempted to kill init!" kernel panic → the whole
# VM halts → invm-agent dies → control plane sees "agent didn't respond in 90s"
# → failed-start. Keeping pt-init as PID 1 guarantees the VM (and the agent)
# survive the image CMD exiting; users exec INTO the sandbox regardless. A
# long-running daemon image (postgres, a web server) still runs exactly as
# before, just reparented under PID 1 instead of being PID 1 itself.
#
# >>> pt-app-launch
# `&` in a shell without job control starts the job with SIGINT and SIGQUIT
# ignored, and an ignored signal survives exec: nothing the image ran could be
# interrupted (postgres' fast shutdown is SIGINT). coreutils' env (8.31+) puts
# the defaults back; an image without it keeps the old start.
if [ -x /sbin/pt-app ]; then
  if env --default-signal=INT true 2>/dev/null; then
    env --default-signal=INT,QUIT /sbin/pt-app </dev/null >/var/log/pt-app.log 2>&1 &
  else
    /sbin/pt-app </dev/null >/var/log/pt-app.log 2>&1 &
  fi
fi
# <<< pt-app-launch

# PID 1 forever: reap orphans (we're the subreaper), respawn invm-agent if it
# ever dies (it's the only thing that MUST stay up), and never exit/exec away so
# nothing the image does can panic the kernel.
while :; do
  kill -0 "$AGENT_PID" 2>/dev/null || {
    nohup /usr/local/bin/invm-agent >>/var/log/invm-agent.log 2>&1 &
    AGENT_PID=$!
  }
  sleep 2
done
EOF
chmod +x "$_pt_init"
# Back-compat alias so BOTH entrypoint names always resolve. The guest is booted
# with `init=/sbin/pt-init` (host-agent main.go). A half-applied dnah→pt rename
# once shipped templates whose init was named `dnah-init` while boot asked for
# `pt-init` → kernel "Requested init /sbin/pt-init failed (error -2)" panic loop,
# surfacing only as the cryptic "in-VM agent didn't respond". Keeping the legacy
# name a symlink means a rename in EITHER direction can never strand an init.
# Beside pt-init, in the directory it was written to (already resolved in-root):
# never through the link itself, or an image that already carries
# `dnah-init -> pt-init` (a re-imported Platinum rootfs) would resolve it to
# pt-init and replace the init with a link to itself.
ln -sfn pt-init "${_pt_init%/*}/dnah-init"
# Never ship a rootfs the kernel will panic on at PID 1: the init we just wrote
# MUST exist and be executable. Fail the build loudly instead (mirrors the
# invm-agent + kmod hard guards above).
[ -x "$_pt_init" ] && [ ! -L "$_pt_init" ] || { echo "[!] FATAL: /sbin/pt-init missing or not executable — refusing to ship a DOA rootfs"; exit 3; }

# /sbin/pt-apply-env — runtime env propagator. Called by the control plane
# AFTER a warm-pool sandbox is claimed (the VM is already booted with the
# snapshot's frozen env; we need to push the per-session env in WITHOUT
# rebooting). Reads /etc/pt-env (host wrote it via vsock writeFile post-
# claim) and lands the same env in three places pt-init does at first boot:
#   1. /etc/environment — for PAM-loaded shells (interactive ssh, etc.)
#   2. /run/s6/container_environment/KEY — s6-overlay's envdir, sourced by
#      `with-contenv` wrappers used by every svc-*/run script in the image
#   3. running s6 services — bounced so they re-exec with the new envdir
# Idempotent: re-running with the same /etc/pt-env is a no-op for s6 envdir
# entries that already match.
_pt_apply_env=$(rfs_w /sbin/pt-apply-env)
cat > "$_pt_apply_env" <<'EOF'
#!/bin/sh
set -e
ENVFILE=/etc/pt-env
[ -f "$ENVFILE" ] || { echo "[pt-apply-env] $ENVFILE missing — nothing to apply" >&2; exit 0; }

# 1. /etc/environment — full overwrite. Sourced by PAM, login shells.
cp "$ENVFILE" /etc/environment

# 2. s6 envdir — one file per KEY whose content is the VALUE. with-contenv
#    reads this dir at every service start. Writing per-file means future
#    re-execs of any svc pick up the env without touching disk twice.
ENVDIR=/run/s6/container_environment
if [ -d "$ENVDIR" ]; then
  while IFS='=' read -r k v; do
    case "$k" in ''|\#*) continue ;; esac
    case "$k" in *[!A-Za-z0-9_]*) continue ;; esac
    # Decode base64-marked multiline values (see /etc/pt-env note in pt-init).
    case "$v" in
      '!b64!'*) v=$(printf '%s' "${v#!b64!}" | base64 -d 2>/dev/null) ;;
    esac
    printf '%s' "$v" > "$ENVDIR/$k"
  done < "$ENVFILE"
fi

# 3. Bounce known long-running services so they re-exec with the new envdir.
#    -r restarts the long-run; -wr blocks until ready. We don't block — the
#    control-plane already returned 201 to the caller; service restart
#    happens in the background.
if [ -d /run/service ]; then
  for svc in svc-kortix-master; do
    [ -d "/run/service/$svc" ] && s6-svc -r "/run/service/$svc" 2>/dev/null || true
  done
fi
EOF
chmod +x "$_pt_apply_env"

# in-VM agent (must be statically linked — guest rootfs may be alpine/musl
# OR debian/glibc and we can't predict which dynamic linker exists. A
# dynamic invm-agent fails at exec time with "not found" → PID 1 dies →
# kernel panic. See note in build-guest-rootfs.sh.)
[ -f "$INVM_AGENT" ] || { echo "missing $INVM_AGENT — build invm-agent first"; exit 2; }
if file "$INVM_AGENT" 2>/dev/null | grep -q "dynamically linked"; then
  echo "[!] FATAL: $INVM_AGENT is dynamically linked — rebuild with CGO_ENABLED=0"
  echo "[!]   (cd hosts/invm-agent && CGO_ENABLED=0 go build -ldflags='-s -w' -o $INVM_AGENT ./cmd/invm-agent)"
  exit 2
fi
sinstall 0755 "$INVM_AGENT" "$WORK/rfs/usr/local/bin/invm-agent"
# Its helper's name, which the agent itself links only once it is up (volhelper.go):
# /sbin/pt-app may ask for it before that.
_pt_bin=$(rfs_d /usr/local/bin)
ln -sfn /usr/local/bin/invm-agent "$_pt_bin/pt-vol"

# pt-ka — static RX-stall keepalive (see hosts/pt-ka). The host launches
# it after every memory restore; before this binary the launcher needed
# python3 in the image, which slim bases don't ship — their stateful forks
# ran with NO keepalive and hit the 25-40% inbound-stall tail. Non-fatal if
# the build host hasn't shipped it yet (host falls back to python3 in-guest).
PT_KA="${PT_KA:-/var/platinum/data/builds/pt-ka}"
if [ -f "$PT_KA" ]; then
  sinstall 0755 "$PT_KA" "$WORK/rfs/usr/local/bin/pt-ka"
else
  echo "WARN: $PT_KA missing — template will rely on in-guest python3 for the RX keepalive"
fi

# --- Bake the image's OCI Config.Env / Config.User / Config.WorkingDir -------
# Standard OCI images declare ENV (e.g. `ENV PATH=/home/kortix/.local/share/
# pnpm/bin:$PATH`), USER (`USER kortix`) and WORKDIR. Previously we discarded
# ALL of these and launched the entrypoint as root with only the host-provided
# create-time env (/etc/pt-env) — so an opencode binary on the image PATH under
# a non-root home was unreachable (no PATH → daemon never started → runtime
# never became ready). Verified Kortix incident. Fix: capture them here and
# bake them so pt-init/pt-app honour standard OCI semantics.
#
#   • /etc/pt-image-env — the image's Config.Env, KEY=VALUE per line. pt-init
#     exports these as the BASE environment, THEN lets /etc/pt-env (create-time
#     `-e` vars) override on key collision — exactly Docker precedence.
#   • /etc/pt-app-user  — the image's Config.User. pt-app drops privilege to it
#     before exec'ing the entrypoint (empty ⇒ stay root, current behaviour).
#   • /etc/pt-app-workdir — the image's Config.WorkingDir, where pt-app starts it.
#
# We inspect once here (independent of --entrypoint mode, since the image ENV/
# PATH matters even when a user just execs a shell in). Everything is best-
# effort: a missing/malformed field falls back to the pre-fix behaviour and can
# never brick the boot. Only run when we actually have the image (not --none).
IMG_USER=""
IMG_WORKDIR=""
if [ "$ENTRYPOINT_MODE" != "none" ]; then
  log "Inspecting image OCI config (Env / User / WorkingDir)"
  # One inspect, reused by the entrypoint case below via $INSPECT_JSON.
  INSPECT_JSON=$(_podman image inspect "$IMAGE" 2>/dev/null || echo '[]')
  # Config.Env is a JSON array of "KEY=VALUE" strings — emit them verbatim, one
  # per line, into a KEY=VALUE file identical in format to /etc/pt-env. NO shell
  # evaluation ever touches these values (pt-init parses line-by-line, split on
  # first '='), so a value full of spaces / $() / backticks is safe. Skip lines
  # with no '=' or a non-identifier key so junk can't poison the export loop.
  _pt_imgenv=$(rfs_w /etc/pt-image-env)
  echo "$INSPECT_JSON" | python3 -c '
import json,sys,re
try:
    d=json.load(sys.stdin)[0]
except Exception:
    sys.exit(0)
env=(d.get("Config",{}) or {}).get("Env") or []
ident=re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
for e in env:
    if "=" not in e: continue
    k=e.split("=",1)[0]
    if not ident.match(k): continue
    # /etc/pt-env is one physical line per KEY=VALUE; an image ENV whose value
    # contains a newline would corrupt the format, so drop those rare cases
    # rather than split a value across lines.
    if "\n" in e or "\r" in e: continue
    sys.stdout.write(e+"\n")
' > "$_pt_imgenv" 2>/dev/null || : > "$_pt_imgenv"
  # Config.User: "kortix", "1000", "kortix:kortix", "1000:1000". Emit verbatim;
  # pt-app resolves it via setpriv/runuser/su at boot. Empty ⇒ root (unchanged).
  IMG_USER=$(echo "$INSPECT_JSON" | python3 -c 'import json,sys
try: d=json.load(sys.stdin)[0]
except Exception: sys.exit(0)
u=(d.get("Config",{}) or {}).get("User","") or ""
print(u.strip())' 2>/dev/null || echo "")
  IMG_WORKDIR=$(echo "$INSPECT_JSON" | python3 -c 'import json,sys
try: d=json.load(sys.stdin)[0]
except Exception: sys.exit(0)
print(((d.get("Config",{}) or {}).get("WorkingDir","") or "").strip())' 2>/dev/null || echo "")
  if [ -s "$_pt_imgenv" ]; then
    log "  image ENV: $(wc -l < "$_pt_imgenv" | tr -d ' ') var(s) baked (create-time -e vars override)"
  else
    rm -f "$_pt_imgenv"   # nothing to layer; keep pt-init's read a clean no-op
  fi
  [ -n "$IMG_USER" ]    && log "  image USER: $IMG_USER (entrypoint drops privilege to it)"
  [ -n "$IMG_WORKDIR" ] && log "  image WORKDIR: $IMG_WORKDIR"
  # >>> pt-image-workdir
  # Docker gives a container its WORKDIR even when no layer created it, and a
  # build host's buildah leaves a final `WORKDIR /app` with no later step out of
  # the image: the sandbox had no /app (Harbor integration build, Terminal-Bench
  # images built from their Dockerfiles, 2026-11-16). Create it in-root, so an
  # image symlink cannot send it outside the rootfs.
  if [ -n "$IMG_WORKDIR" ] && [ "$IMG_WORKDIR" != / ]; then
    rfs_d "$IMG_WORKDIR" >/dev/null || log "  WARN: could not create the image WORKDIR $IMG_WORKDIR in the rootfs"
  fi
  # <<< pt-image-workdir
  # Bake the runtime user for pt-app to drop to. Absent file ⇒ run as root.
  if [ -n "$IMG_USER" ]; then
    printf '%s\n' "$IMG_USER" > "$(rfs_w /etc/pt-app-user)"
  fi
  # And its WORKDIR, for a command run as the app but not by pt-app: an app's
  # release command (apps/api/src/apps/releaseCmd.ts). Absent file ⇒ pt-app's own.
  if [ -n "$IMG_WORKDIR" ]; then
    printf '%s\n' "$IMG_WORKDIR" > "$(rfs_w /etc/pt-app-workdir)"
  fi
fi

# Resolve the image's intended ENTRYPOINT + CMD (Docker-style), then bake a
# /sbin/pt-app script that re-runs it. pt-init launches this as a supervised
# CHILD at boot (NOT as PID 1) so the image's daemon (postgres, redis, python
# app, ...) is up by the time a user opens a shell, while its exit can never
# panic the VM. Set PT_APP_CMD env in the guest to override.
case "$ENTRYPOINT_MODE" in
  none)
    log "Entrypoint: NONE (pure code-runner mode)"
    ;;
  auto)
    log "Resolving image ENTRYPOINT + CMD"
    # $INSPECT_JSON was captured once in the OCI-config block above.
    # Shell-quote EACH argv element (shlex.quote) so multi-word args survive —
    # e.g. nginx's CMD ["nginx","-g","daemon off;"] must stay 3 args, not split
    # "daemon off;" into two. A bare space-join + `exec $EP` word-splits it and
    # nginx dies with `invalid option: "off;"`. The quoted string is written
    # LITERALLY into pt-app's exec line below, so the shell honours the quotes at
    # runtime (quotes coming from a variable expansion would NOT be honoured).
    EP=$(echo "$INSPECT_JSON" | python3 -c 'import json,sys,shlex
try: d=json.load(sys.stdin)[0]
except Exception: sys.exit(0)
c=d.get("Config",{}) or {}; ep=c.get("Entrypoint") or []; cmd=c.get("Cmd") or []; a=ep+cmd
print(" ".join(shlex.quote(x) for x in a) if a else "")')
    # WORKDIR from Config.WorkingDir (captured above); default "/".
    WORKDIR="${IMG_WORKDIR:-/}"; [ -n "$WORKDIR" ] || WORKDIR="/"
    if [ -n "$EP" ]; then
      log "Entrypoint: $EP   (workdir: $WORKDIR)"
      _pt_app=$(rfs_w /sbin/pt-app)
      cat > "$_pt_app" << EOF
#!/bin/sh
# Auto-generated from the OCI image's ENTRYPOINT + CMD. pt-init runs us as a
# supervised child (not PID 1). exec here so signals reach the real app and so
# a long-running daemon keeps this script's PID; if the app is short-lived it
# simply exits and pt-init (PID 1) keeps the VM + agent alive.
#
# We inherit pt-init's environment: the image's Config.Env (base) with the
# create-time /etc/pt-env vars layered on top (Docker precedence) — so PATH,
# and everything else the image declared, is present here.
#
# An app's volumes come first (PT_APP_AFTER is a JSON list of them, hosts/invm-agent
# volwait.go): what the program wrote before they are mounted would go to the VM's
# own disk. An agent that cannot wait fails this, and then nothing is started.
[ -z "\${PT_APP_AFTER:-}" ] || /usr/local/bin/pt-vol await "\$PT_APP_AFTER" || {
  echo "[platinum] The program was not started: this VM cannot wait for its volumes, \$PT_APP_AFTER."; exit 1; }
cd "$WORKDIR" 2>/dev/null || true

# --- drop privilege to the image's Config.User (OCI USER) -------------------
# pt-init (PID 1) stays root; only THIS entrypoint child drops, matching Docker
# semantics. If /etc/pt-app-user is absent/empty or no drop tool works, we stay
# root — the pre-fix behaviour — so a malformed field can never brick the boot.
# setpriv is preferred (no PAM, keeps our env verbatim); runuser/su are glibc
# fallbacks. \`--\` guards against a username that looks like a flag.
_pt_run() {   # exec "\$@" as _APP_USER if set+resolvable, else as root
  if [ -z "\${_APP_USER:-}" ]; then exec "\$@"; fi
  if id "\$_APP_USER" >/dev/null 2>&1; then
    if command -v setpriv >/dev/null 2>&1; then
      exec setpriv --reuid "\$_APP_USER" --regid "\$_APP_USER" --init-groups -- "\$@" \\
        || exec setpriv --reuid "\$_APP_USER" --clear-groups -- "\$@" || exec "\$@"
    elif command -v runuser >/dev/null 2>&1; then
      exec runuser -u "\$_APP_USER" -- "\$@" || exec "\$@"
    elif command -v su >/dev/null 2>&1; then
      # su -c needs a single string; re-quote each arg so it survives the shell.
      _q=""; for _a in "\$@"; do _q="\$_q '\$(printf '%s' "\$_a" | sed "s/'/'\\\\\\\\''/g")'"; done
      exec su "\$_APP_USER" -c "exec \$_q" || exec "\$@"
    fi
  fi
  # unknown user or no tool → stay root (current behaviour), don't fail the boot
  exec "\$@"
}
_APP_USER=""
[ -f /etc/pt-app-user ] && _APP_USER="\$(head -n1 /etc/pt-app-user 2>/dev/null | tr -d ' \\t\\r\\n')"
# A "user:group" spec: setpriv/runuser take just the user for --reuid; strip the
# group half (best-effort — the primary group comes from --init-groups anyway).
case "\$_APP_USER" in *:*) _APP_USER="\${_APP_USER%%:*}" ;; esac

# PT_APP_CMD (from /etc/pt-env) overrides the baked default; eval re-parses its
# quoting. The default below is the image's argv, each element already quoted.
if [ -n "\${PT_APP_CMD:-}" ]; then
  _pt_run /bin/sh -c "exec \$PT_APP_CMD"
else
  _pt_run $EP
fi
EOF
      chmod +x "$_pt_app"
    else
      log "Entrypoint: image has no CMD/ENTRYPOINT — skipping"
    fi
    ;;
  *)
    # Only its head goes into the build log: a global template's entrypoint may be up to
    # 64 KiB (the browser templates carry their guest programs in it), and log prints it twice.
    _pt_ep_shown="$ENTRYPOINT_MODE"
    if [ "${#_pt_ep_shown}" -gt 200 ]; then _pt_ep_shown="${_pt_ep_shown:0:200}… (${#ENTRYPOINT_MODE} characters)"; fi
    log "Entrypoint: explicit — '$_pt_ep_shown'"
    _pt_app=$(rfs_w /sbin/pt-app)
    cat > "$_pt_app" << EOF
#!/bin/sh
exec sh -c "$ENTRYPOINT_MODE"
EOF
    chmod +x "$_pt_app"
    ;;
esac

# >>> pt-image-tmp
# pt-init mounts a fresh /tmp at every boot (pt-tmp block), which hides whatever
# the image itself put in /tmp. Docker shows it, and images rely on that (a
# Terminal-Bench task copies its documents to /tmp at build; Harbor build,
# 2026-11-16). Move it aside, in-root, so the mountpoint is empty and nothing is
# stored twice; pt-init copies it into the fresh /tmp at boot. An image whose
# /tmp is a symlink or empty is left alone.
_pt_tmp_dir=$(_rfs_resolve /tmp 0) || _pt_tmp_dir=""
if [ -n "$_pt_tmp_dir" ] && [ -d "$_pt_tmp_dir" ] && [ ! -L "$_pt_tmp_dir" ] \
   && [ -n "$(ls -A "$_pt_tmp_dir" 2>/dev/null)" ]; then
  if _pt_seed=$(rfs_d /var/lib/pt-image-tmp) && chmod 0700 "$_pt_seed" \
     && find "$_pt_tmp_dir" -mindepth 1 -maxdepth 1 -exec mv -- {} "$_pt_seed"/ \; ; then
    log "  image /tmp: $(ls -A "$_pt_seed" | wc -l) entries kept for every boot"
  else
    log "  WARN: could not keep the image's /tmp contents; the sandbox's /tmp starts empty"
  fi
fi
# <<< pt-image-tmp

# Build ext4.
#
# Size the rootfs to the ACTUAL staged content, not a number the caller had to
# guess. Clients shouldn't have to predeclare an ext4 size, and an under-declared
# size makes `mkfs.ext4 -d` fail cryptically. So:
#   - measure what we're about to write (image + pt-init + agent + modules),
#   - add ~40% + 256 MB headroom for fs metadata and the sandbox's first writes
#     (the disk_gb grow at boot extends this further),
#   - if --size-mb is explicit, never go BELOW the fit floor (grow to fit),
#   - enforce --max-size-mb (per-org cap) against the size we actually need,
#     with an error that says how big the image is vs the cap.
USED_MB=$(du -sm "$WORK/rfs" | cut -f1)
FIT_MB=$(( USED_MB * 14 / 10 + 256 ))
if [ "$SIZE_MB" = "auto" ]; then
  SIZE_MB="$FIT_MB"
  log "auto-sized rootfs: image is ${USED_MB} MB -> ${SIZE_MB} MB ext4 (with headroom)"
elif [ "$SIZE_MB" -lt "$FIT_MB" ]; then
  log "requested ${SIZE_MB} MB < ${FIT_MB} MB needed for ${USED_MB} MB image — growing to fit"
  SIZE_MB="$FIT_MB"
fi
if [ "$MAX_SIZE_MB" -gt 0 ] && [ "$SIZE_MB" -gt "$MAX_SIZE_MB" ]; then
  echo "ERROR: built image needs ${SIZE_MB} MB (image ${USED_MB} MB + headroom) but the template size cap is ${MAX_SIZE_MB} MB. Shrink the image or raise the cap." >&2
  exit 1
fi
# Brick guard: pt-init is #!/bin/sh — an image with no POSIX shell
# (FROM scratch, distroless) can never boot it; the guest kernel-panics with
# "init failed (error -2)". Fail at build time with an actionable error.
# (-L counts: alpine's /bin/sh is an ABSOLUTE symlink to /bin/busybox, which
# resolves to the HOST's path from out here — present in-guest, dangling here.)
if [ ! -e "$WORK/rfs/bin/sh" ] && [ ! -L "$WORK/rfs/bin/sh" ] \
   && [ ! -e "$WORK/rfs/usr/bin/sh" ] && [ ! -L "$WORK/rfs/usr/bin/sh" ]; then
  echo "ERROR: image has no /bin/sh (distroless/scratch base?) — the sandbox init needs a POSIX shell. Use a base image that ships one (alpine, debian-slim, ...)." >&2
  exit 1
fi

# Brick guard: if the image keeps its libc under /usr/lib (merged-usr) but
# /lib no longer resolves there, every dynamic binary ENOENTs in the guest and
# the kernel panics on pt-init. Refuse to ship that — fail the build loudly.
if [ -d "$WORK/rfs/usr/lib/x86_64-linux-gnu" ] && [ ! -L "$WORK/rfs/lib" ] && [ ! -d "$WORK/rfs/lib/x86_64-linux-gnu" ]; then
  echo "ERROR: /lib lost its merged-usr symlink during the build — the template would kernel-panic at boot. This is the install-D-clobbers-symlink bug; use sinstall for any write into the rfs." >&2
  exit 1
fi

log "Building ${SIZE_MB} MB ext4 image"
truncate -s "${SIZE_MB}M" "$ROOTFS"
mkfs.ext4 -d "$WORK/rfs" -F -L "$NAME" -O ^has_journal "$ROOTFS" >/dev/null

ls -la "$ROOTFS"
echo "✓ template ready at $ROOTFS"
echo ""
echo "Register with the control plane via:"
echo "  curl -X POST \$API/v1/templates -H 'Authorization: Bearer \$TOKEN' \\"
echo "    -H 'Content-Type: application/json' \\"
echo "    -d '{\"name\":\"$NAME\",\"version\":\"1.0.0\",\"kernelPath\":\"/var/platinum/data/templates/_kernel/vmlinux\",\"rootfsPath\":\"$ROOTFS\",\"defaultCpu\":1,\"defaultRamMb\":768,\"defaultDiskGb\":2}'"
