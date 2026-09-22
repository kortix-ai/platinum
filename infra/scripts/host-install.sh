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
# virtiofsd + cloud-hypervisor + the agent. CP is elsewhere.
#
# GPU bind: if /dev/vfio/* already has numbered group nodes (i.e. operator
# pre-bound GPUs to vfio-pci before running this), host-agent will detect
# gpu_total automatically. We do NOT touch vfio config here — provider scripts
# handle GPU prep before calling us, since the right vfio recipe varies by
# hypervisor exposure (bare-metal vs virtualized noiommu fallback).
set -euo pipefail
: "${PT_BOOTSTRAP_TOKEN:?set PT_BOOTSTRAP_TOKEN}"
: "${PT_API_URL:=https://api.platinum.dev}"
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

# JuiceFS is an additive Development rig only. A normal Staging/Production
# installer must not download a client, install units, or enable a timer merely
# because this repository contains the feature.
JUICEFS_DEVELOPMENT_ENABLED="${PT_JUICEFS_VOLUMES_ENABLED:-0}"
case "$JUICEFS_DEVELOPMENT_ENABLED" in 0|1) ;; *) echo "FATAL: PT_JUICEFS_VOLUMES_ENABLED must be 0 or 1" >&2; exit 1;; esac
if [ "$JUICEFS_DEVELOPMENT_ENABLED" = 1 ] && ! [[ "${PT_JUICEFS_ENVIRONMENT:-}" =~ ^(development|staging|production)$ ]]; then
  echo "FATAL: JuiceFS may be enabled only with an explicit JuiceFS deployment environment" >&2
  exit 1
fi

log "1/7 apt deps (go, virtiofsd, fuse3, nft, qemu, podman, zstd, build deps)"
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
  golang-1.22 virtiofsd fuse3 nftables qemu-utils podman netavark aardvark-dns zstd \
  "linux-modules-$KREL" "linux-modules-extra-$KREL" \
  e2fsprogs xfsprogs xfsdump bridge-utils iproute2 jq \
  build-essential ca-certificates curl unzip 2>&1 | tail -3
[ -x /usr/lib/go-1.22/bin/go ] && ln -sf /usr/lib/go-1.22/bin/go /usr/local/bin/go
go version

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
podman info --format '{{.Registries}}' | grep -q 'docker.io' \
  || { echo "FATAL: podman still has no unqualified-search registry — short-name builds would fail" >&2; exit 1; }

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
if [ ! -f /var/platinum/data/builds/.ch-fork ] || ! /usr/local/bin/cloud-hypervisor --version 2>&1 | grep -q v52; then
  bash "$REPO_DIR/infra/ch/install.sh"
fi
cloud-hypervisor --version

log "3/7 IP forward + bridge/NAT (matches infra/03-network.sh, no .service unit)"
sysctl -wq net.ipv4.ip_forward=1
echo 'net.ipv4.ip_forward=1' > /etc/sysctl.d/99-aec-forward.conf
BRIDGE=pt-br0
SUBNET=10.42.0.0/16
HOST_IP=10.42.0.1
EXT_IF=$(ip -o route get 1.1.1.1 | awk '{for(i=1;i<=NF;i++) if($i=="dev") print $(i+1)}')
if ! ip link show "$BRIDGE" >/dev/null 2>&1; then
  ip link add name "$BRIDGE" type bridge
  ip addr add "$HOST_IP/16" dev "$BRIDGE"
  ip link set "$BRIDGE" up
fi
nft list table inet platinum_filter >/dev/null 2>&1 || nft add table inet platinum_filter
nft list chain inet platinum_filter forward >/dev/null 2>&1 || nft add chain inet platinum_filter forward '{ type filter hook forward priority 0; policy accept; }'

# Always-on metadata/link-local guard chain. The host-agent is AUTHORITATIVE for
# this chain at runtime (it re-applies it every 60s); this only covers the
# window before the agent runs. Own base chain at priority -10 so it is
# evaluated before the priority-0 forward chain, destination-only so a guest
# cannot spoof past it. Counter-only unless PT_EGRESS_GUARD_MODE=drop.
GUARD_MODE="${PT_EGRESS_GUARD_MODE:-counter}"
if [ "$GUARD_MODE" = "drop" ]; then GUARD_VERDICT=drop; else GUARD_VERDICT=; fi
nft list chain inet platinum_filter guard >/dev/null 2>&1 || \
  nft add chain inet platinum_filter guard '{ type filter hook forward priority -10 ; policy accept ; }'
nft flush chain inet platinum_filter guard
printf '%s\n' \
  "ip 169.254.0.0/16" "ip6 fe80::/10" "ip6 64:ff9b::/96" "ip6 2002:a9fe::/32" \
  "ip6 fd00:ec2::/64" "ip 192.0.0.192/32" "ip 127.0.0.0/8" |
while read -r fam cidr; do
  # shellcheck disable=SC2086  # GUARD_VERDICT is empty in counter mode, on purpose
  nft add rule inet platinum_filter guard "$fam" daddr "$cidr" counter $GUARD_VERDICT
done
nft add rule inet platinum_filter guard ct state established,related accept
nft list table inet platinum_nat >/dev/null 2>&1 && nft delete table inet platinum_nat
nft add table inet platinum_nat
nft add chain inet platinum_nat postrouting '{ type nat hook postrouting priority 100 ; }'
nft add rule inet platinum_nat postrouting ip saddr "$SUBNET" oifname "$EXT_IF" masquerade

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

log "4/7 build invm-agent + host-agent"
mkdir -p /var/platinum/data/builds /etc/platinum /var/lib/platinum
# This is intentionally after DATA_ROOT exists and before the host agent can
# register.  The same idempotent reconciler is also run by the UI installer and
# in-place host rolls; no provisioning path may silently skip the pinned
# rclone/FUSE/AppArmor contract required for Shared Volume eligibility.
PT_REPO="$REPO_DIR" DATA_ROOT="${DATA_ROOT:-/var/platinum/data}" \
  bash "$REPO_DIR/infra/scripts/reconcile-shared-volume-runtime.sh"

# JuiceFS is intentionally pinned separately from the existing object-FUSE
# Shared Volume client. `install-juicefs.sh` is the sole canonical installer:
# it uses the immutable release URL and committed per-architecture checksum.
# Do not replace this with the convenience curl installer, which resolves a
# mutable release.
if [ "$JUICEFS_DEVELOPMENT_ENABLED" = 1 ]; then
  "$REPO_DIR/infra/scripts/install-juicefs.sh"
  /usr/local/bin/juicefs version | sed -n '1p'
  # The helpers arrive by rsync owned by the deploy user; the agent runs them
  # as root and the closure inventory refuses one it does not own
  # (juicefs_closure_inventory.go rejects st.Uid != 0).
  PT_REPO="$REPO_DIR" "$REPO_DIR/infra/scripts/own-root-juicefs-scripts.sh"
fi

# Ubuntu 24.04 confines fusermount3. Reconcile its supported local include on
# both fresh installation and existing-host rolls; the helper adds the JuiceFS
# rule only for an explicitly enabled Development carrier. This must run AFTER
# reconcile-shared-volume-runtime.sh: both own the same managed block in
# /etc/apparmor.d/local/fusermount3, and only this helper emits the JuiceFS
# host-mount rule, so it has to write the superset last.
DATA_ROOT="${DATA_ROOT:-/var/platinum/data}"
PT_JUICEFS_VOLUMES_ENABLED="$JUICEFS_DEVELOPMENT_ENABLED" \
  PT_JUICEFS_ENVIRONMENT="${PT_JUICEFS_ENVIRONMENT:-}" \
  DATA_ROOT="$DATA_ROOT" "$REPO_DIR/infra/scripts/configure-fusermount-apparmor.sh"
export HOME=/root GOPATH=/root/go GOMODCACHE=/root/go/pkg/mod GOCACHE=/root/.cache/go-build
mkdir -p "$GOPATH" "$GOMODCACHE" "$GOCACHE"
cd "$REPO_DIR"
(cd hosts/invm-agent && CGO_ENABLED=0 go build -o /var/platinum/data/builds/invm-agent ./cmd/invm-agent)
(cd hosts/host-agent && CGO_ENABLED=0 go build -o /usr/local/bin/host-agent ./cmd/host-agent)

# Guest kernel. The host-agent self-test refuses to go 'ready' without it, so
# fetch it HERE (was missing → every fresh host stuck in 'verifying'). Default =
# the host's own /boot/vmlinuz bzImage (deterministic, CH-bootable, modules match
# — see get-vmlinux.sh). A multi-host fleet should instead pin ONE kver via
# KERNEL_URL / the two-arg mode so snapshots are portable across hosts.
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
if [ "$PT_VSOCK_RPC" = "1" ]; then
  log "4.5/7 vsock-rpc :18048 (cert + firewall) via shared setup-vsock-rpc.sh"
  PT_VSOCK_RPC_TOKEN="$PT_VSOCK_RPC_TOKEN" PT_CP_IP="$PT_CP_IP" \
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

# Shared Volumes use an independent object-store plane. Preserve the all-or-
# nothing contract: a partially configured host must fail attachment explicitly
# rather than mounting a namespace derived from a mixture of old/new values.
# Values are written only to the root-owned EnvironmentFile and never echoed.
VOLUME_S3_KEYS=(
  PT_VOLUME_S3_ENDPOINT PT_VOLUME_S3_REGION PT_VOLUME_S3_BUCKET
  PT_VOLUME_S3_PREFIX PT_VOLUME_S3_ACCESS_KEY PT_VOLUME_S3_SECRET_KEY
)
volume_s3_set=0
for key in "${VOLUME_S3_KEYS[@]}"; do
  [ -n "${!key:-}" ] && volume_s3_set=$((volume_s3_set + 1))
done
if [ "$volume_s3_set" -ne 0 ] && [ "$volume_s3_set" -ne "${#VOLUME_S3_KEYS[@]}" ]; then
  echo "FATAL: PT_VOLUME_S3_* must be supplied as a complete six-value set" >&2
  exit 1
fi
valid_volume_bucket() {
  local name="$1"
  [ "${#name}" -ge 3 ] && [ "${#name}" -le 63 ] || return 1
  [[ "$name" =~ ^[a-z0-9][a-z0-9.-]*[a-z0-9]$ ]] || return 1
  case "$name" in *..*) return 1 ;; esac
  [[ ! "$name" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]
}
if [ "$volume_s3_set" -gt 0 ]; then
  valid_volume_bucket "$PT_VOLUME_S3_BUCKET" || {
    echo "FATAL: PT_VOLUME_S3_BUCKET is invalid" >&2
    exit 1
  }
  for key in "${VOLUME_S3_KEYS[@]}"; do
    value="${!key}"
    case "$value" in
      *$'\n'*|*$'\r'*) echo "FATAL: $key contains an unsafe control character" >&2; exit 1 ;;
    esac
    printf '%s=%s\n' "$key" "$value" >> /etc/platinum/host.env
  done
fi

# JuiceFS is an additive Development-only backend.  Do not create, rewrite,
# remove, disable, or otherwise touch a JuiceFS file in a non-Development
# install: a staging/production rollout must leave this Development-only plane
# entirely absent.  A Development carrier which is default-off is likewise
# absent and therefore advertises capability v0 without a partial namespace.
if [ "$JUICEFS_DEVELOPMENT_ENABLED" = 1 ]; then
  JUICEFS_KEYS=(
    PT_JUICEFS_META_URL PT_JUICEFS_META_TLS_CA_BASE64 PT_JUICEFS_META_TLS_CA_SHA256 PT_JUICEFS_S3_ENDPOINT PT_JUICEFS_S3_REGION PT_JUICEFS_S3_PROJECT_ID
    PT_JUICEFS_S3_BUCKET PT_JUICEFS_S3_PREFIX PT_JUICEFS_S3_ACCESS_KEY
    PT_JUICEFS_S3_SECRET_KEY PT_JUICEFS_MOUNT_ROOT PT_JUICEFS_CACHE_DIR
    PT_JUICEFS_CACHE_SIZE_MIB PT_JUICEFS_FREE_SPACE_RATIO PT_JUICEFS_LOG_DIR
    PT_JUICEFS_FILESYSTEM_NAME PT_JUICEFS_BOOTSTRAP_OWNER
  )
  juicefs_set=0
  for key in "${JUICEFS_KEYS[@]}"; do [ -n "${!key:-}" ] && juicefs_set=$((juicefs_set + 1)); done
  if [ "$juicefs_set" -ne "${#JUICEFS_KEYS[@]}" ] || [ -z "${PT_JUICEFS_META_PASSWORD:-}" ] || ! [[ "${PT_JUICEFS_ENVIRONMENT:-}" =~ ^(development|staging|production)$ ]]; then
    echo "FATAL: enabling JuiceFS requires its complete deployment-specific configuration and metadata password" >&2; exit 1
  fi
  if [ "${PT_JUICEFS_BOOTSTRAP_OWNER:-}" != 0 ] && [ "${PT_JUICEFS_BOOTSTRAP_OWNER:-}" != 1 ]; then
    echo "FATAL: PT_JUICEFS_BOOTSTRAP_OWNER must be explicitly 0 or 1" >&2; exit 1
  fi
  # Fresh provisioning and an existing-host roll must have identical carrier
  # parsing. Do not hand-write systemd EnvironmentFile syntax here: credentials
  # containing quotes, substitutions or backslashes would otherwise be
  # interpreted differently on the two paths. The shared helper moves only the
  # metadata password into its root-only password file.
  juicefs_carrier=$(mktemp /tmp/platinum-juicefs-carrier.XXXXXX)
  chmod 0600 "$juicefs_carrier"
  cleanup_juicefs_carrier() { rm -f -- "$juicefs_carrier"; }
  trap cleanup_juicefs_carrier EXIT
  {
    printf 'PT_JUICEFS_VOLUMES_ENABLED=1\n'
    printf 'PT_JUICEFS_ENVIRONMENT=%s\n' "$PT_JUICEFS_ENVIRONMENT"
    printf 'PT_JUICEFS_META_PASSWORD=%s\n' "$PT_JUICEFS_META_PASSWORD"
    for key in "${JUICEFS_KEYS[@]}"; do
      value="${!key}"
      printf '%s=%s\n' "$key" "$value"
    done
    [ -z "${PT_JUICEFS_FILESYSTEM_UUID:-}" ] || printf 'PT_JUICEFS_FILESYSTEM_UUID=%s\n' "$PT_JUICEFS_FILESYSTEM_UUID"
    [ -z "${PT_JUICEFS_GIT_WORKSPACES_ENABLED:-}" ] || printf 'PT_JUICEFS_GIT_WORKSPACES_ENABLED=%s\n' "$PT_JUICEFS_GIT_WORKSPACES_ENABLED"
  } >"$juicefs_carrier"
  "$REPO_DIR/infra/scripts/apply-host-juicefs-env.sh" "$juicefs_carrier" /etc/platinum/juicefs.env
  rm -f -- "$juicefs_carrier"
  trap - EXIT
fi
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
# forced command that permits ONLY `rsync --server` (restrict blocks pty/forwarding),
# so a leaked key can rsync sandbox bytes but never get a shell. No-op if unset
# (single-box installs never migrate) — but a multi-host fleet MUST pass it or
# cold-migration/drain silently can't work.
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
    # Public half in authorized_keys (idempotent — drop any prior pt-host-migrate).
    # Derive it from the private key so the caller only has to pass ONE secret.
    MIG_PUB=$(ssh-keygen -y -f /root/.ssh/id_ed25519 2>/dev/null | awk '{print $1" "$2}')
    if [ -n "$MIG_PUB" ]; then
      touch /root/.ssh/authorized_keys
      grep -vF 'pt-host-migrate' /root/.ssh/authorized_keys > /root/.ssh/ak.tmp || true
      # Forced command: exec ONLY when the client's command is rsync; else refuse.
      printf 'command="if [ \\"${SSH_ORIGINAL_COMMAND%%%% *}\\" = rsync ]; then exec $SSH_ORIGINAL_COMMAND; else echo pt-host-migrate: rsync only; exit 1; fi",restrict %s pt-host-migrate\n' "$MIG_PUB" >> /root/.ssh/ak.tmp
      mv /root/.ssh/ak.tmp /root/.ssh/authorized_keys
      chmod 0600 /root/.ssh/authorized_keys; chown root:root /root/.ssh/authorized_keys
      echo "  ✓ migration key installed (id_ed25519 + rsync-only authorized_keys entry)"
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
chmod 0600 /etc/platinum/edge-proxy.env
# CONTROL_PLANE_URL + ADMIN_TOKEN, from host.env — without them the edge cannot auto-resume a stopped sandbox.
"$REPO_DIR/infra/scripts/render-edge-env.sh" /etc/platinum/host.env /etc/platinum/edge-proxy.env
install -m 0644 infra/systemd/platinum-edge-proxy.service /etc/systemd/system/
# OnFailure alert unit for the edge-proxy (oneshot). Referenced by
# platinum-edge-proxy.service's OnFailure=; must be present or the crash-loop
# alert silently does nothing. No-op unless PT_ONFAILURE_URL is in host.env.
install -m 0644 infra/systemd/platinum-edge-proxy-alert.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable platinum-edge-proxy
systemctl restart platinum-edge-proxy
sleep 2
if ss -ltn 2>/dev/null | grep -qE ':80 '; then
  log "edge-proxy active on :80 ✓"
else
  echo "[!] edge-proxy did NOT bind :80 — this host would 502 every sandbox. Aborting bring-up."
  journalctl -u platinum-edge-proxy --no-pager -n 20 | tail -20
  exit 5
fi

log "6b/7 systemd unit + start (registers this host — LAST, so a broken install is never schedulable)"
# cgroup slices FIRST, before the host-agent unit — the agent's initLaunchMode()
# probes `systemctl show pt-vms.slice/pt-builds.slice LoadState=loaded` at startup
# and falls back to NO CPU protection (virtiofsd/build starvation, the #73 bug) if
# they aren't loaded. Historically these were hand-installed on node-1 and NOTHING
# in bring-up shipped them, so a fresh host — or any host after a reboot — silently
# lost the shield. Install both + daemon-reload here so they're loaded before the
# host-agent's first probe. Idempotent (install overwrites; slices are inert until a
# systemd-run --slice references them).
install -m 0644 infra/systemd/pt-vms.slice infra/systemd/pt-builds.slice /etc/systemd/system/
systemctl daemon-reload
install -m 0644 infra/systemd/platinum-host-agent.service /etc/systemd/system/
if [ "$JUICEFS_DEVELOPMENT_ENABLED" = 1 ]; then
  install -m 0644 infra/systemd/platinum-juicefs-bootstrap.service infra/systemd/platinum-juicefs-mount.service infra/systemd/platinum-juicefs-health.service infra/systemd/platinum-juicefs-health.timer /etc/systemd/system/
  # The metadata backup is a separate timer from the health check on purpose:
  # health answers "is this host's mount usable right now", the backup answers
  # "could this filesystem be rebuilt at all if the metadata engine were lost".
  # Its alert unit must be installed too or the OnFailure= reference silently
  # no-ops.
  install -m 0644 infra/systemd/platinum-juicefs-meta-backup.service infra/systemd/platinum-juicefs-meta-backup.timer infra/systemd/platinum-juicefs-meta-backup-alert.service /etc/systemd/system/
  install -m 0644 infra/systemd/platinum-juicefs.logrotate /etc/logrotate.d/platinum-juicefs
  install -m 0755 infra/scripts/juicefs-bootstrap.sh infra/scripts/juicefs-identity.sh infra/scripts/juicefs-mount.sh infra/scripts/juicefs-umount.sh infra/scripts/juicefs-health.sh infra/scripts/juicefs-safe-log.sh infra/scripts/juicefs-with-meta-password.sh infra/scripts/juicefs-meta-backup.sh infra/scripts/juicefs-restore-set-object-secret.sh /opt/platinum/infra/scripts/
fi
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
if [ "$JUICEFS_DEVELOPMENT_ENABLED" = 1 ]; then
  systemctl enable platinum-juicefs-mount
  systemctl enable platinum-juicefs-health.timer
  # Enabled, not started, here: the first dump is taken by the timer once the
  # host has actually bootstrapped. Starting it before bootstrap would dump a
  # filesystem this host has not yet joined.
  systemctl enable platinum-juicefs-meta-backup.timer
fi
# A freshly provisioned enabled Development host must prove the root-only
# JuiceFS mount before it registers and can advertise v1. Disabled carriers
# remain inert and do not touch a metadata/object namespace.
if [ "$JUICEFS_DEVELOPMENT_ENABLED" = 1 ]; then
  if [ -s /var/lib/platinum/juicefs/bootstrap.json ]; then
    systemctl start platinum-juicefs-mount
    systemctl is-active --quiet platinum-juicefs-mount || { echo 'FATAL: JuiceFS mount did not become active before host registration' >&2; exit 1; }
    systemctl start platinum-juicefs-health.timer
    systemctl start platinum-juicefs-meta-backup.timer
  else
    # The first host still needs to register at v0 so the CP can deliver its
    # one-shot bootstrap lease. No sandbox can be placed until that command
    # formats, starts and proves the mount.
    echo 'JuiceFS bootstrap pending: registering host at capability v0 for CP lease delivery'
  fi
fi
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
