#!/usr/bin/env bash
# Build a minimal ext4 rootfs for the guest VM.
# Uses Alpine for tininess (~10 MB base). Bakes in our in-VM agent.

set -euo pipefail

. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/kernel-lib.sh"
[ "$(id -u)" -eq 0 ] || { echo "Run as root"; exit 1; }

DEST_IMG="${1:-/var/platinum/data/templates/pt-base/rootfs.ext4}"
INVM_AGENT="${2:-/var/platinum/data/builds/invm-agent}"
SIZE_MB="${SIZE_MB:-256}"

mkdir -p "$(dirname "$DEST_IMG")"
WORK=$(mktemp -d)
trap "rm -rf $WORK" EXIT

log() { printf "\n\033[36m▶ %s\033[0m\n" "$*"; }
log "Bootstrapping minimal Alpine rootfs"

# Pull Alpine minirootfs (10 MB) and extract
ALPINE_VER="3.20.3"
curl -fsSL "https://dl-cdn.alpinelinux.org/alpine/v3.20/releases/x86_64/alpine-minirootfs-${ALPINE_VER}-x86_64.tar.gz" \
  | tar xz -C "$WORK"

# Configure essentials
# options: a lost UDP reply costs glibc its default 5 s timeout before it
# asks again (prod 2026-11-29: 2 of 3,194 fresh API calls from a sandbox
# stalled 5.03 s in name lookup, everything else ~4 ms). timeout:1 makes
# that ~1 s; attempts:3 keeps the total before giving up near the default.
cat > "$WORK/etc/resolv.conf" << 'EOF'
nameserver 1.1.1.1
nameserver 8.8.8.8
options timeout:1 attempts:3
EOF
echo "aec-sandbox" > "$WORK/etc/hostname"
cat > "$WORK/etc/inittab" << 'EOF'
::sysinit:/sbin/openrc sysinit
::sysinit:/sbin/openrc boot
::wait:/sbin/openrc default
ttyS0::respawn:/sbin/getty -L 0 ttyS0 vt100
hvc0::respawn:/sbin/getty -L 0 hvc0 vt100
::ctrlaltdel:/sbin/reboot
::shutdown:/sbin/openrc shutdown
EOF
mkdir -p "$WORK/proc" "$WORK/sys" "$WORK/dev" "$WORK/var/log" "$WORK/run"

# Tiny init: mount essentials (tolerant), load modules, configure network from cmdline,
# exec in-VM agent. PID 1 must NEVER exit (kernel panics) — always exec a shell at the end.
cat > "$WORK/sbin/pt-init" << 'EOF'
#!/bin/sh
# Slim pt-init — boot path optimization (no vsock, no waits, single cmdline parse).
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
ip link set lo up 2>/dev/null

# virtio_net / virtio_pci are CONFIG_*=y built-in on Ubuntu's kernel — no
# need to load. The vsock stack is modules-only on Ubuntu, so we modprobe
# them in dependency order. We use modprobe (from apk add kmod) so .ko.zst
# files load correctly; busybox's insmod doesn't handle zstd compression.
modprobe vsock 2>/dev/null
modprobe vmw_vsock_virtio_transport_common 2>/dev/null
modprobe vmw_vsock_virtio_transport 2>/dev/null
# FUSE + virtio-fs modules (modular on Ubuntu).
modprobe fuse 2>/dev/null
modprobe virtiofs 2>/dev/null

# Parse cmdline once
CMDLINE=$(cat /proc/cmdline)
PT_IP=""; PT_GW=""; PT_MASK="24"
for tok in $CMDLINE; do
  case "$tok" in
    pt_ip=*)   PT_IP="${tok#pt_ip=}";;
    pt_gw=*)   PT_GW="${tok#pt_gw=}";;
    pt_mask=*) PT_MASK="${tok#pt_mask=}";;
  esac
done

# Configure eth0 (try immediately; if device hasn't appeared yet, brief retry)
if [ -n "$PT_IP" ]; then
  for _ in 1 2 3 4 5; do
    if [ -e /sys/class/net/eth0 ]; then
      ip link set eth0 up
      ip addr add "${PT_IP}/${PT_MASK}" dev eth0
      [ -n "$PT_GW" ] && ip route add default via "$PT_GW"
      break
    fi
    sleep 0.02
  done
fi


# /dev/pts for terminal pty support (lazy — only matters when terminal opens)
mkdir -p /dev/pts
mount -t devpts -o gid=5,mode=620,ptmxmode=666 devpts /dev/pts 2>/dev/null
ln -sf /dev/pts/ptmx /dev/ptmx 2>/dev/null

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

# Hand off to invm-agent (it logs to its own file; no tee fork)
# /tmp is ready before anything can reach the sandbox (pt-tmp block).
wait "$PT_AGENT_READ_PID" 2>/dev/null || :
wait "$PT_TMP_PID" 2>/dev/null
exec /usr/local/bin/invm-agent
EOF
chmod +x "$WORK/sbin/pt-init"
# Back-compat alias so BOTH entrypoint names always resolve. The guest boots with
# `init=/sbin/pt-init`; a half-applied dnah→pt rename once shipped a rootfs whose
# init was `dnah-init` while boot asked for `pt-init` → kernel panic "Requested
# init /sbin/pt-init failed (error -2)". A legacy symlink means a rename in either
# direction can never strand the init.
ln -sf pt-init "$WORK/sbin/dnah-init"
[ -x "$WORK/sbin/pt-init" ] || { echo "[!] FATAL: /sbin/pt-init missing or not executable — refusing to ship a DOA rootfs"; exit 3; }

# Bake in the in-VM agent. Abort if it's missing — building a rootfs with the
# sleep-forever stub used to ship silently and every sandbox would hang at PID 1
# with a one-line WARNING the operator never read. Build the agent first:
#   ( cd hosts/invm-agent && CGO_ENABLED=0 go build -ldflags='-s -w' -o /var/platinum/data/builds/invm-agent ./cmd/invm-agent )
if [ ! -f "$INVM_AGENT" ]; then
  echo "[!] FATAL: in-VM agent not found at $INVM_AGENT"
  echo "[!] Build it first:"
  echo "[!]   (cd hosts/invm-agent && CGO_ENABLED=0 go build -ldflags='-s -w' -o $INVM_AGENT ./cmd/invm-agent)"
  echo "[!] Then re-run this script."
  exit 3
fi
# Verify the agent is statically linked. The guest rootfs is Alpine (musl);
# a glibc-dynamic agent fails at exec time with "not found" because
# /lib64/ld-linux-x86-64.so.2 doesn't exist there, and pt-init panics PID 1
# → kernel panic. This blocked virtio-fs in trial week and is invisible
# without serial console. Refuse to build rather than ship a broken template.
if file "$INVM_AGENT" 2>/dev/null | grep -q "dynamically linked"; then
  echo "[!] FATAL: $INVM_AGENT is dynamically linked — rebuild with CGO_ENABLED=0"
  echo "[!]   (cd hosts/invm-agent && CGO_ENABLED=0 go build -ldflags='-s -w' -o $INVM_AGENT ./cmd/invm-agent)"
  exit 3
fi
install -m 0755 "$INVM_AGENT" "$WORK/usr/local/bin/invm-agent"
log "in-VM agent installed: $(stat -c%s $INVM_AGENT) bytes"

# Embed kernel modules needed by guest (vsock + virtio-vsock).
# Ubuntu kernel ships these as modules; we modprobe them in pt-init.
#
# CRITICAL: the modules MUST match the kernel the GUEST boots (the platinum
# vmlinux), NOT whatever kernel THIS build host happens to run. Keying off
# `uname -r` silently baked mismatched modules whenever the build host drifted
# (unattended apt → 6.8.0-124 while the guest vmlinux is pinned at 6.8.0-88):
# vsock then fails to insmod in the guest, invm-agent never binds AF_VSOCK, and
# every VM from the image hangs at pt-init. Derive the required kver from the
# guest vmlinux ITSELF (`file` prints "version <kver>"), prefer the canonical
# _kernel/modules/<kver> dir that get-vmlinux.sh stages (drift-proof), and
# hard-fail if there's no vsock.ko for that kver — never ship a brick.
# Mirrors template-from-docker.sh (the primary builder).
log "Embedding kernel modules for vsock + virtio + ext4"
GUEST_KERNEL_IMG=/var/platinum/data/templates/_kernel/vmlinux
WANT_KVER=$(pt_guest_kver "$GUEST_KERNEL_IMG" || true)
HOST_KVER=$(uname -r)
GUEST_KVER="$WANT_KVER"; MODROOT=""
if [ -n "$WANT_KVER" ]; then
  for cand in "/var/platinum/data/templates/_kernel/modules/$WANT_KVER" \
              "/usr/lib/modules/$WANT_KVER" "/lib/modules/$WANT_KVER"; do
    [ -d "$cand/kernel" ] && { MODROOT="$cand"; break; }
  done
  if [ -z "$MODROOT" ]; then
    echo "[!] FATAL: guest kernel is $WANT_KVER (from $GUEST_KERNEL_IMG) but no matching modules on this host." \
         "Stage them: bash infra/scripts/get-vmlinux.sh $GUEST_KERNEL_IMG (this host runs $HOST_KVER)."
    exit 5
  fi
else
  # vmlinux missing (non-standard install) — legacy: canonical dir if shipped,
  # else this host's own kernel (single-kernel fleets).
  MODROOT=$(ls -d /var/platinum/data/templates/_kernel/modules/*/ 2>/dev/null | head -1 | sed 's:/*$::')
  [ -n "$MODROOT" ] && GUEST_KVER=$(basename "$MODROOT") || { GUEST_KVER="$HOST_KVER"; MODROOT="/lib/modules/$HOST_KVER"; }
fi
HOST_MOD_DIR="$MODROOT/kernel"
GUEST_MOD_DIR="$WORK/lib/modules/$GUEST_KVER/kernel"
log "  guest kernel=$GUEST_KVER  modroot=$MODROOT  (build host runs $HOST_KVER)"
# Hard guard: no vsock.ko for the guest kernel → the template is DOA. Fail loud.
if ! find "$HOST_MOD_DIR" -name 'vsock.ko*' 2>/dev/null | grep -q .; then
  echo "[!] FATAL: no vsock module for guest kernel $GUEST_KVER under $HOST_MOD_DIR (this host runs $HOST_KVER)." \
       "Stage the guest kernel's modules: bash infra/scripts/get-vmlinux.sh $GUEST_KERNEL_IMG."
  exit 5
fi

# Glob for the specific .ko (.zst|.xz) files we need
copy_mod() {
  local pattern="$1"
  for f in $(find "$HOST_MOD_DIR" -name "$pattern*" 2>/dev/null); do
    rel="${f#$HOST_MOD_DIR/}"
    install -D -m 0644 "$f" "$GUEST_MOD_DIR/$rel"
  done
}
copy_mod 'vsock.ko'
copy_mod 'vmw_vsock_virtio_transport_common.ko'
copy_mod 'vmw_vsock_virtio_transport.ko'
copy_mod 'virtio.ko'
copy_mod 'virtio_ring.ko'
copy_mod 'virtio_pci.ko'
copy_mod 'virtio_blk.ko'
copy_mod 'virtio_net.ko'
# virtio-fs (fuse + virtiofs). Lives under fs/fuse/ in the kernel tree.
copy_mod 'fuse.ko'
copy_mod 'virtiofs.ko'

# Decompress any .ko.zst we just copied. Alpine's busybox insmod (the only
# in-guest loader available in our slim init) cannot read .ko.zst even when
# zstd is installed. Without this step, vsock.ko.zst lands compressed, the
# guest insmod fails, invm-agent never binds AF_VSOCK, and the host-agent
# times out with "in-VM agent didn't respond within 15s". Match the same
# step template-from-docker.sh already does for non-alpine templates — it's
# the difference between "8 GiB kortix rootfs works on every host" and
# "pt-base only works on hosts with the SAME host kernel as the builder
# (because the modules.dep.bin then happens to match)".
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
  echo "[!] FATAL: no zstd/unzstd on build host — the rootfs would ship .ko.zst" \
       "which the guest can't load. install zstd: apt-get install -y zstd"
  exit 4
fi

# Copy modules.* metadata files so depmod/modprobe work (from the GUEST kver's
# modroot — matches GUEST_MOD_DIR above, not the build host's kernel).
for f in modules.dep modules.dep.bin modules.alias modules.alias.bin \
         modules.symbols modules.symbols.bin modules.builtin \
         modules.builtin.alias.bin modules.devname modules.builtin.modinfo; do
  install -D -m 0644 "$MODROOT/$f" "$WORK/lib/modules/$GUEST_KVER/$f" 2>/dev/null || true
done

# Add useful packages — kmod, python3 for http.server, curl, bash for terminal
log "Installing apk packages"
chroot "$WORK" /sbin/apk add --no-cache kmod python3 curl bash 2>/dev/null || {
  log "apk install partial; will use fallbacks"
}

# Build the ext4 image
log "Building ext4 image (${SIZE_MB} MB)"
truncate -s "${SIZE_MB}M" "$DEST_IMG"
mkfs.ext4 -d "$WORK" -F -L aec-rootfs -O ^has_journal "$DEST_IMG" >/dev/null

ls -la "$DEST_IMG"
echo "✓ rootfs ready at $DEST_IMG"
