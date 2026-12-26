#!/usr/bin/env bash
# Provider-agnostic sandbox-host installer. Run on a fresh Ubuntu 24.04 box
# after the per-provider provision script has rsync'd /opt/platinum.
#
# Usage (typical, called automatically from infra/scripts/providers/<kind>.sh):
#   PT_BOOTSTRAP_TOKEN=htok_... \
#   PT_API_URL=https://api.platinum.dev \
#   PT_ADMIN_TOKEN=...  \
#   PROVIDER=aws  PROVIDER_INSTANCE_ID=i-...  PROVIDER_REGION=us-east-2 \
#   bash infra/scripts/host-install.sh
#
# Split-box (separate CP box — the production layout): also pass
#   PT_VSOCK_RPC=1 \
#   PT_VSOCK_RPC_TOKEN=<same value as the CP's PT_VSOCK_PROXY_TOKEN> \
#   PT_CP_IP=<control-plane public IP>          # nft-allowlists :18048 to it
# and this script auto-generates the vsock-rpc TLS cert (ECDSA P-256, CA:TRUE —
# the one footgun that silently excludes a host from scheduling), turns on the
# :18048 proxy, firewalls it to the CP, and prints the cert + the exact command
# to register it in the CP's PT_VSOCK_PROXY_CA bundle. See docs/prod-bringup-runbook.md.
#
# Idempotent: re-runs cleanly on an already-installed host (apt-get is a no-op,
# host-agent build replaces the binary, systemd unit is rewritten, host-agent
# re-registers under the same host_id from /var/lib/platinum/host-id).
#
# Skips postgres install on purpose — sandbox hosts only need KVM + go +
# cloud-hypervisor + the agent. CP is elsewhere.
#
# GPU bind: if /dev/vfio/* already has numbered group nodes (i.e. operator
# pre-bound GPUs to vfio-pci before running this), host-agent will detect
# gpu_total automatically. We do NOT touch vfio config here — provider scripts
# handle GPU prep before calling us, since the right vfio recipe varies by
# hypervisor exposure (bare-metal vs virtualized noiommu fallback).
set -euo pipefail
: "${PT_BOOTSTRAP_TOKEN:?set PT_BOOTSTRAP_TOKEN}"
# The control plane this host registers with and polls. Required: a default
# would silently enrol a self-hosted box into someone else's control plane.
: "${PT_API_URL:?set PT_API_URL to your control plane URL (e.g. https://api.example.com)}"
# Split-box deploys (the prod layout, CP on its own box) turn on the :18048
# vsock-rpc proxy. Default OFF so single-box installs are unchanged.
PT_VSOCK_RPC="${PT_VSOCK_RPC:-0}"
PROVIDER="${PROVIDER:-manual}"
PROVIDER_INSTANCE_ID="${PROVIDER_INSTANCE_ID:-}"
PROVIDER_REGION="${PROVIDER_REGION:-}"
PROVIDER_ID="${PROVIDER_ID:-}"
# A host MUST declare where it physically is. This used to default to `fr-par`,
# which is how prod ended up with node-1/node-2 reporting fr-par while sitting in
# nl-ams: the region feeds hosts.region AND the host-agent's snapshot-compat
# `family` (vendor-microarch-region), so a wrong value silently split three
# identical machines in one rack into two incompatible families — node-4 could
# take fresh creates but was excluded from every resume, and migrations between
# them were refused. In a multi-region fleet the same default would register a US
# box as EU and hand it EU workloads.
#
# Failing the install is recoverable in seconds (pass the var). A silently
# mis-regioned host is not: it looks healthy and misbehaves weeks later.
: "${PROVIDER_REGION:?host must declare its region — set PROVIDER_REGION (e.g. PROVIDER_REGION=nl-ams). It sets hosts.region and the snapshot-compat family; a wrong value silently mis-places workloads.}"
REGION="$PROVIDER_REGION"
ZONE="${PT_ZONE:-${REGION}-1}"

log() { printf '\033[36m▶\033[0m %s\n' "$*"; }
need_root() { [ "$(id -u)" -eq 0 ] || { echo "run as root (sudo)"; exit 1; }; }
need_root

REPO_DIR="${PT_REPO:-/opt/platinum}"
[ -d "$REPO_DIR/hosts/host-agent" ] || { echo "repo not at $REPO_DIR — rsync it first"; exit 1; }

log "1/7 apt deps (go, nft, qemu, podman, zstd, build deps)"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
KREL="$(uname -r)"
# podman + zstd are LOAD-BEARING for the self-test, not optional: template builds
# shell out to podman (pull/extract OCI images) and zstd decompresses the guest
# kernel's .ko.zst modules before mkfs — without zstd the rootfs ships compressed
# .ko's, pt-init's insmod of vsock silently fails, and every first spawn dies
# "in-VM agent didn't respond". A host missing either stays in 'verifying'.
# netavark + aardvark-dns: podman's network stack. They're only RECOMMENDS of
# podman, so --no-install-recommends skips them — then `podman run` (used to build
# the CH fork) fails "could not find netavark" and the build can't fetch crates.
# List them explicitly so the CH build works on a truly fresh host.
apt-get install -y -q --no-install-recommends \
  golang-1.22 nftables qemu-utils podman netavark aardvark-dns uidmap zstd squashfs-tools \
  "linux-modules-$KREL" "linux-modules-extra-$KREL" \
  e2fsprogs xfsprogs xfsdump bridge-utils iproute2 jq \
  build-essential libext2fs-dev ca-certificates curl unzip 2>&1 | tail -3
[ -x /usr/lib/go-1.22/bin/go ] && ln -sf /usr/lib/go-1.22/bin/go /usr/local/bin/go
go version

# The data dir on XFS reflink=1, BEFORE anything below writes under it (podman
# storage, the CH fork marker, the agents). Forks and backups refuse without
# reflink, and the stock Scaleway root is ext4. A data dir that is already
# reflink-capable is left alone. One that is not but already holds files (a
# reinstall of a host set up before this step) is left alone too, with a
# warning: mounting over it would hide everything in it.
log "1b/7 data dir /var/platinum/data (XFS reflink=1)"
# PT_DATA_CRYPT=1: the data volume and swap are encrypted at rest, the key
# sealed to this host's TPM2 (infra/scripts/setup-data-crypt.sh,
# docs/internal/host-disk-encryption.md). Off by default. A host installed with
# it keeps it on a re-run (host.env carries it), and setup-data-dir.sh then
# refuses anything but the encrypted volume, so it always runs: the reflink
# probe below would accept a plaintext data dir, and its probe file would land
# on the OS disk under the mount point.
if [ -z "${PT_DATA_CRYPT:-}" ] && [ -r /etc/platinum/host.env ]; then
  PT_DATA_CRYPT=$(sed -n 's/^PT_DATA_CRYPT=//p' /etc/platinum/host.env | tail -1)
fi
export PT_DATA_CRYPT="${PT_DATA_CRYPT:-}"
if [ "$PT_DATA_CRYPT" = 1 ]; then
  bash "$REPO_DIR/infra/scripts/setup-data-dir.sh"
else
  mkdir -p /var/platinum/data
  _rl=/var/platinum/data/.pt-reflink-probe
  if : > "$_rl" && cp --reflink=always "$_rl" "$_rl.2" 2>/dev/null; then
    echo "  data dir already supports reflink"
  elif [ -n "$(ls -A /var/platinum/data 2>/dev/null | grep -v '^\.pt-reflink-probe')" ]; then
    echo "  [!] /var/platinum/data has no reflink and already holds files; forks and backups will refuse on this host (see infra/scripts/setup-data-dir.sh)"
  else
    rm -f "$_rl"
    bash "$REPO_DIR/infra/scripts/setup-data-dir.sh"
  fi
  rm -f "$_rl" "$_rl.2"
fi

# Ubuntu ships /etc/containers/registries.conf with unqualified-search-registries
# COMMENTED OUT, so podman refuses to resolve short image names and a Dockerfile
# beginning `FROM nginx:1.27-alpine` — i.e. most Dockerfiles anyone writes — dies
# at STEP 1 with podman exit 125:
#   short-name "nginx:1.27-alpine" did not resolve to an alias and no
#   unqualified-search registries are defined
# Every prod host was missing this on 2026-08-07, so short-name tenant builds had
# NEVER worked; only fully-qualified Dockerfiles got through. A drop-in is used
# rather than editing registries.conf so a podman package upgrade cannot revert
# it. The host-agent asserts the same file before each build (registries.go).
mkdir -p /etc/containers/registries.conf.d
cat > /etc/containers/registries.conf.d/00-platinum-unqualified.conf <<'REGEOF'
# Managed by platinum host-install/host-agent. Without this, every short-name
# FROM (e.g. "FROM nginx:1.27-alpine") fails with podman exit 125.
unqualified-search-registries = ["docker.io"]
REGEOF
chmod 0644 /etc/containers/registries.conf.d/00-platinum-unqualified.conf
grep -q 'docker.io' <<<"$(podman info --format '{{.Registries}}')" \
  || { echo "FATAL: podman still has no unqualified-search registry — short-name builds would fail" >&2; exit 1; }

# podman's image store (/var/lib/containers/storage) and the dir it stages each
# committed layer through (/var/tmp) both default to the ~98G OS root. One large
# template build fills it: two Kortix CI builds ENOSPC'd on 2026-09-26 and a host's
# root filled outright. Keep both on the data volume. The host-agent asserts the
# same files at startup (podman_storage.go); an existing storage.conf is kept.
mkdir -p /var/platinum/data/podman-storage /var/platinum/data/podman-tmp /etc/containers/containers.conf.d
chmod 0700 /var/platinum/data/podman-storage /var/platinum/data/podman-tmp
if [ ! -e /etc/containers/storage.conf ]; then
  cat > /etc/containers/storage.conf <<'STOREOF'
# Managed by platinum host-agent. podman's default graphroot is on the OS root
# disk, which a large template build fills. Keep the image store on the data volume.
[storage]
driver = "overlay"
graphroot = "/var/platinum/data/podman-storage"
runroot = "/run/containers/storage"
STOREOF
fi
cat > /etc/containers/containers.conf.d/00-platinum-tmpdir.conf <<'TMPEOF'
# Managed by platinum host-agent. podman stages every committed layer through
# image_copy_tmp_dir (default /var/tmp, on the OS root disk); stage it on the data volume.
[engine]
image_copy_tmp_dir = "/var/platinum/data/podman-tmp"
TMPEOF
chmod 0644 /etc/containers/storage.conf /etc/containers/containers.conf.d/00-platinum-tmpdir.conf

# root's subordinate ids for template builds whose package-install chroot runs
# in a user namespace (PT_BUILD_USERNS=1). Inert until that flag is set.
bash "$REPO_DIR/infra/scripts/ensure-build-userns.sh"

# ── BEGIN build-rootless (PT_BUILD_ROOTLESS pt-builder user + store) ─────────
# The unprivileged user, subordinate range and data-volume image store that a
# PT_BUILD_ROOTLESS=1 template build runs `podman build` as. Inert until the
# flag is set; a flag-on build refuses a host where this did not finish.
if ! bash "$REPO_DIR/infra/scripts/ensure-build-rootless.sh"; then
  if [ "${PT_BUILD_ROOTLESS:-}" != 0 ] && { [ "${PT_FLEET_PROFILE:-1}" != 0 ] || [ "${PT_BUILD_ROOTLESS:-}" = 1 ]; }; then
    echo "FATAL: could not provision the rootless build user, so every template build on this host would be refused. Fix the error above and re-run." >&2
    exit 1
  fi
  echo "WARN: rootless build provisioning failed; PT_BUILD_ROOTLESS=1 builds will refuse on this host" >&2
fi
# ── END build-rootless ───────────────────────────────────────────────────────

log "2/7 Cloud Hypervisor — Platinum FORK (kortix-ai/cloud-hypervisor @ v52.0-uffd-resnap-fix)"
# We run OUR fork, NOT upstream: it carries the net.rs RX-stall fix (load-bearing
# for snapshot-restore — without it ~35% of restored-VM connections hang) plus the
# tsc/prefault migration fixes, on top of v52.0 (v52 fixes the v51.1 vsock-boot
# regression). infra/ch/install.sh builds it reproducibly via build-patched-ch.sh
# (podman → cargo; clones the fork branch; ~5-10 min) and falls back to an upstream
# v52.0 DOWNLOAD (boots vsock, lacks the RX patch) only if the build can't run.
# Idempotent via a provenance marker: install.sh stamps /var/platinum/data/builds/.ch-fork
# after installing OUR fork. We rebuild only if that marker is missing or CH isn't v52
# — so a host can never silently keep an un-forked CH (the fork reports plain v52.0.0,
# indistinguishable from upstream by --version, which is exactly why we use a marker).
if [ ! -f /var/platinum/data/builds/.ch-fork ] || ! grep -q v52 <<<"$(/usr/local/bin/cloud-hypervisor --version 2>&1)"; then
  bash "$REPO_DIR/infra/ch/install.sh"
fi
cloud-hypervisor --version

log "3/7 IP forward + bridge/NAT + the boot unit that restores them (infra/03-network.sh)"
sysctl -wq net.ipv4.ip_forward=1
echo 'net.ipv4.ip_forward=1' > /etc/sysctl.d/99-aec-forward.conf
# 03-network.sh adds its forward rules to this table and chain.
nft list table inet platinum_filter >/dev/null 2>&1 || nft add table inet platinum_filter
nft list chain inet platinum_filter forward >/dev/null 2>&1 || nft add chain inet platinum_filter forward '{ type filter hook forward priority 0; policy accept; }'
# The bridge, NAT, metadata guard and forward rules, plus platinum-network.service,
# which rebuilds them on boot. This step used to build them by hand with no unit,
# so after a reboot pt-br0 was gone and no sandbox could get a TAP.
PT_EGRESS_GUARD_MODE="${PT_EGRESS_GUARD_MODE:-reject}" bash "$REPO_DIR/infra/03-network.sh"
systemctl enable platinum-network.service >/dev/null 2>&1 || true

log "3b/7 I/O scheduler = mq-deadline on NVMe (makes build ionice load-bearing)"
# STRUCTURAL half of the "heavy build I/O starves a guest boot past the 30s
# waitGuestReady deadline" guarantee. The host-agent ionices every template build
# subprocess (podman/tar/mkfs.ext4) + CAS chunk I/O to the IDLE I/O class so a
# booting guest's disk reads always preempt build I/O — BUT the kernel's default
# `none` scheduler for fast multiqueue NVMe IGNORES I/O priority entirely, making
# ionice a no-op. Measured on prod NVMe RAID0 under a saturating write storm: a
# cache-cold 2 GB read stayed ~2.0 s whether the storm was ioniced or not on
# `none`; switching to mq-deadline dropped the IONICED case to ~0.9 s (~2.2×) while
# leaving NORMAL-prio at ~2.0 s. mq-deadline honors io.prio at negligible
# throughput cost (unlike bfq, which isolates best but adds per-I/O CPU overhead
# that would tax 20 GB builds + snapshot restores on a busy host). So: pin
# mq-deadline via udev (boot-persistent + applies on any hotplug/rebuild of md
# members) and apply it now to devices already present.
cat > /etc/udev/rules.d/60-platinum-ioscheduler.rules <<'UDEV'
# Platinum: guest-boot I/O must be able to preempt build I/O. mq-deadline honors
# ionice/io.prio.class; the NVMe default `none` does not. See host-install.sh.
ACTION=="add|change", KERNEL=="nvme[0-9]*n[0-9]*", ATTR{queue/scheduler}=="*mq-deadline*", ATTR{queue/scheduler}="mq-deadline"
UDEV
udevadm control --reload-rules 2>/dev/null || true
# Apply immediately to present NVMe (udev only re-triggers on hotplug otherwise).
for _q in /sys/block/nvme*/queue/scheduler; do
  [ -e "$_q" ] || continue
  if grep -q 'mq-deadline' "$_q"; then echo mq-deadline > "$_q" 2>/dev/null || true; fi
done
log "   scheduler now: $(cat /sys/block/nvme0n1/queue/scheduler 2>/dev/null || echo 'no nvme0n1')"

log "3c/7 CPU frequency governor boot unit (pin-cpu-performance.sh: PT_CPU_GOVERNOR in host.env, unset = kernel default)"
sh "$REPO_DIR/infra/scripts/pin-cpu-performance.sh" || echo "  [!] could not pin the CPU frequency governor"

log "4/7 build invm-agent + host-agent"
mkdir -p /var/platinum/data/builds /etc/platinum /var/lib/platinum
export HOME=/root GOPATH=/root/go GOMODCACHE=/root/go/pkg/mod GOCACHE=/root/.cache/go-build
mkdir -p "$GOPATH" "$GOMODCACHE" "$GOCACHE"
cd "$REPO_DIR"
(cd hosts/invm-agent && CGO_ENABLED=0 go build -o /var/platinum/data/builds/invm-agent ./cmd/invm-agent)
(cd hosts/host-agent && CGO_ENABLED=0 go build -o /usr/local/bin/host-agent ./cmd/host-agent)
(cd hosts/pt-ka && CGO_ENABLED=0 go build -o /var/platinum/data/builds/pt-ka .)
# pt-volfs: the volume helper (C, libext2fs linked statically). The agent probes
# it at startup, and a host without it reports no volume support, so the CP
# never places a sandbox with a volume on it. A failed build costs this host
# volumes only, so it warns rather than abort the install.
# Ubuntu 24.04's libext2fs (1.47.0) lacks ext2fs_set_dtime, so the host's own
# toolchain cannot build it; fall back to the Debian trixie container CI and
# build-host-binaries.sh use (libext2fs 1.47.2), on the podman installed above.
pt_volfs_build() {
  make -s -C hosts/host-agent/cmd/pt-volfs OUT=/tmp/pt-volfs 2>/dev/null && return 0
  _img=mirror.gcr.io/library/debian:trixie-slim
  PULL_WITH=podman bash infra/scripts/pull-public-image.sh "$_img" || return 1
  podman run --rm -v "$REPO_DIR/hosts/host-agent/cmd/pt-volfs":/src:ro -v /tmp:/out "$_img" sh -ec '
    apt-get update -qq >/dev/null
    apt-get install -y -qq --no-install-recommends gcc make libc6-dev libext2fs-dev >/dev/null
    cp /src/main.c /src/Makefile /tmp/ && make -s -C /tmp OUT=/out/pt-volfs' >/dev/null 2>&1
  _rc=$?
  podman rmi -f "$_img" "docker.io/${_img#mirror.gcr.io/}" >/dev/null 2>&1 || true
  return $_rc
}
if pt_volfs_build \
    && install -m 0755 /tmp/pt-volfs /usr/local/bin/pt-volfs \
    && /usr/local/bin/pt-volfs --version >/dev/null 2>&1; then
  log "   pt-volfs: installed (volumes enabled)"
else
  log "   WARNING: pt-volfs did not build; this host will not take sandboxes with volumes"
fi
rm -f /tmp/pt-volfs

# Guest kernel. The host-agent self-test refuses to go 'ready' without it, so
# fetch it HERE (was missing → every fresh host stuck in 'verifying'). Default =
# the host's own /boot/vmlinuz bzImage (deterministic, CH-bootable, modules match
# — see get-vmlinux.sh). A multi-host fleet should instead pin ONE kver via
# PT_GUEST_KVER (or KERNEL_URL): templates bake the guest kernel's modules and
# only boot on hosts that run the same guest kernel.
bash "$REPO_DIR/infra/scripts/get-vmlinux.sh" /var/platinum/data/templates/_kernel/vmlinux

# Pin api.platinum.dev to the control plane's direct IP. The public DNS goes
# through Cloudflare; routing the host-agent's command-poll / heartbeat /
# complete traffic (40 req/s sustained) through a CDN POP caused constant
# "awaiting headers" timeouts AND lost poll responses — the CP marked
# commands picked while the host never received them, so spawns hung until
# the 3-min visibility timeout (hit live 2026-06-09). Direct connection
# terminates TLS at the CP's caddy with the same LE cert; CF stays in front
# for the public internet only.
if [ -n "${PT_CP_DIRECT_IP:-}" ]; then
  CP_HOST=$(echo "$PT_API_URL" | sed -E 's|https?://([^/:]+).*|\1|')
  sed -i "/ $CP_HOST\$/d" /etc/hosts
  echo "$PT_CP_DIRECT_IP $CP_HOST" >> /etc/hosts
  log "pinned $CP_HOST -> $PT_CP_DIRECT_IP (bypassing CDN for host<->CP traffic)"
fi

# ── Split-box only: vsock-rpc TLS cert (CA:TRUE) + :18048 proxy ───────────────
# Delegated to the SHARED infra/scripts/setup-vsock-rpc.sh so this installer and
# the CP-served one-command /install.sh can NEVER drift on the :18048 wiring — a
# drift there is exactly what once shipped one-command hosts with no vsock setup
# (registered-but-unschedulable). The shared script gens the CA:TRUE ECDSA-P256
# cert (SAN = this host's IPs) + firewalls :18048 to PT_CP_IP. It also auto-POSTs
# the cert to the CP when HOST_ID + PT_BOOTSTRAP_TOKEN are set; HOST_ID is unset
# here (the host-agent assigns it on register), so CP trust is instead established
# by the host-agent's self-heal republish on first register — no manual hand-off.
VSOCK_CERT=/etc/platinum/tls/host-vsock.crt
VSOCK_KEY=/etc/platinum/tls/host-vsock.key
# PT_CP_EXTRA_IPS: the region's other control-plane nodes, admitted on :18048 too (setup-vsock-rpc.sh).
# ONE value, the environment's when set (even empty, to clear it), else host.env's: the firewall and
# host.env (CP_EXTRA_CARRY below) are written from it alike.
if [ "${PT_CP_EXTRA_IPS+set}" != set ] && [ -r /etc/platinum/host.env ]; then
  PT_CP_EXTRA_IPS=$(sed -n 's/^PT_CP_EXTRA_IPS=//p' /etc/platinum/host.env | tail -1 | tr -d '"\r')
fi
PT_CP_EXTRA_IPS=$(printf %s "${PT_CP_EXTRA_IPS:-}" | tr ',\n' '  ' | xargs echo -n 2>/dev/null || true)
if [ "$PT_VSOCK_RPC" = "1" ]; then
  log "4.5/7 vsock-rpc :18048 (cert + firewall) via shared setup-vsock-rpc.sh"
  PT_VSOCK_RPC_TOKEN="$PT_VSOCK_RPC_TOKEN" PT_CP_IP="$PT_CP_IP" PT_CP_EXTRA_IPS="${PT_CP_EXTRA_IPS:-}" PT_API_URL="$PT_API_URL" \
    PUBLIC_IP="${PUBLIC_IP:-}" PT_INTERNAL_IP="${PT_INTERNAL_IP:-}" \
    bash "$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)/setup-vsock-rpc.sh"
fi

log "5/7 /etc/platinum/host.env (provider tags survive reboots → host-agent re-registers w/ same provenance)"
# The host→CP bearer. The bootstrap token (PT_BOOTSTRAP_TOKEN) is SINGLE-USE: it
# is consumed by /register, so it must not become the permanent ADMIN_TOKEN — a
# host left on a consumed bootstrap token 401s on the next /commands/poll. For
# prod always pass PT_ADMIN_TOKEN explicitly (the long-lived shared admin token);
# the bootstrap-only fallback below exists only for the self-register flow, which
# requires the sed-swap further down to replace it post-register.
ADMIN_TOKEN="${PT_ADMIN_TOKEN:-$PT_BOOTSTRAP_TOKEN}"
if [ -z "${PT_ADMIN_TOKEN:-}" ]; then
  echo "  ✓ SECURE mode: registering with the single-use bootstrap token → the CP mints a"
  echo "    per-host pt_live_ key (scope host:*, bound to this host id), the agent adopts it,"
  echo "    and this host holds NO shared cluster admin token. The :18048 surface uses the"
  echo "    dedicated PT_VSOCK_RPC_TOKEN, also not the admin token."
else
  echo "  ! PT_ADMIN_TOKEN passed — this host will hold the SHARED cluster admin token (legacy"
  echo "    fleets). Per-host keys (omit PT_ADMIN_TOKEN) are preferred: one leaked shared token"
  echo "    = whole-fleet takeover."
fi
# PT_L2_ISOLATION pins the anti-spoof verdict. secretsCapability() advertises the
# org-secret datapath only while it reads 'enforce', because the egress proxy
# identifies a tenant by source IP and audit mode COUNTS a spoofed packet instead
# of dropping it. It is written here rather than left to the l2Mode() default,
# which is 'audit': that default is the right landing place for a host that
# predates the anti-spoof rules and whose live guests have never been checked
# against them, but a host being installed has no guests to grandfather. Starting
# one in audit only means secrets silently do not work on it, behind a lease error
# that blames the agent version. Existing hosts are migrated by hand, after
# reading their audit counters — see OPS.md 6b.
#
# OPERATOR HARDENING SURVIVES A REINSTALL. host.env and edge-proxy.env are
# rewritten from scratch below, so a reinstalled prod host came back with
# Cloud Hypervisor unconfined, no per-sandbox limits and its edge open to every
# peer, without a word. Each key keeps the host's current value, else takes this
# installer's environment, else the fleet profile below; unset in all three = off.
carry_keys() {  # $1=file $2..=keys → KEY=value lines, one line per value
  _f=$1; shift
  for _k in "$@"; do
    _v=""
    if [ -r "$_f" ]; then _v=$(sed -n "s/^$_k=//p" "$_f" | tail -1); fi
    if [ -z "$_v" ]; then _v=$(printenv "$_k" || true); fi
    if [ -z "$_v" ]; then _v=$(fleet_default "$_k"); fi
    _v=$(printf %s "$_v" | tr -d '\r\n')
    if [ -n "$_v" ]; then printf '%s=%s\n' "$_k" "$_v"; fi
  done
}
# THE FLEET PROFILE. A key that neither the host nor the installer sets takes
# the value every prod host runs with. Without it a new host started as a
# stranger: node-7 (51.158.248.138, 2026-11-04) came up with none of these, so
# its guests booted with 4 KiB pages, no cmdline trims and Cloud Hypervisor as
# root with every capability. As the emptiest host it took 35% of general
# creates, and waitGuestReady was 617 ms against 393-413 on the rest (0.73 s
# create run vs 0.47). An explicit value, 0 included, always wins.
# PT_FLEET_PROFILE=0 installs without it (a host that must differ on purpose).
fleet_default() {  # $1=key → the fleet's value, or nothing
  [ "${PT_FLEET_PROFILE:-1}" = 0 ] && return 0
  case "$1" in
    PT_CH_PRIVDROP) echo 1 ;;
    PT_CH_UID) echo platinum-vmm ;;
    PT_VM_NET_MBPS) echo 500 ;;
    PT_VM_DISK_MBPS) echo 200 ;;
    PT_VM_DISK_IOPS) echo 10000 ;;
    PT_BUILD_USERNS) echo 1 ;;
    PT_BUILD_ROOTLESS) echo 1 ;;
    PT_GUEST_RAM_THP) echo 1 ;;
    PT_GUEST_CMDLINE_EXTRA) echo '"8250.nr_uarts=1 initcall_blacklist=jent_mod_init"' ;;
    PT_TEMPLATE_COMPACTION) echo 1 ;;
    PT_RESUME_SYNC_WARM_HOT) echo 1 ;;
    PT_RESUME_READAHEAD_AFTER_READY) echo 1 ;;
  esac
}
HOST_CARRY=$(carry_keys /etc/platinum/host.env PT_CH_PRIVDROP PT_CH_UID PT_CH_UID_PER_VM PT_VM_NET_MBPS PT_VM_DISK_MBPS PT_VM_DISK_IOPS PT_BUILD_USERNS PT_BUILD_ROOTLESS PT_CH_PREFAULT_THREADS PT_SNAPSHOT_WARM_MAX_RAM_MB PT_CH_ZERO_PUNCH PT_CH_FLUSH_DATASYNC PT_CH_RESTORE_MMAP \
  PT_TEARDOWN_YIELD PT_TEARDOWN_YIELD_MAX_MS PT_TEARDOWN_IDLE_WEIGHT PT_PREFAULT_SCHED_IDLE \
  PT_GUEST_RAM_THP PT_GUEST_CMDLINE_EXTRA PT_TEMPLATE_COMPACTION PT_RESTORE_PRELAUNCH PT_SCOPE_BUS_PREWARM PT_RESUME_SYNC_WARM_HOT PT_RESUME_READAHEAD_AFTER_READY PT_DATA_CRYPT PT_CPU_GOVERNOR)
# Every other PT_VM_* and PT_NET_* key the host or this installer's environment
# has is carried too, by pattern: a per-sandbox limit added later must not need
# a line here to survive a reinstall (test/host-install-vm-net-carry.test.sh).
for _k in $({ [ -r /etc/platinum/host.env ] && sed -n 's/^\(PT_\(VM\|NET\)_[A-Za-z0-9_]*\)=.*/\1/p' /etc/platinum/host.env; \
             compgen -e | grep -E '^PT_(VM|NET)_[A-Za-z0-9_]*$'; } | sort -u); do
  grep -q "^$_k=" <<<"$HOST_CARRY" || HOST_CARRY=$(printf '%s\n%s' "$HOST_CARRY" "$(carry_keys /etc/platinum/host.env "$_k")" | sed '/^$/d')
done
EDGE_CARRY=$(carry_keys /etc/platinum/edge-proxy.env EDGE_PEER_GATE EDGE_TRUSTED_PEERS)
# Object storage. host.env is rewritten below and this installer never wrote
# these, so a host installed with it ran with S3 off (no volumes, no CAS
# templates, no backups) although the runbook passes them. The installer env
# wins (a rotated key), else the host keeps its current value on a reinstall.
# The endpoint keeps its scheme: the host-agent accepts host[:port] or
# http(s)://host[:port] and an explicit scheme decides TLS, so stripping it
# would turn a plain-HTTP store into an HTTPS dial. A bare host is unchanged.
S3_CARRY=$(for _k in PT_S3_ENDPOINT PT_S3_REGION PT_S3_BUCKET PT_S3_ACCESS_KEY PT_S3_SECRET_KEY PT_S3_PREFIX PT_S3_USE_SSL PT_S3_FALLBACK_ENDPOINT PT_S3_FALLBACK_REGION PT_S3_FALLBACK_ACCESS_KEY PT_S3_FALLBACK_SECRET_KEY; do
  _v=$(printenv "$_k" || true)
  if [ -z "$_v" ] && [ -r /etc/platinum/host.env ]; then _v=$(sed -n "s/^$_k=//p" /etc/platinum/host.env | tail -1); fi
  [ "$_k" = PT_S3_ENDPOINT ] && _v=$(printf %s "$_v" | sed -e 's#/*$##')
  _v=$(printf %s "$_v" | tr -d '\r\n')
  if [ -n "$_v" ]; then printf '%s=%s\n' "$_k" "$_v"; fi
done)

# Kept OUT of the heredoc body: every host.env in the fleet is comment-free, and
# this file is a systemd EnvironmentFile that gates host boot.
cat > /etc/platinum/host.env <<HOSTENV
CONTROL_PLANE_URL=$PT_API_URL
ADMIN_TOKEN=$ADMIN_TOKEN
REGION=$REGION
ZONE=$ZONE
PROVIDER=$PROVIDER
PROVIDER_INSTANCE_ID=$PROVIDER_INSTANCE_ID
PROVIDER_REGION=$PROVIDER_REGION
PROVIDER_ID=$PROVIDER_ID
PT_L2_ISOLATION=enforce
HOSTENV
[ -z "$HOST_CARRY" ] || printf '%s\n' "$HOST_CARRY" >> /etc/platinum/host.env
[ -z "$S3_CARRY" ] || printf '%s\n' "$S3_CARRY" >> /etc/platinum/host.env
[ -z "${PT_CP_EXTRA_IPS:-}" ] || printf 'PT_CP_EXTRA_IPS=%s\n' "$PT_CP_EXTRA_IPS" >> /etc/platinum/host.env
grep -q '^PT_S3_BUCKET=' <<<"$S3_CARRY" || echo "  [!] no PT_S3_* given: this host runs with object storage off (no volumes, no CAS templates, no backups)"

# Private-network IP (optional). Reported on register; the CP prefers it for the
# :18048 control-plane RPC (lower latency, no public egress, isolated). Empty = the
# CP uses the public IP. For a private-net host, also point CONTROL_PLANE_URL at the
# CP's private IP so the poll/heartbeat rides the PN too.
if [ -n "${PT_INTERNAL_IP:-}" ]; then
  echo "PT_INTERNAL_IP=$PT_INTERNAL_IP" >> /etc/platinum/host.env
fi
# Observability (all optional, all no-ops in the host-agent until set). Forwarded
# from the CP env at provision time (base64-encoded so arbitrary characters can't
# inject) so a whole fleet inherits one config — set PT_SENTRY_DSN once on the
# control plane and every host provisioned after it reports errors, tagged by
# host id + region. A plain PT_* value is still honored for manual runs.
obs_emit() {  # $1=KEY  $2=plain value  $3=base64 value
  _v=""
  [ -n "$3" ] && _v=$(printf %s "$3" | base64 -d 2>/dev/null)
  [ -z "$_v" ] && _v=$2
  _v=$(printf %s "$_v" | tr -d '\r\n')   # single line only — never inject env lines
  [ -n "$_v" ] && printf '%s=%s\n' "$1" "$_v" >> /etc/platinum/host.env
}
obs_emit PT_SENTRY_DSN           "${PT_SENTRY_DSN:-}"           "${PT_SENTRY_DSN_B64:-}"
obs_emit PT_SENTRY_ENV           "${PT_SENTRY_ENV:-}"           "${PT_SENTRY_ENV_B64:-}"
obs_emit PT_HEARTBEAT_URL        "${PT_HEARTBEAT_URL:-}"        "${PT_HEARTBEAT_URL_B64:-}"
obs_emit PT_HEARTBEAT_INTERVAL_S "${PT_HEARTBEAT_INTERVAL_S:-}" "${PT_HEARTBEAT_INTERVAL_S_B64:-}"
obs_emit PT_ONFAILURE_URL        "${PT_ONFAILURE_URL:-}"        "${PT_ONFAILURE_URL_B64:-}"
# Split-box: wire the proxy on. PT_VSOCK_RPC_TOKEN is a DEDICATED secret (matches
# the CP's PT_VSOCK_PROXY_TOKEN) so the :18048 exec surface doesn't ride on the
# shared ADMIN_TOKEN — the host-agent prefers it over ADMIN_TOKEN for the proxy.
if [ "$PT_VSOCK_RPC" = "1" ]; then
  cat >> /etc/platinum/host.env <<HOSTENV
PT_VSOCK_RPC_LISTEN=:18048
PT_VSOCK_RPC_TLS_CERT=$VSOCK_CERT
PT_VSOCK_RPC_TLS_KEY=$VSOCK_KEY
PT_VSOCK_RPC_TOKEN=$PT_VSOCK_RPC_TOKEN
HOSTENV
fi
chmod 0600 /etc/platinum/host.env

# ── Host↔host migration SSH key (cold-migration / drain over rsync) ───────────
# The host-agent runs as root and, when the CP drains a host, rsync-over-ssh's a
# stopped sandbox's rootfs to the peer as `root@<peer>`. That needs (1) a private
# identity for root to present outbound, and (2) the matching public key in EVERY
# peer's root authorized_keys. Historically NOTHING provisioned this: root had no
# id key and root authorized_keys held only the cloud image's "login as ubuntu"
# stub, so every cold-migration died `Permission denied (publickey)` and a drained
# host wedged in 'draining' forever (2026-07-22 — .119 drained, migration to .121
# 255'd on publickey, fleet dropped to one host). ONE shared cluster keypair (the
# private key passed as PT_MIGRATE_SSH_KEY, base64 to survive newlines) is the
# whole-fleet migration identity; its public half goes in authorized_keys behind a
# forced command (apply-migrate-rsync-guard.sh) that permits ONLY the `rsync
# --version` probe and a receiver-side `rsync --server … . <dir under the sandbox
# data root>` — restrict blocks pty/forwarding, and the guard confines the command
# so a leaked key can move sandbox bytes but can neither get a shell NOR read/write
# arbitrary root files on a peer. No-op if unset (single-box installs never
# migrate) — but a multi-host fleet MUST pass it or cold-migration/drain silently
# can't work.
if [ -n "${PT_MIGRATE_SSH_KEY_B64:-}${PT_MIGRATE_SSH_KEY:-}" ]; then
  log "5b/7 host↔host migration SSH key (root rsync identity + rsync-only authorized_keys)"
  install -d -m 0700 -o root -g root /root/.ssh
  # Private identity for OUTBOUND rsync (root@peer). Prefer the base64 form.
  MIG_KEY=""
  [ -n "${PT_MIGRATE_SSH_KEY_B64:-}" ] && MIG_KEY=$(printf %s "$PT_MIGRATE_SSH_KEY_B64" | base64 -d 2>/dev/null)
  [ -z "$MIG_KEY" ] && MIG_KEY="${PT_MIGRATE_SSH_KEY:-}"
  if [ -n "$MIG_KEY" ]; then
    umask 077
    printf '%s\n' "$MIG_KEY" > /root/.ssh/id_ed25519
    chmod 0600 /root/.ssh/id_ed25519; chown root:root /root/.ssh/id_ed25519
    # Public half in authorized_keys. Derive it from the private key so the
    # caller only has to pass ONE secret.
    MIG_PUB=$(ssh-keygen -y -f /root/.ssh/id_ed25519 2>/dev/null | awk '{print $1" "$2}')
    if [ -n "$MIG_PUB" ]; then
      # Install the CONFINED forced command (apply-migrate-rsync-guard.sh ships
      # the one source of truth for it). The old inline forced command only
      # checked that the first whitespace token was `rsync` and then
      # `exec $SSH_ORIGINAL_COMMAND` verbatim — which accepts `rsync --server
      # --sender … . /etc/shadow` and `rsync --server … . /etc/`, i.e. arbitrary
      # root file read/write on every peer over the shared key. The guard permits
      # only the probe and a receiver-side `rsync --server … . <dir under the
      # data root>`. restrict stays; the guard confines the command itself.
      bash "$REPO_DIR/infra/scripts/apply-migrate-rsync-guard.sh" "$MIG_PUB" \
        && echo "  ✓ migration key installed (id_ed25519 + confined rsync-only authorized_keys entry)" \
        || echo "  [!] migration key written but the rsync guard failed to install — inbound migration rsync may be refused"
    else
      echo "  [!] could not derive public key from PT_MIGRATE_SSH_KEY — inbound migration rsync will fail"
    fi
  fi
fi

# ORDER IS LOAD-BEARING: the edge-proxy comes up BEFORE the host-agent.
#
# Starting the agent is what registers this host with the control plane and
# makes it SCHEDULABLE. The edge-proxy step below used to run after that, and it
# aborts hard when PT_EDGE_HMAC_SECRET / PT_DATABASE_URL are missing — so a
# failure there left a registered, schedulable host with no edge on :80, and
# every sandbox placed on it 502s ("Starting the agent" hangs forever).
#
# That is exactly how prod node-4 came up on 2026-08-03: no /etc/platinum/
# edge-proxy.env, the unit not even enabled, the proxy defaulting to :8080, and
# the host happily accepting placements. Making the edge step fail LOUD (the
# 2026-06-28 fix for the node-2 outage) was not enough while it ran second — a
# loud failure still shipped a broken schedulable host.
#
# Nothing in the edge step needs the agent, so it simply goes first. Now an
# install that cannot bring up the edge dies BEFORE the host is ever advertised.

log "6/7 edge-proxy (Bun) on :80 — REQUIRED for sandbox preview/agent traffic"
: "${PT_EDGE_HMAC_SECRET:?edge-proxy needs PT_EDGE_HMAC_SECRET (MUST equal the CP's EDGE_HMAC_SECRET, else every signed CP hint is rejected -> 502)}"
: "${PT_DATABASE_URL:?edge-proxy needs PT_DATABASE_URL (Platinum DB — the edge's sandbox->internal_ip resolve)}"
id platinum >/dev/null 2>&1 || useradd --system --shell /bin/bash --home /var/platinum --create-home platinum
# ── BEGIN ch-uid (PT_CH_UID dedicated Cloud Hypervisor user) ──────────────────
# Self-contained block (another change edits nearby). The 'platinum' user/group
# exists by now; create the unprivileged VMM user so a host whose host.env carries
# PT_CH_UID has the account it names. Harmless (unused) when PT_CH_UID is unset.
bash "$REPO_DIR/infra/scripts/ensure-ch-vmm-user.sh" || echo "[!] ch-vmm user setup failed (PT_CH_UID launches would refuse readiness)"
# ── END ch-uid ───────────────────────────────────────────────────────────────
# Host CPUs are not uniformly AVX2-capable. Install Bun's x64 baseline build so
# the edge proxy cannot crash with SIGILL after an otherwise healthy host roll.
"$REPO_DIR/infra/scripts/install-host-bun.sh" \
  || { echo "[!] Bun baseline install failed — edge-proxy cannot run"; exit 5; }
( cd "$REPO_DIR/apps/edge" && /usr/local/bin/bun install --production >/dev/null 2>&1 ) \
  || { echo "[!] edge-proxy: bun install failed in $REPO_DIR/apps/edge"; exit 5; }
chown -R platinum:platinum "$REPO_DIR/apps/edge/node_modules"
install -d -m 0755 /etc/platinum
cat > /etc/platinum/edge-proxy.env <<EDGEENV
DATABASE_URL=$PT_DATABASE_URL
EDGE_HMAC_SECRET=$PT_EDGE_HMAC_SECRET
EDGE_PORT=80
EDGEENV
[ -z "$EDGE_CARRY" ] || printf '%s\n' "$EDGE_CARRY" >> /etc/platinum/edge-proxy.env
chmod 0600 /etc/platinum/edge-proxy.env
# CONTROL_PLANE_URL + ADMIN_TOKEN, from host.env — without them the edge cannot auto-resume a stopped sandbox.
"$REPO_DIR/infra/scripts/render-edge-env.sh" /etc/platinum/host.env /etc/platinum/edge-proxy.env
install -m 0644 infra/systemd/platinum-edge-proxy.service /etc/systemd/system/
# The direct listener's own unit (apps/edge/src/directListener.ts), its OnFailure alert and its
# watchdog: installed; the listener is enabled only by an operator turning direct routing on for
# this host, and its watchdog idles until then.
install -m 0644 infra/systemd/platinum-edge-direct.service infra/systemd/platinum-edge-direct-alert.service \
  infra/systemd/platinum-edge-direct-watchdog.service infra/systemd/platinum-edge-direct-watchdog.timer \
  infra/systemd/platinum-direct-fleet.service infra/systemd/platinum-direct-fleet.timer /etc/systemd/system/
# OnFailure alert unit for the edge-proxy (oneshot). Referenced by
# platinum-edge-proxy.service's OnFailure=; must be present or the crash-loop
# alert silently does nothing. No-op unless PT_ONFAILURE_URL is in host.env.
install -m 0644 infra/systemd/platinum-edge-proxy-alert.service /etc/systemd/system/
# Edge watchdog (infra/scripts/edge-watchdog.sh, #3249): restarts an edge that
# stops answering routed requests. Armed below, once the edge is on :80.
install -m 0644 infra/systemd/platinum-edge-watchdog.service infra/systemd/platinum-edge-watchdog.timer /etc/systemd/system/
systemctl daemon-reload
systemctl enable platinum-edge-proxy
systemctl restart platinum-edge-proxy
sleep 2
if grep -qE ':80 ' <<<"$(ss -ltn 2>/dev/null)"; then
  log "edge-proxy active on :80 ✓"
  systemctl enable --now platinum-edge-watchdog.timer \
    || echo "[!] platinum-edge-watchdog.timer not enabled: a hung edge on this host will not be restarted"
  systemctl enable --now platinum-edge-direct-watchdog.timer \
    || echo "[!] platinum-edge-direct-watchdog.timer not enabled: a hung or failed direct listener will not be restarted"
  # Linked under the direct listener (WantedBy=, BindsTo=): runs only where the listener runs.
  systemctl enable platinum-direct-fleet.timer || echo "[!] platinum-direct-fleet.timer not linked under the direct listener"
else
  echo "[!] edge-proxy did NOT bind :80 — this host would 502 every sandbox. Aborting bring-up."
  journalctl -u platinum-edge-proxy --no-pager -n 20 | tail -20
  exit 5
fi

log "6b/7 systemd unit + start (registers this host — LAST, so a broken install is never schedulable)"
# cgroup slices FIRST, before the host-agent unit — the agent's initLaunchMode()
# probes `systemctl show pt-vms.slice/pt-builds.slice LoadState=loaded` at startup
# and falls back to NO CPU protection (build starvation, the #73 bug) if
# they aren't loaded. Historically these were hand-installed on node-1 and NOTHING
# in bring-up shipped them, so a fresh host — or any host after a reboot — silently
# lost the shield. Install both + daemon-reload here so they're loaded before the
# host-agent's first probe. Idempotent (install overwrites; slices are inert until a
# systemd-run --slice references them).
install -m 0644 infra/systemd/pt-vms.slice infra/systemd/pt-builds.slice /etc/systemd/system/
systemctl daemon-reload
install -m 0644 infra/systemd/platinum-host-agent.service /etc/systemd/system/
# OnFailure alert unit (oneshot). Referenced by platinum-host-agent.service's
# OnFailure=; must be present or the failed-state alert silently does nothing.
# No-op unless PT_ONFAILURE_URL is in host.env.
install -m 0644 infra/systemd/platinum-host-agent-alert.service /etc/systemd/system/
mkdir -p /etc/systemd/system/platinum-host-agent.service.d
cat > /etc/systemd/system/platinum-host-agent.service.d/override.conf <<'OVR'
[Service]
Environment=
EnvironmentFile=/etc/platinum/host.env
OVR
systemctl daemon-reload
systemctl enable platinum-host-agent
# restart, NOT `enable --now`: --now only START-if-stopped, so an idempotent re-run
# (new binary built in step 4, rewritten host.env) would leave the OLD agent running
# with stale code/env. restart always applies the fresh build. KillMode=process keeps
# any live VMs alive across it (recoverRunningVMs re-adopts them).
systemctl restart platinum-host-agent

# If the agent started with the bootstrap token but ADMIN_TOKEN was supplied
# separately, swap it after first /register so the agent uses the long-lived
# token from then on. (When the caller passes ADMIN_TOKEN already, this is
# a no-op — the file already had the right value.)
# …and ONLY when the file does not already carry it. Every deploy used to take
# this branch and restart the agent a SECOND time 3 s after the first: two
# S3-gateway blinks per deploy (dev, 2026-09-05: 22 restarts for 11 deploys),
# and each blink can fence every running cell on the host.
if [ -n "${PT_ADMIN_TOKEN:-}" ] && [ "$PT_ADMIN_TOKEN" != "$PT_BOOTSTRAP_TOKEN" ] \
   && ! grep -qxF "ADMIN_TOKEN=$PT_ADMIN_TOKEN" /etc/platinum/host.env; then
  sleep 3
  sed -i "s|^ADMIN_TOKEN=.*|ADMIN_TOKEN=$PT_ADMIN_TOKEN|" /etc/platinum/host.env
  systemctl restart platinum-host-agent
fi

# ── Per-host edge-proxy (REQUIRED on every sandbox host) ──────────────────────
# Sandbox preview/agent HTTP (the *.sbx.<domain> edge) is proxied
# CP -> this host's edge-proxy on :80 -> the VM. A VM's internal_ip is only
# reachable from ITS OWN host, so every sandbox host MUST run its own edge-proxy.
# Without it every sandbox scheduled here is unreachable (CP -> :80 ECONNREFUSED
# -> 502; sessions hang at "Starting the agent"). This was historically only a
# PRINTED bootstrap instruction that no installer executed — which is exactly how
# pt-host-ams-2 came up schedulable with no edge and 502'd every session on it.
# Fail LOUD if we can't set it up rather than silently ship a broken host.
log "7/7 settle + tail agent logs"
# Settle window: step 2 just ran a 96-core cargo build of cloud-hypervisor, so the
# box is still hot (KSM scanning the build's pages, page-cache churn). The FIRST
# cold-boot sandbox can race that and its guest virtio-vsock probe runs slow. Give
# the host ~20 s to calm so the very first spawn isn't the one that eats the load.
# (Belt-and-suspenders with the host-agent's 30 s guest-ready timeout.)
sleep 20
journalctl -u platinum-host-agent --since '40 seconds ago' --no-pager | tail -20

log "done. provider=$PROVIDER instance=$PROVIDER_INSTANCE_ID region=$PROVIDER_REGION"
ls /sys/bus/pci/drivers/vfio-pci/ 2>&1 | grep '^0000:' || echo '(no vfio-pci devices — gpu_total=0)'

# Split-box: the host serves :18048 and the CP trusts its cert AUTOMATICALLY — the
# host-agent self-heal republishes the cert to the CP on first register (POST
# /internal/hosts/:id/vsock-cert with its own host key; the CP appends it to
# PT_VSOCK_PROXY_CA and reloads the trust bundle LIVE, no restart). The old manual
# "append PEM + restart the CP" hand-off — and its silent-exclusion footgun — is
# gone. Within ~30s of the agent starting, the CP's :18048 probe passes and the
# host becomes schedulable.
if [ "$PT_VSOCK_RPC" = "1" ]; then
  log "vsock :18048 ready — host-agent auto-registers its cert with the CP on first register (live auto-trust, no manual step)"
fi
