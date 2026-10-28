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

# Hugepages back microVM guest RAM — a control-plane-only box runs no VMs, and
# reserving them there pins 8 GB the CP and Postgres can never use (the bench
# CP, 8 GB total, came up with 6 GB in hugetlb and 1.3 GB available).
if [ "$HOST_ROLE" = "cp" ]; then
  log "3/10 hugepages skipped (PT_HOST_ROLE=cp runs no microVMs)"
  rm -f /etc/sysctl.d/99-platinum-hugepages.conf
else
  log "3/10 hugepages reserve (8 GB worth of 2 MB pages)"
  echo "vm.nr_hugepages = 4096" > /etc/sysctl.d/99-platinum-hugepages.conf
  # The /etc/sysctl.d entry is what matters at boot. The live `sysctl -p` only
  # applies the new value to the running kernel — that fails in unprivileged
  # / containerised environments because /proc/sys/vm/nr_hugepages isn't
  # exposed. On real bare metal the file always exists and this succeeds.
  if [ -e /proc/sys/vm/nr_hugepages ]; then
    sysctl -p /etc/sysctl.d/99-platinum-hugepages.conf >/dev/null
    ok "hugepages reserved (will fully apply on reboot)"
  else
    warn "/proc/sys/vm/nr_hugepages absent (containerised env?) — sysctl.d entry written for next boot"
  fi
  # The served installer reaches this script, not host-install.sh: without the
  # pin the NVMe default `none` scheduler makes every host-agent ionice a no-op.
  log "3b/10 NVMe I/O scheduler = mq-deadline (makes ionice load-bearing)"
  bash "$(dirname "$0")/scripts/pin-io-scheduler.sh" || warn "could not pin the NVMe I/O scheduler"
fi

log "4/10 GRUB cmdline (SMT off, IOMMU on, lockdown, mitigations)"
mkdir -p /etc/default/grub.d
cat > /etc/default/grub.d/platinum.cfg << 'EOF'
GRUB_CMDLINE_LINUX_DEFAULT="$GRUB_CMDLINE_LINUX_DEFAULT \
  nosmt \
  amd_iommu=on iommu=pt \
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

log "7/10 Data dir at /var/platinum/data (reflink=1 for sub-second CoW template clones)"
# Disk strategy — use the FULL disk, two auto-detected paths (docs/host-disk-layout.md):
#
#  (A) NATIVE (preferred — full 2-drive capacity): if the OS was installed with a
#      dedicated data volume labelled `pt-data` (the bulk of BOTH NVMes as one
#      partition / md-RAID0 / lvm), use it directly as xfs reflink=1 — no loop, best
#      I/O, the WHOLE disk. New nodes SHOULD ship this way: a tiny mirrored OS slice +
#      the rest of both drives as one big `pt-data` volume = ~7.5 TB usable.
#
#  (B) LOOP FALLBACK (stock Scaleway install): the default Elastic Metal install
#      RAID1-mirrors both NVMes into one ext4 root, and ext4 has NO reflink. Rather
#      than reinstall, host one xfs(reflink=1) image on the root fs, loop-mount it, and
#      size it to the WHOLE filesystem minus a 10% (>=80 GB) OS reserve. NO hardcoded
#      cap (the old fixed 1 TiB stranded most of a multi-TB host — 957 GB of 3.5 TB);
#      a re-run grows it online. This uses all the install exposes (~half the raw disk,
#      since RAID1 mirrors it) — reclaiming the mirrored half = reinstall with the (A)
#      layout. Override the loop size with DATA_DISK_SIZE_GB only to pin smaller.
mkdir -p /var/platinum/data
# (A0) One-command full-disk: if the data drives shipped as FREE partitions (the
# recommended small-OS layout — see docs/host-disk-layout.md) and pt-data isn't
# built yet, build it NOW so `curl …/install.sh | sudo bash` (which calls this
# script) lands on the WHOLE disk with NO manual setup-data-raid0 step. This is the
# fix for "the one-command install only gave half the disk": the installer never
# called setup-data-raid0, so a small-OS host silently fell to the loop fallback.
# No-op when pt-data already exists OR there are no free data parts (stock whole-
# disk RAID1 install → path (B) loop below, unchanged).
if ! blkid -L pt-data >/dev/null 2>&1; then
  _sdr_dir="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)"
  if [ -f "$_sdr_dir/setup-data-raid0.sh" ]; then
    bash "$_sdr_dir/setup-data-raid0.sh" --yes 2>&1 | grep -iE "Done:|No free|reflink|Building" || true
  fi
fi
DATA_DEV="$(blkid -L pt-data 2>/dev/null || true)"
if [ -n "$DATA_DEV" ]; then
  # ── (A) native dedicated data volume — full disk, no loop ──
  blkid "$DATA_DEV" 2>/dev/null | grep -q 'TYPE="xfs"' || { mkfs.xfs -m reflink=1 -f "$DATA_DEV" >/dev/null; ok "Formatted $DATA_DEV (xfs reflink=1)"; }
  grep -q " /var/platinum/data " /etc/fstab || echo "LABEL=pt-data /var/platinum/data xfs defaults,noatime,nodiratime 0 0" >> /etc/fstab
  mountpoint -q /var/platinum/data || mount /var/platinum/data
  ok "/var/platinum/data on NATIVE xfs reflink ($DATA_DEV — full disk)"
else
  # ── (B) auto-full xfs loop image on the root fs ──
  DATA_IMG="/var/platinum/data.xfs"
  data_parent=$(dirname "$DATA_IMG")
  fs_total_gb=$(df --block-size=G --output=size "$data_parent" 2>/dev/null | tail -1 | tr -dc '0-9')
  os_reserve_gb=$(( ${fs_total_gb:-0} / 10 )); [ "$os_reserve_gb" -lt 80 ] && os_reserve_gb=80
  auto_gb=$(( ${fs_total_gb:-0} - os_reserve_gb ))
  [ "${auto_gb:-0}" -lt 256 ] && auto_gb=512   # df failed / tiny fs -> safe floor, never a sliver
  DATA_SIZE_GB="${DATA_DISK_SIZE_GB:-$auto_gb}"
  if ! mountpoint -q /var/platinum/data; then
    if [ ! -f "$DATA_IMG" ]; then
      truncate -s "${DATA_SIZE_GB}G" "$DATA_IMG"
      mkfs.xfs -m reflink=1 -f "$DATA_IMG" >/dev/null
      ok "Created ${DATA_SIZE_GB} GB xfs loop image (reflink=1; no native data vol present)"
    fi
    grep -q "$DATA_IMG /var/platinum/data " /etc/fstab || \
      echo "$DATA_IMG /var/platinum/data xfs loop,defaults,noatime,nodiratime 0 0" >> /etc/fstab
    mount /var/platinum/data || mount -o loop "$DATA_IMG" /var/platinum/data
    ok "/var/platinum/data mounted (xfs reflink=1 loop, ${DATA_SIZE_GB}G)"
  fi
  # Online auto-grow to the full fs on every re-run.
  if mountpoint -q /var/platinum/data; then
    cur_bytes=$(stat -c %s "$DATA_IMG" 2>/dev/null || echo 0)
    want_bytes=$(( DATA_SIZE_GB * 1024 * 1024 * 1024 ))
    if [ "$cur_bytes" -lt "$want_bytes" ]; then
      log "Growing $DATA_IMG: $((cur_bytes / 1024 / 1024 / 1024))G -> ${DATA_SIZE_GB}G (online)"
      truncate -s "${DATA_SIZE_GB}G" "$DATA_IMG"
      loop_dev=$(losetup -j "$DATA_IMG" | head -1 | cut -d: -f1)
      if [ -n "$loop_dev" ]; then losetup -c "$loop_dev"; xfs_growfs /var/platinum/data >/dev/null; ok "XFS grown to ${DATA_SIZE_GB}G on $loop_dev"; else warn "no loop device for $DATA_IMG — re-mount may be needed"; fi
    fi
  fi
fi
mkdir -p /var/platinum/data/{cas-chunks,vms,templates,snapshots,volumes,logs,wireguard,builds}
chown -R platinum:platinum /var/platinum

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
cat > /etc/nftables.conf << 'EOF'
#!/usr/sbin/nft -f
# Declare the guard chain and flush it BEFORE the real definition below. This
# file is applied with `nft -f` and has no `flush ruleset`, so a reload MERGES
# into live state and the guard rules would otherwise accumulate a duplicate set
# on every reload. Declaring a base chain that already exists with the same spec
# is a no-op, so this is safe on a first load too. The flush is scoped to the
# guard chain on purpose: a `delete table` here would take the host-agent's live
# per-sandbox egress chains with it.
table inet platinum_filter {
    chain guard {
        type filter hook forward priority -10; policy accept;
    }
}
flush chain inet platinum_filter guard

table inet platinum_filter {
    # Always-on metadata / link-local guard, evaluated before the priority-0
    # forward chain. Destination-only, so a guest cannot spoof its way past it.
    # The host-agent is AUTHORITATIVE for this chain at runtime (it re-applies
    # it every 60s and can switch it to drop); this declarative copy only covers
    # boot, before the agent starts. Counter-only here by design.
    chain guard {
        type filter hook forward priority -10; policy accept;
        ip daddr 169.254.0.0/16 counter
        ip6 daddr fe80::/10 counter
        ip6 daddr 64:ff9b::/96 counter
        ip6 daddr 2002:a9fe::/32 counter
        ip6 daddr fd00:ec2::/64 counter
        ip daddr 192.0.0.192/32 counter
        ip daddr 127.0.0.0/8 counter
        ct state established,related accept
    }
    chain input {
        type filter hook input priority 0;
        ct state {established, related} accept
        iifname "lo" accept
        ip protocol icmp accept
        ip6 nexthdr icmpv6 accept
        tcp dport {22, 80, 443, 3000, 8080} accept
        # direct tcp exposures (apps/edge/src/directTcp.ts); ensure-direct-tcp-firewall.sh keeps it in sync
        tcp dport 20000-29999 accept comment "pt-direct-tcp"
        ct state new drop
    }
    chain forward {
        type filter hook forward priority 0;
        # CubeVS takes over per-VM forwarding — leave default policy permissive for now
        accept
    }
    chain output {
        type filter hook output priority 0; policy accept;
    }
}
EOF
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
