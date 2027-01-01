#!/usr/bin/env bash
# Platinum — host bootstrap. Idempotent, safe to re-run.
# Targets Ubuntu 24.04 LTS on AMD EPYC bare metal.

set -euo pipefail
[ "$(id -u)" -eq 0 ] || { echo "Run as root (sudo)"; exit 1; }
# Root's HOME, even when the caller provides none: a transient systemd unit
# (systemd-run) and cloud-init both run this with HOME unset, and the Bun
# installer below dereferences $HOME under `set -u` — every attempt died with
# "HOME: unbound variable" and the host install aborted at stage 2.
export HOME="${HOME:-$(getent passwd root | cut -d: -f6)}"
export HOME="${HOME:-/root}"

log()  { printf "\n\033[36m▶ %s\033[0m\n" "$*"; }
ok()   { printf "\033[32m✓ %s\033[0m\n" "$*"; }
warn() { printf "\033[33m⚠ %s\033[0m\n" "$*"; }

log "1/10 apt update + install base packages"
export DEBIAN_FRONTEND=noninteractive
# /boot space preflight before the first apt-get: a full /boot turns it into a
# mid-install dpkg error (mkinitramfs ENOSPC on a pending configure). Removes only
# kernels that are not running / GRUB default / PIN_KVER; no-op on a healthy box.
# The one-command /install.sh already ran it before its own first apt-get; this
# covers host-install.sh and re-runs. A non-zero exit here is the actionable stop.
BOOT_PREFLIGHT="$(dirname "$0")/scripts/boot-space-preflight.sh"
if [ -f "$BOOT_PREFLIGHT" ]; then
  PIN_KVER="${PIN_KVER:-6.8.0-88-generic}" bash "$BOOT_PREFLIGHT"
else
  warn "scripts/boot-space-preflight.sh not found alongside bootstrap — /boot space not checked"
fi
apt-get update -qq
# Role split: sandbox hosts don't need Postgres (only the control plane
# does). Skip the DB packages + setup when PT_HOST_ROLE=sandbox. Default
# stays "all" so existing operators don't get a behaviour change.
HOST_ROLE="${PT_HOST_ROLE:-all}"
case "$HOST_ROLE" in
  sandbox|cp|all) ;;
  *) echo "PT_HOST_ROLE must be one of sandbox|cp|all (got: $HOST_ROLE)"; exit 1 ;;
esac
PG_PKGS="postgresql-16 postgresql-contrib"
if [ "$HOST_ROLE" = "sandbox" ]; then
  PG_PKGS=""
  log "PT_HOST_ROLE=sandbox — skipping Postgres install + setup"
fi

# Core packages (load-bearing — install must succeed).
# zstd is non-obvious but mandatory: template-from-docker.sh uses it to
# decompress the host's `.ko.zst` kernel modules into plain `.ko` before
# baking them into the guest rootfs. Without it the guest ships compressed
# modules, pt-init's `insmod` of vsock.ko fails silently, invm-agent
# never binds AF_VSOCK, and the host-agent times out with "in-VM agent
# didn't respond within 15s" on every first spawn. kmod gives us
# modprobe + depmod for the same path; e2fsprogs ships debugfs which
# host-agent uses to inject /etc/pt-env into the overlay rootfs.
apt-get install -y -q \
  qemu-utils xfsprogs nftables wireguard \
  build-essential pkg-config git curl wget jq htop tmux unzip ca-certificates \
  prometheus-node-exporter chrony \
  python3 python3-pip python3-venv \
  cgroup-tools \
  clang llvm libbpf-dev linux-tools-common \
  podman buildah skopeo debootstrap \
  golang-go rustc cargo \
  zstd kmod e2fsprogs file \
  $PG_PKGS \
  bridge-utils iproute2 iputils-ping
ok "core packages installed (role=$HOST_ROLE)"

# Kernel-version-specific packages (linux-headers / linux-tools). On stock
# Ubuntu metal these resolve cleanly; on custom or non-Ubuntu kernels
# (e.g. OrbStack, third-party rescue images) they aren't in apt and the
# install fails. They're only used by eBPF debugging tools and perf —
# treat as best-effort.
KREL=$(uname -r)
if apt-get install -y -q "linux-headers-$KREL" "linux-tools-$KREL" 2>/dev/null; then
  ok "kernel headers + tools for $KREL installed"
else
  warn "linux-headers/linux-tools for $KREL not in apt — skipping (perf/bpf debug tools won't be available)"
fi

log "2/10 KSPP-recommended sysctls"
cat > /etc/sysctl.d/99-platinum-kspp.conf << 'EOF'
# Kernel Self-Protection Project recommended settings
kernel.kptr_restrict = 2
kernel.dmesg_restrict = 1
kernel.printk = 3 3 3 3
kernel.unprivileged_bpf_disabled = 1
net.core.bpf_jit_harden = 2
kernel.kexec_load_disabled = 1
kernel.sysrq = 0
kernel.unprivileged_userns_clone = 1
kernel.perf_event_paranoid = 3
kernel.yama.ptrace_scope = 2
vm.unprivileged_userfaultfd = 1
vm.mmap_min_addr = 65536
fs.protected_fifos = 2
fs.protected_regular = 2
fs.protected_symlinks = 1
fs.protected_hardlinks = 1
fs.suid_dumpable = 0
net.ipv4.conf.all.send_redirects = 0
net.ipv4.conf.default.send_redirects = 0
net.ipv4.conf.all.accept_redirects = 0
net.ipv4.conf.default.accept_redirects = 0
net.ipv4.conf.all.accept_source_route = 0
net.ipv4.conf.default.accept_source_route = 0
net.ipv4.conf.all.rp_filter = 1
net.ipv4.conf.default.rp_filter = 1
net.ipv6.conf.all.accept_redirects = 0
net.ipv6.conf.default.accept_redirects = 0
net.ipv4.tcp_syncookies = 1
net.ipv4.icmp_echo_ignore_broadcasts = 1
net.ipv4.icmp_ignore_bogus_error_responses = 1
net.ipv4.ip_forward = 1
net.ipv6.conf.all.forwarding = 1
fs.inotify.max_user_watches = 524288
fs.inotify.max_user_instances = 8192
EOF
sysctl --system >/dev/null 2>&1 || true
ok "sysctls applied"

# No hugepage reservation. Guest RAM is a shared memfd with THP
# (`--memory size=…,thp=on,shared=on`, host-agent main.go), never hugetlbfs, so a
# hugetlb pool backs nothing: on every prod host the old 4096-page (8 GiB) pool sat
# Free == Total with Rsvd 0 (2026-10-17) — 8 GiB per host the kernel could not use
# for page cache or host services, and that the measured memory guard counted as
# "used". The step now removes an old reservation, and releases the pool live only
# when nothing holds a page.
log "3/10 hugepages: none reserved (guest RAM is memfd + THP, not hugetlbfs)"
rm -f /etc/sysctl.d/99-platinum-hugepages.conf
if [ -w /proc/sys/vm/nr_hugepages ] && [ "$(cat /proc/sys/vm/nr_hugepages)" != "0" ]; then
  hp_total=$(awk '/^HugePages_Total:/{print $2}' /proc/meminfo)
  hp_free=$(awk '/^HugePages_Free:/{print $2}' /proc/meminfo)
  hp_rsvd=$(awk '/^HugePages_Rsvd:/{print $2}' /proc/meminfo)
  if [ "${hp_free:-0}" = "${hp_total:-0}" ] && [ "${hp_rsvd:-1}" = "0" ]; then
    echo 0 > /proc/sys/vm/nr_hugepages && ok "released ${hp_total} unused hugepages"
  else
    warn "hugepages in use (total=${hp_total} free=${hp_free} rsvd=${hp_rsvd}) — left in place; reboot or release by hand"
  fi
  # The served installer reaches this script, not host-install.sh: without the
  # pin the NVMe default `none` scheduler makes every host-agent ionice a no-op.
  log "3b/10 NVMe I/O scheduler = mq-deadline (makes ionice load-bearing)"
  bash "$(dirname "$0")/scripts/pin-io-scheduler.sh" || warn "could not pin the NVMe I/O scheduler"
  # The CPU governor host.env asks for (PT_CPU_GOVERNOR, unset = the kernel's: off by default), now and at each boot.
  log "3c/10 CPU frequency governor boot unit (infra/scripts/pin-cpu-performance.sh, PT_CPU_GOVERNOR)"
  sh "$(dirname "$0")/scripts/pin-cpu-performance.sh" || warn "could not pin the CPU frequency governor"
fi

log "4/10 GRUB cmdline (SMT off, IOMMU on, lockdown, mitigations)"
mkdir -p /etc/default/grub.d
cat > /etc/default/grub.d/platinum.cfg << 'EOF'
GRUB_CMDLINE_LINUX_DEFAULT="$GRUB_CMDLINE_LINUX_DEFAULT \
  nosmt \
  intel_iommu=on amd_iommu=on iommu=pt \
  lockdown=integrity \
  systemd.unified_cgroup_hierarchy=1 \
  spec_store_bypass_disable=on \
  spectre_v2=on pti=on \
  l1tf=full,force \
  mds=full,nosmt \
  tsx=off \
  tsx_async_abort=full,nosmt \
  retbleed=auto,nosmt \
  audit=1"
EOF
update-grub >/dev/null 2>&1
ok "GRUB updated (will apply on reboot)"

log "5/10 ulimits"
cat > /etc/security/limits.d/99-platinum.conf << 'EOF'
platinum  soft  nofile  1048576
platinum  hard  nofile  1048576
platinum  soft  nproc   1048576
platinum  hard  nproc   1048576
*         soft  memlock unlimited
*         hard  memlock unlimited
EOF
ok "ulimits set"

log "6/10 platinum system user"
id platinum >/dev/null 2>&1 || useradd --system --shell /bin/bash --home /var/platinum --create-home platinum
usermod -a -G kvm platinum || true
ok "user 'platinum' present (in kvm group)"
# ── BEGIN ch-uid (PT_CH_UID dedicated Cloud Hypervisor user) ──────────────────
# Self-contained block (another change edits nearby). Create the unprivileged
# user CH runs as when host.env carries PT_CH_UID; harmless when it does not.
CH_VMM_SETUP="$(dirname "$0")/scripts/ensure-ch-vmm-user.sh"
[ -f "$CH_VMM_SETUP" ] && { bash "$CH_VMM_SETUP" || warn "ch-vmm user setup failed"; }
# ── END ch-uid ───────────────────────────────────────────────────────────────

# root's subordinate ids for template builds whose package-install chroot runs
# in a user namespace (PT_BUILD_USERNS=1). Inert until that flag is set. The
# served installer reaches this script, not host-install.sh.
bash "$(dirname "$0")/scripts/ensure-build-userns.sh" || warn "could not provision the build user-namespace range"

log "7/10 Data dir at /var/platinum/data (reflink=1 for sub-second CoW template clones)"
# Disk strategy and the two layouts: infra/scripts/setup-data-dir.sh.
bash "$(dirname "$0")/scripts/setup-data-dir.sh"
mkdir -p /var/platinum/data/{cas-chunks,vms,templates,snapshots,volumes,logs,wireguard,builds}
# Everything but pt-builder's image store, which belongs to pt-builder and its
# subordinate ids: a re-run that chowned it too left rootless podman unable to
# open its own database (storage/libpod/bolt_state.db: permission denied).
# Nor /var/platinum/data/os: /tmp, /var/tmp and the journal of a host with an
# encrypted data volume (setup-data-crypt.sh bind-os-dirs), root's.
# Nor anything mounted below the data dir: a re-run on a host that serves volumes
# has them mounted there, and chowning through a mount changes the owner of the
# users' own files.
mounts=()
while read -r m; do
  case "$m" in /var/platinum/data) ;; /var/platinum/*) mounts+=(-path "$m" -prune -o) ;; esac
done < <(findmnt -rno TARGET)
find /var/platinum \( -path /var/platinum/data/pt-builder -o -path /var/platinum/data/os \) -prune -o ${mounts[@]+"${mounts[@]}"} -exec chown -h platinum:platinum {} +
# Podman's image store and layer staging dir (podman_storage.go), root's: on the
# data volume, so they exist only once it is mounted.
install -d -m 0700 /var/platinum/data/podman-storage /var/platinum/data/podman-tmp
# ── BEGIN build-rootless (PT_BUILD_ROOTLESS pt-builder user + store) ─────────
# The unprivileged user, subordinate range and data-volume image store that a
# PT_BUILD_ROOTLESS=1 template build runs `podman build` as. After the data dir
# and its chown: the store holds pt-builder's own ids. Inert until the flag is set,
# so a failure stops the install only where the flag will be on: the fleet profile
# sets it on every sandbox host the served installer enrolls.
if ! bash "$(dirname "$0")/scripts/ensure-build-rootless.sh"; then
  if [ "$HOST_ROLE" = sandbox ] && [ "${PT_BUILD_ROOTLESS:-}" != 0 ] \
     && { [ "${PT_FLEET_PROFILE:-1}" != 0 ] || [ "${PT_BUILD_ROOTLESS:-}" = 1 ]; }; then
    echo "FAILED: could not provision the rootless build user, so every template build on this host would be refused. Fix the error above and re-run the installer." >&2
    exit 1
  fi
  warn "could not provision the rootless build user (PT_BUILD_ROOTLESS=1 builds will refuse)"
fi
# ── END build-rootless ───────────────────────────────────────────────────────

log "8/10 disable services we don't need"
systemctl mask snapd.service snapd.socket snapd.seeded.service 2>/dev/null || true
systemctl enable --now chrony >/dev/null 2>&1 || true
ok "snapd masked; chrony enabled"

# Pin the host kernel + stop unattended-upgrades from drifting it. A kernel
# bump can regress the KVM/virtio-vsock path CH relies on → guest boots fail
# "in-VM agent didn't respond" (observed 2026-07-06, host 6.8.0-134). Pin to
# the kver the guest vmlinux is built from so host+guest KVM path stay matched.
PIN_SCRIPT="$(dirname "$0")/pin-host-kernel.sh"
if [ -x "$PIN_SCRIPT" ]; then
  PIN_KVER="${PIN_KVER:-6.8.0-88-generic}" bash "$PIN_SCRIPT" 2>&1 | sed 's/^/  /' || warn "kernel pin script reported an issue (non-fatal — pin manually)"
  ok "host kernel pinned (see above; reboot in a drain window if not already on the pinned kver)"
else
  warn "pin-host-kernel.sh not found alongside bootstrap — host kernel NOT pinned (unattended-upgrades may drift it)"
fi

log "9/10 nftables base (placeholder — CubeVS BPF takes over later)"
# The base ruleset lives in scripts/nftables-base.nft, so setup-vsock-rpc.sh can
# restore it too. Only Platinum's own table: never a `flush ruleset` or a dump of
# the live ruleset, which on a host running Docker or Tailscale holds iptables-nft
# rules that `nft -f` cannot load at boot.
install -m 0600 "$(dirname "$0")/scripts/nftables-base.nft" /etc/nftables.conf
systemctl enable --now nftables >/dev/null 2>&1
nft -f /etc/nftables.conf
ok "nftables base rules loaded"

if [ "$HOST_ROLE" = "sandbox" ]; then
  log "10/11 Postgres skipped (PT_HOST_ROLE=sandbox)"
else
  log "10/11 local Postgres for dev (managed Postgres can replace later)"
  # Generate a fresh DB password if /etc/platinum/postgres-password doesn't exist.
  # Lives outside /opt/platinum so re-running bootstrap doesn't rotate it.
  install -d -m 0750 -o root -g root /etc/platinum
  PG_PW_FILE=/etc/platinum/postgres-password
  if [ ! -f "$PG_PW_FILE" ]; then
    install -m 0600 -o root -g root /dev/null "$PG_PW_FILE"
    openssl rand -hex 32 > "$PG_PW_FILE"
    ok "Postgres password generated → $PG_PW_FILE"
  fi
  PG_PW=$(cat "$PG_PW_FILE")
  if ! sudo -u postgres psql -lqt | cut -d\| -f1 | grep -qw platinum; then
    sudo -u postgres psql -c "CREATE USER platinum_admin WITH PASSWORD '$PG_PW';"
    sudo -u postgres psql -c "CREATE DATABASE platinum OWNER platinum_admin;"
    sudo -u postgres psql -c "GRANT ALL PRIVILEGES ON DATABASE platinum TO platinum_admin;"
    ok "Postgres DB 'platinum' created (user platinum_admin)"
  else
    # Reset the password to the file in case it was rotated externally.
    sudo -u postgres psql -c "ALTER USER platinum_admin WITH PASSWORD '$PG_PW';" >/dev/null
  fi
  PG_HBA=$(ls /etc/postgresql/*/main/pg_hba.conf 2>/dev/null | head -1)
  if [ -n "$PG_HBA" ] && ! grep -q "platinum" "$PG_HBA"; then
    echo "host    platinum  platinum_admin  127.0.0.1/32  scram-sha-256" >> "$PG_HBA"
    systemctl reload postgresql || true
  fi
  ok "Postgres reachable on 127.0.0.1:5432"
fi

# Bun is the runtime for the control-plane AND the per-host edge-proxy. EVERY
# sandbox host runs its OWN edge-proxy: sandbox preview HTTP is proxied
# CP -> host.public_ip:80 (edge-proxy) -> VM, and a VM's internal_ip is only
# reachable from its OWN host. So a sandbox host with no bun/edge-proxy leaves
# every sandbox on it unreachable — 502 at the *.sbx edge -> sessions hang at
# "Starting the agent". That is exactly what the old "sandbox role skips bun"
# branch did to node-2 (pt-host-ams-2). Never skip it: install bun on every host.
log "11/11 install Bun (control-plane + per-host edge-proxy runtime)"
if ! command -v bun >/dev/null 2>&1; then
  # The pinned, checksum-verified Bun from scripts/install-host-bun.sh — the same
  # one every host roll and CP deploy installs. This used to be
  # `curl -fsSL https://bun.sh/install | bash`: an unverified script run as root
  # that installs whatever Bun is newest (it installed 1.4.4 on 2026-10-22, while
  # the fleet, deploy-bundle.sh and tests.yml all pin 1.4.2).
  # Three attempts, and the failure is shown, not swallowed: the first US node
  # hit a transient download error here, saw only this one line, and the stage
  # exited 4 — which the wrapping installer did not surface as a failed install.
  BUN_INSTALLER="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)/scripts/install-host-bun.sh"
  bun_ok=0
  for attempt in 1 2 3; do
    if bash "$BUN_INSTALLER" > /tmp/bun-install.log 2>&1; then bun_ok=1; break; fi
    echo "[!] Bun install attempt $attempt/3 failed:"; tail -5 /tmp/bun-install.log | sed 's/^/    bun-install: /'; sleep 5
  done
  if [ "$bun_ok" != 1 ] || [ ! -x /usr/local/bin/bun ]; then
    echo "[!] Bun install failed three times — re-run: sudo bash $BUN_INSTALLER"; exit 4;
  fi
  # The control-plane units run /root/.bun/bin/bun, the path the bun.sh
  # installer used to leave behind; keep it (deploy-bundle.sh re-pins it).
  install -d -m 0755 "$HOME/.bun/bin"
  install -m 0755 /usr/local/bin/bun "$HOME/.bun/bin/bun"
  ok "Bun installed → /usr/local/bin/bun ($(/usr/local/bin/bun --version))"
else
  ln -sf "$(command -v bun)" /usr/local/bin/bun 2>/dev/null || true
  ok "Bun already present ($(bun --version))"
fi

cat <<EOF

═══════════════════════════════════════════════════════════════════════════════
 ✅ Bootstrap complete. Reboot, then continue with the post-boot steps:

      sudo reboot

   After reboot (as root, in the repo directory):

      sudo bash infra/02-verify.sh        # confirms SMT off, lockdown, /dev/kvm
      sudo bash infra/03-network.sh       # bridge + nft NAT + systemd unit
      sudo bash infra/ch/install.sh       # cloud-hypervisor

   Then write /etc/platinum/control-plane.env (template in
   infra/systemd/platinum-control-plane.service) using:

      DATABASE_URL=postgres://platinum_admin:${PG_PW:-<see-/etc/platinum/postgres-password>}@127.0.0.1:5432/platinum

   …then enable the services:

      sudo cp infra/systemd/*.service /etc/systemd/system/
      sudo systemctl daemon-reload
      sudo systemctl enable --now platinum-network platinum-control-plane \\
                                  platinum-host-agent platinum-edge-proxy
═══════════════════════════════════════════════════════════════════════════════
EOF
