#!/usr/bin/env bash
# Build a Platinum template from any Docker/OCI image.
# Pulls the image with podman, extracts the rootfs, injects our in-VM agent +
# dnah-init + kernel modules, mkfs.ext4, returns path that can be registered as a template.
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
#
# Examples:
#   sudo template-from-docker.sh python:3.13-slim    aec-python --size-mb 768
#   sudo template-from-docker.sh postgres:16-alpine  aec-pg     --size-mb 1024
#   sudo template-from-docker.sh redis:7-alpine      aec-redis  --size-mb 384 --entrypoint auto
#
# Reference: BUILD.md §8.1.

set -euo pipefail
[ "$(id -u)" -eq 0 ] || { echo "Run as root"; exit 1; }

IMAGE="${1:?usage: $0 <image:tag> <template_name> [--size-mb N] [--entrypoint auto|none|cmd]}"
NAME="${2:?usage: $0 <image:tag> <template_name> [--size-mb N] [--entrypoint auto|none|cmd]}"
shift 2
SIZE_MB=1024          # numeric, or "auto" to size from the built image
MAX_SIZE_MB=0         # 0 = unlimited; else hard ceiling (e.g. per-org cap)
ENTRYPOINT_MODE="auto"
SKIP_PULL=0
while [ $# -gt 0 ]; do
  case "$1" in
    --size-mb)     SIZE_MB="$2"; shift 2;;
    --max-size-mb) MAX_SIZE_MB="$2"; shift 2;;
    --entrypoint)  ENTRYPOINT_MODE="$2"; shift 2;;
    --skip-pull)   SKIP_PULL=1;   shift;;
    *)             echo "unknown flag: $1"; exit 1;;
  esac
done
# A caller passing 0 (or a negative) means "size it for me" — same as "auto".
[ "$SIZE_MB" -eq 0 ] 2>/dev/null && SIZE_MB="auto"

INVM_AGENT="${INVM_AGENT:-/var/dnah/data/builds/invm-agent}"
TEMPLATE_DIR="/var/dnah/data/templates/${NAME}"
ROOTFS="${TEMPLATE_DIR}/rootfs.ext4"

mkdir -p "$TEMPLATE_DIR"
WORK=$(mktemp -d)
trap "rm -rf $WORK" EXIT
log() { printf "\n\033[36m▶\033[0m %s\n" "$*"; }

# usr-merge-safe drop-in for `install -D`. GNU `install -D` CLOBBERS a
# /lib|/sbin -> /usr/* merge symlink (Debian/Ubuntu/Fedora/RHEL) into a real
# directory — orphaning libc + the dynamic linker, so every dynamically-linked
# binary (incl. /bin/sh) fails to exec → PID 1 dies with ENOENT → kernel panic
# at first boot ("Requested init /sbin/dnah-init failed (error -2)"). `mkdir -p`
# FOLLOWS an existing symlink instead of replacing it; we then `install` WITHOUT
# -D so the file lands through the merge symlink. Identical effect to `install
# -D` on non-merged paths (e.g. /usr/local/bin), so it is safe everywhere.
uinstall() {
  local _dst="${@: -1}"
  mkdir -p "$(dirname "$_dst")"
  local _a=(); local _x; for _x in "$@"; do [ "$_x" = "-D" ] || _a+=("$_x"); done
  install "${_a[@]}"
}

if [ "$SKIP_PULL" -eq 0 ]; then
  log "Pulling image $IMAGE via podman"
  podman pull "$IMAGE"
else
  log "Using local image $IMAGE (--skip-pull set)"
fi

log "Exporting image rootfs"
CTID=$(podman create "$IMAGE")
podman export "$CTID" > "$WORK/rootfs.tar"
podman rm "$CTID" >/dev/null

log "Extracting tar → working dir"
mkdir "$WORK/rfs"
tar -xf "$WORK/rootfs.tar" -C "$WORK/rfs"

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
cat > "$WORK/rfs/etc/resolv.conf" << 'EOF'
nameserver 1.1.1.1
nameserver 8.8.8.8
EOF
echo "aec-sandbox" > "$WORK/rfs/etc/hostname"
# /etc/hosts: many slim base images ship this empty. Without `localhost` →
# 127.0.0.1, every in-VM service that calls `fetch("http://localhost:...")`
# (Bun, Node, Python requests with happy-eyeballs disabled) falls into the
# IPv6 ::1 path first and stalls on connect — that's exactly what kept
# kortix-master stuck at runtimeReady=false even after OpenCode was up.
cat > "$WORK/rfs/etc/hosts" << 'EOF'
127.0.0.1   localhost
::1         localhost ip6-localhost ip6-loopback
ff02::1     ip6-allnodes
ff02::2     ip6-allrouters
EOF

# Install minimal runtime tools required by dnah-init (ip, mount, insmod).
# Slim base images often strip these — we bring them in.
log "Ensuring runtime deps (iproute2, kmod, mount) are present"
case "$FAMILY" in
  alpine)
    chroot "$WORK/rfs" /sbin/apk add --no-cache iproute2 kmod util-linux 2>&1 | tail -3 || true
    ;;
  debian)
    chroot "$WORK/rfs" /bin/sh -c "DEBIAN_FRONTEND=noninteractive apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -q --no-install-recommends iproute2 kmod mount procps" 2>&1 | tail -5 || true
    chroot "$WORK/rfs" /bin/sh -c "rm -rf /var/lib/apt/lists/* /var/cache/apt/* 2>/dev/null" || true
    ;;
  rhel)
    chroot "$WORK/rfs" /bin/sh -c "(microdnf install -y iproute kmod util-linux 2>&1 || dnf install -y iproute kmod util-linux 2>&1) | tail -5" || true
    ;;
esac
# Belt-and-braces: copy host's `ip` as /sbin/dnah-ip so dnah-init has a
# fallback when the chroot apt-install still doesn't yield a working `ip`
# (e.g. webtop's libbpf-linked iproute2 is missing libbpf.so.1 in the image).
if [ -x /sbin/ip ]; then
  uinstall -m 0755 /sbin/ip "$WORK/rfs/sbin/dnah-ip" 2>/dev/null || true
elif [ -x /usr/sbin/ip ]; then
  uinstall -m 0755 /usr/sbin/ip "$WORK/rfs/sbin/dnah-ip" 2>/dev/null || true
fi
# And a 60-line Python fallback that uses raw ioctl(SIOCSIFADDR/...) to
# configure lo + eth0 when neither `ip` nor `dnah-ip` runs (libc / libbpf
# version mismatch). Python ships in nearly every modern image.
cat > "$WORK/rfs/sbin/dnah-netconf" << 'NETEOF'
#!/usr/bin/env python3
"""Fallback network bring-up: configure lo + eth0 via raw ioctl + netlink.
Used by dnah-init when neither /sbin/ip nor /sbin/dnah-ip is runnable.

Two modes:
  dnah-netconf <iface> <ip> <prefix>          # bring up + assign IPv4
  dnah-netconf route default via <gw> <iface> # add default route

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
        # dnah-netconf route default via <gw> <iface>
        gw = args[3]; iface = args[4] if len(args) > 4 else "eth0"
        add_default_route(gw, iface)
    else:
        # dnah-netconf <iface> <ip> <prefix>
        iface, ip, prefix = args[0], args[1], int(args[2])
        setaddr(iface, ip, prefix)
        setflags(iface, IFF_UP | IFF_RUNNING)
NETEOF
chmod +x "$WORK/rfs/sbin/dnah-netconf"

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
# Source of truth, in order:
#   1. guest modules shipped alongside the guest kernel
#      (/var/dnah/data/templates/_kernel/modules/<kver>) — always correct,
#      independent of this host's kernel.
#   2. legacy fallback: this build host's own /lib/modules/$(uname -r), correct
#      ONLY when the host runs the same kernel as the guest (the original
#      single-kernel fleet). Used until (1) is shipped to every build host.
# `|| true`: an empty glob makes `ls` exit non-zero, which under `set -euo
# pipefail` would kill the build BEFORE the uname-r fallback below — that's the
# bug that DOA'd builds on hosts without a shipped guest-modules dir.
GUEST_MODROOT=$(ls -d /var/dnah/data/templates/_kernel/modules/*/ 2>/dev/null | head -1 || true)
if [ -n "$GUEST_MODROOT" ]; then
  GUEST_KVER=$(basename "$GUEST_MODROOT")
else
  GUEST_KVER=$(uname -r)
  GUEST_MODROOT="/lib/modules/$GUEST_KVER"
fi
GUEST_MODROOT="${GUEST_MODROOT%/}"
log "Embedding kernel modules for GUEST kernel $GUEST_KVER (from $GUEST_MODROOT; build host runs $(uname -r))"
HOST_MOD_DIR="$GUEST_MODROOT/kernel"
GUEST_MOD_DIR="$WORK/rfs/lib/modules/$GUEST_KVER/kernel"
# Hard guard: without a vsock module for the guest kernel the template is DOA
# (agent never binds). Fail the build loudly instead of shipping a brick.
if ! find "$HOST_MOD_DIR" -name 'vsock.ko*' 2>/dev/null | grep -q .; then
  echo "ERROR: no vsock module for guest kernel $GUEST_KVER under $HOST_MOD_DIR (this build host runs $(uname -r)). Ship the guest kernel's modules to /var/dnah/data/templates/_kernel/modules/$GUEST_KVER, or build on a host running the guest kernel." >&2
  exit 1
fi
copy_mod() {
  # $1 = module name (e.g. "vsock") — pattern matches "vsock.ko", "vsock.ko.zst", etc.
  for f in $(find "$HOST_MOD_DIR" -name "$1.ko*" 2>/dev/null); do
    rel="${f#$HOST_MOD_DIR/}"
    uinstall -m 0644 "$f" "$GUEST_MOD_DIR/$rel"
  done
}
copy_mod 'vsock'
copy_mod 'vmw_vsock_virtio_transport_common'
copy_mod 'vmw_vsock_virtio_transport'
copy_mod 'virtio' && copy_mod 'virtio_ring' && copy_mod 'virtio_pci'
copy_mod 'virtio_blk' && copy_mod 'virtio_net'
# virtio-fs (host→guest live share at /mnt/dnah-share). fuse is usually
# built-in on Ubuntu's cloud kernels, but copy it anyway so invm-agent's
# init_module(2) loader has a real file to point at on kernels that ship
# fuse as a module. Without virtiofs.ko the guest mount silently fails
# and /mnt/dnah-share doesn't exist — verified live on dnah-base @ k 6.8.0-88.
copy_mod 'fuse'
copy_mod 'virtiofs'
for f in modules.dep modules.dep.bin modules.alias modules.alias.bin \
         modules.symbols modules.symbols.bin modules.builtin modules.devname; do
  uinstall -m 0644 "$GUEST_MODROOT/$f" "$WORK/rfs/lib/modules/$GUEST_KVER/$f" 2>/dev/null || true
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

# Inject our PID-1 init (works for any distro — replaces image's CMD/ENTRYPOINT)
log "Installing /sbin/dnah-init + /usr/local/bin/invm-agent"
cat > "$WORK/rfs/sbin/dnah-init" << 'EOF'
#!/bin/sh
# dnah-init bootstraps the VM: kernel mounts, vsock modules, network, cgroups
# v2, env vars — then forks invm-agent in the background and execs the image's
# entrypoint. The image becomes PID 1 in its own right (what s6/systemd/dockerd
# all expect). invm-agent runs as a regular daemon with vsock listening; it
# does not need PID 1 to bind AF_VSOCK.
mount -t proc proc /proc 2>/dev/null
mount -t sysfs sysfs /sys 2>/dev/null
mount -t devtmpfs devtmpfs /dev 2>/dev/null
mkdir -p /tmp /run /var/log
# /tmp on tmpfs (image-agnostic): the rootfs is a fixed-size ext4 (the
# template image's natural size + whatever disk_gb the sandbox requested).
# Long-running guest services that leak temp files (bun PTY mmap detritus,
# browser caches, opencode logs, etc) used to fill that ext4 to 100% and
# cascade-wedge every other service via SQLite ENOSPC. Mounting /tmp as
# tmpfs caps the blast radius: a leaking app eventually ENOSPC's its own
# tmpfs and fails, while the rootfs (and /workspace, /var) stay healthy.
# Size = 50% of RAM (e.g. 4 GiB on an 8 GiB VM). nosuid+nodev hardening.
# This applies to EVERY template built via this wrapper, regardless of
# image (kortix-computer, suna, custom — all benefit by virtue of
# dnah-init being our PID 1). The image's init can re-mount if it wants
# different sizing; the 2>/dev/null silences the EBUSY in that case.
mount -t tmpfs -o size=50%,mode=1777,nosuid,nodev tmpfs /tmp 2>/dev/null

# cgroups v2 unified hierarchy. Required by dockerd-in-dockerd (devices
# controller lives here) and by systemd-as-payload images. Idempotent —
# if the image's init re-mounts, that's fine.
mkdir -p /sys/fs/cgroup
mount -t cgroup2 none /sys/fs/cgroup 2>/dev/null

# Pick a network-config tool. Order:
#   1. image's own `ip` (apt-installed or shipped)
#   2. /sbin/dnah-ip — host's `ip` copied in at template build time. May fail
#      with linker errors on slim images (e.g. webtop has no libbpf.so.1).
#   3. /sbin/dnah-netconf — Python ioctl fallback. Works as long as the
#      image has python3 (most do).
# We probe by actually running each candidate, not just by `command -v`.
IP=""; NETCONF=""
if command -v ip >/dev/null 2>&1 && ip -V >/dev/null 2>&1; then
  IP=ip
elif [ -x /sbin/dnah-ip ] && /sbin/dnah-ip -V >/dev/null 2>&1; then
  IP=/sbin/dnah-ip
elif [ -x /sbin/dnah-netconf ] && command -v python3 >/dev/null 2>&1; then
  NETCONF=/sbin/dnah-netconf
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
KVER=$(uname -r)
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
  [ -e "$mod" ] && insmod "$mod" 2>/dev/null
done

CMDLINE=$(cat /proc/cmdline)
PT_IP=""; PT_GW=""; PT_MASK="24"
for tok in $CMDLINE; do
  case "$tok" in
    dnah_ip=*)   PT_IP="${tok#dnah_ip=}";;
    dnah_gw=*)   PT_GW="${tok#dnah_gw=}";;
    dnah_mask=*) PT_MASK="${tok#dnah_mask=}";;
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

# ── GPU passthrough hook ────────────────────────────────────────────────
# When the scheduler attached one or more NVIDIA GPUs via VFIO, the guest sees
# the PCI device but has no /dev/nvidia* nodes (we run a minimal init — no udev).
# Without these, nvidia-smi + every CUDA app fails with "No devices were found"
# even though the driver loaded fine. Auto-create the canonical set when a
# 10de: PCI device is present. Idempotent + no-op on non-GPU sandboxes.
if grep -q '^[0-9a-f]\+	10de' /proc/bus/pci/devices 2>/dev/null; then
  modprobe nvidia        2>/dev/null
  modprobe nvidia_uvm    2>/dev/null
  modprobe nvidia_modeset 2>/dev/null
  # nvidia.ko registers char major 195; uvm picks a dynamic major listed in
  # /proc/devices. Driver caps live under /dev/nvidia-caps (auto-created by
  # the driver via /sys/module/nvidia/.../numvfs — but only when /dev/nvidiactl
  # exists first).
  [ -e /dev/nvidia0 ]    || mknod -m 666 /dev/nvidia0   c 195 0   2>/dev/null
  [ -e /dev/nvidiactl ]  || mknod -m 666 /dev/nvidiactl c 195 255 2>/dev/null
  UVM_MAJ=$(awk '/nvidia-uvm/{print $1; exit}' /proc/devices 2>/dev/null)
  if [ -n "$UVM_MAJ" ] && [ ! -e /dev/nvidia-uvm ]; then
    mknod -m 666 /dev/nvidia-uvm c "$UVM_MAJ" 0 2>/dev/null
  fi
fi

case "$CMDLINE" in
  *dnah_vol*)
    for tok in $CMDLINE; do
      case "$tok" in
        dnah_vol*=*)
          spec="${tok#dnah_vol[0-9]*=}"; dev="${spec%%:*}"; mnt="${spec#*:}"
          for _ in 1 2 3 4 5 6 7 8 9 10; do [ -e "$dev" ] && break; sleep 0.05; done
          mkdir -p "$mnt"; mount -t ext4 "$dev" "$mnt" 2>/dev/null
          ;;
      esac
    done
    ;;
esac

# virtio-fs share: mount the host-side jail dir at /mnt/dnah-share. The
# virtiofsd daemon on the host exports <jailDir>/share with the FS tag
# "dnah-share" (see host-agent's launchCH args). Without this mount, the
# /v1/sandboxes/:id/share/* file ops still work because the host-agent reads
# the share dir directly, but the guest can't see uploaded files at
# /mnt/dnah-share.
#
# busybox's modprobe in slim Alpine rootfs is fussy with manually-injected
# .ko files (modules.dep isn't regenerated); fall back to explicit insmod
# against the .ko path so virtiofs always loads.
mkdir -p /mnt/dnah-share
modprobe virtiofs 2>/dev/null || insmod /lib/modules/$(uname -r)/kernel/fs/fuse/virtiofs.ko 2>/dev/null
mount -t virtiofs dnah-share /mnt/dnah-share 2>/dev/null || true

mkdir -p /dev/pts
mount -t devpts -o gid=5,mode=620,ptmxmode=666 devpts /dev/pts 2>/dev/null
ln -sf /dev/pts/ptmx /dev/ptmx 2>/dev/null

# Sandbox env vars.
#
# Two sources, in priority order:
#   1. /etc/dnah-env (file) — written by the host-agent INTO the rootfs
#      overlay via debugfs BEFORE CH boots. No size limit, no race with
#      service start. This is the canonical path going forward.
#   2. dnah_env=<base64> kernel cmdline token — legacy fallback for old
#      host-agents (~1KB cmdline ceiling, silently truncates above that).
#
# Either way the result is appended to /etc/environment so PAM-style
# loaders see it, and exported into dnah-init's own env below so the
# entrypoint inherits it on exec.
if [ -f /etc/dnah-env ]; then
  # Already KEY=VALUE per line — copy as-is.
  : > /etc/environment
  cat /etc/dnah-env > /etc/environment
else
  for tok in $CMDLINE; do
    case "$tok" in
      dnah_env=*)
        enc="${tok#dnah_env=}"
        decoded=$(echo "$enc" | base64 -d 2>/dev/null || echo "$enc" | base64 --decode 2>/dev/null)
        if [ -n "$decoded" ]; then
          : > /etc/environment
          IFS='&'
          for pair in $decoded; do echo "$pair" >> /etc/environment; done
          unset IFS
        fi
        ;;
    esac
  done
fi

# Export the parsed env vars into dnah-init's own environment so the
# image's entrypoint inherits them on exec — same contract as Docker's
# `-e VAR=VALUE`. Without this, /etc/environment is only loaded by PAM
# login shells, and long-running services (s6, systemd, raw daemons)
# launched by the image entrypoint see an empty env. The image then
# can't read INTERNAL_SERVICE_KEY / KORTIX_TOKEN / etc. and fails auth.
if [ -f /etc/environment ]; then
  set -a
  # shellcheck disable=SC1091
  . /etc/environment
  set +a
fi

# Background invm-agent. It loads vsock modules itself via init_module(2) and
# binds AF_VSOCK :18047. It is the ONE load-bearing guest process: a sandbox is
# "running" iff invm-agent answers, not iff the image's CMD is alive.
nohup /usr/local/bin/invm-agent >/var/log/invm-agent.log 2>&1 &
AGENT_PID=$!

# Launch the image's baked entrypoint (if any) as a SUPERVISED CHILD — never as
# PID 1. The old code did `exec /sbin/dnah-app`, handing PID 1 to the image CMD.
# That's fatal for the common case: base images (python, bun, node, debian,
# alpine) ship a short-lived or interactive CMD (a REPL, a shell) which hits EOF
# on the console and exits → "Attempted to kill init!" kernel panic → the whole
# VM halts → invm-agent dies → control plane sees "agent didn't respond in 90s"
# → failed-start. Keeping dnah-init as PID 1 guarantees the VM (and the agent)
# survive the image CMD exiting; users exec INTO the sandbox regardless. A
# long-running daemon image (postgres, a web server) still runs exactly as
# before, just reparented under PID 1 instead of being PID 1 itself.
if [ -x /sbin/dnah-app ]; then
  /sbin/dnah-app </dev/null >/var/log/dnah-app.log 2>&1 &
fi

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
chmod +x "$WORK/rfs/sbin/dnah-init"

# /sbin/dnah-apply-env — runtime env propagator. Called by the control plane
# AFTER a warm-pool sandbox is claimed (the VM is already booted with the
# snapshot's frozen env; we need to push the per-session env in WITHOUT
# rebooting). Reads /etc/dnah-env (host wrote it via vsock writeFile post-
# claim) and lands the same env in three places dnah-init does at first boot:
#   1. /etc/environment — for PAM-loaded shells (interactive ssh, etc.)
#   2. /run/s6/container_environment/KEY — s6-overlay's envdir, sourced by
#      `with-contenv` wrappers used by every svc-*/run script in the image
#   3. running s6 services — bounced so they re-exec with the new envdir
# Idempotent: re-running with the same /etc/dnah-env is a no-op for s6 envdir
# entries that already match.
cat > "$WORK/rfs/sbin/dnah-apply-env" <<'EOF'
#!/bin/sh
set -e
ENVFILE=/etc/dnah-env
[ -f "$ENVFILE" ] || { echo "[dnah-apply-env] $ENVFILE missing — nothing to apply" >&2; exit 0; }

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
chmod +x "$WORK/rfs/sbin/dnah-apply-env"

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
uinstall -m 0755 "$INVM_AGENT" "$WORK/rfs/usr/local/bin/invm-agent"

# Resolve the image's intended ENTRYPOINT + CMD (Docker-style), then bake a
# /sbin/dnah-app script that re-runs it. dnah-init launches this as a supervised
# CHILD at boot (NOT as PID 1) so the image's daemon (postgres, redis, python
# app, ...) is up by the time a user opens a shell, while its exit can never
# panic the VM. Set PT_APP_CMD env in the guest to override.
case "$ENTRYPOINT_MODE" in
  none)
    log "Entrypoint: NONE (pure code-runner mode)"
    ;;
  auto)
    log "Inspecting image ENTRYPOINT + CMD"
    INSPECT_JSON=$(podman image inspect "$IMAGE")
    EP=$(echo "$INSPECT_JSON" | python3 -c 'import json,sys; d=json.load(sys.stdin)[0]; c=d.get("Config",{}); ep=c.get("Entrypoint") or []; cmd=c.get("Cmd") or []; print(" ".join(ep+cmd) if (ep+cmd) else "")')
    WORKDIR=$(echo "$INSPECT_JSON" | python3 -c 'import json,sys; d=json.load(sys.stdin)[0]; print((d.get("Config",{}) or {}).get("WorkingDir","") or "/")')
    if [ -n "$EP" ]; then
      log "Entrypoint: $EP   (workdir: $WORKDIR)"
      cat > "$WORK/rfs/sbin/dnah-app" << EOF
#!/bin/sh
# Auto-generated from the OCI image's ENTRYPOINT + CMD. dnah-init runs us as a
# supervised child (not PID 1). exec here so signals reach the real app and so
# a long-running daemon keeps this script's PID; if the app is short-lived it
# simply exits and dnah-init (PID 1) keeps the VM + agent alive.
cd "$WORKDIR" 2>/dev/null || true
exec \${PT_APP_CMD:-$EP}
EOF
      chmod +x "$WORK/rfs/sbin/dnah-app"
    else
      log "Entrypoint: image has no CMD/ENTRYPOINT — skipping"
    fi
    ;;
  *)
    log "Entrypoint: explicit — '$ENTRYPOINT_MODE'"
    cat > "$WORK/rfs/sbin/dnah-app" << EOF
#!/bin/sh
exec sh -c "$ENTRYPOINT_MODE"
EOF
    chmod +x "$WORK/rfs/sbin/dnah-app"
    ;;
esac

# Build ext4.
#
# Size the rootfs to the ACTUAL staged content, not a number the caller had to
# guess. Clients shouldn't have to predeclare an ext4 size (Daytona doesn't),
# and an under-declared size makes `mkfs.ext4 -d` fail cryptically. So:
#   - measure what we're about to write (image + dnah-init + agent + modules),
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
log "Building ${SIZE_MB} MB ext4 image"
truncate -s "${SIZE_MB}M" "$ROOTFS"
mkfs.ext4 -d "$WORK/rfs" -F -L "$NAME" -O ^has_journal "$ROOTFS" >/dev/null

ls -la "$ROOTFS"
echo "✓ template ready at $ROOTFS"
echo ""
echo "Register with the control plane via:"
echo "  curl -X POST \$API/v1/templates -H 'Authorization: Bearer \$TOKEN' \\"
echo "    -H 'Content-Type: application/json' \\"
echo "    -d '{\"name\":\"$NAME\",\"version\":\"1.0.0\",\"kernelPath\":\"/var/dnah/data/templates/_kernel/vmlinux\",\"rootfsPath\":\"$ROOTFS\",\"defaultCpu\":1,\"defaultRamMb\":768,\"defaultDiskGb\":2}'"
