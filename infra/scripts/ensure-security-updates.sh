#!/usr/bin/env bash
# AUTOMATIC OS SECURITY UPDATES ON THIS BOX (SOC 2 Vulnerability Management Policy).
#
# Ubuntu's unattended-upgrades, limited to the -security pockets, once a day
# (apt-daily-upgrade.timer). Stock Ubuntu usually has it on already; this makes
# it explicit, the same on every box, and safe for what a Platinum box runs:
#
#   - Security pockets only. `#clear` drops the stock list, which also takes the
#     release pocket; -updates was never in it.
#   - Never reboots. A kernel or libc update leaves /var/run/reboot-required;
#     the weekly Host Patch Report records it and an operator reboots in a
#     drain window. Kernel packages are excluded already (pin-host-kernel.sh).
#   - Never removes kernels or dependencies. A pinned guest kernel's modules
#     must survive (pin-host-kernel.sh, get-vmlinux.sh).
#   - nftables is excluded. Its postinst runs `try-restart nftables.service`,
#     whose ExecStop is `nft flush ruleset`: an update would wipe the
#     host-agent's per-sandbox egress chains and the L2 anti-spoof table.
#     nftables updates are a manual, drained op like the kernel.
#   - needrestart never restarts platinum-* units. Ubuntu 24.04 runs it in
#     automatic mode from the apt hook, so a libc update would restart the
#     host-agent (orphans sandboxes, see deploy-hosts.yml), the edge proxy, or
#     both control-plane colors at once. Those restart only through a roll.
#
# Idempotent: re-running rewrites the same files. Run as root.
#   ensure-security-updates.sh
#
# Rollout: host-install.sh (new sandbox hosts), deploy-hosts.sh (every host
# roll), deploy-bundle.sh (control-plane boxes). Evidence: host-patch-report.yml.
set -euo pipefail

APT_CONF_DIR="${PT_APT_CONF_DIR:-/etc/apt/apt.conf.d}"
NEEDRESTART_DIR="${PT_NEEDRESTART_CONF_DIR:-/etc/needrestart/conf.d}"
SYSTEMCTL="${PT_SYSTEMCTL_BIN:-systemctl}"
APT_GET="${PT_APT_GET_BIN:-apt-get}"
DPKG_QUERY="${PT_DPKG_QUERY_BIN:-dpkg-query}"

say() { echo "ensure-security-updates: $*"; }

if [ "$("$DPKG_QUERY" -W -f='${Status}' unattended-upgrades 2>/dev/null || true)" != "install ok installed" ]; then
  say "installing unattended-upgrades"
  export DEBIAN_FRONTEND=noninteractive
  # A box mid apt-daily run holds the dpkg lock for minutes; wait, do not fail.
  "$APT_GET" -o DPkg::Lock::Timeout=300 update -qq
  "$APT_GET" -o DPkg::Lock::Timeout=300 install -y -q --no-install-recommends unattended-upgrades
fi

mkdir -p "$APT_CONF_DIR" "$NEEDRESTART_DIR"
# 52 sorts after the stock 20auto-upgrades and 50unattended-upgrades, and after
# 51platinum-kernel-pin, so these values win; Package-Blacklist entries add up.
cat > "$APT_CONF_DIR/52platinum-security-updates" <<'EOF'
// Managed by platinum infra/scripts/ensure-security-updates.sh. Do not edit.
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
#clear Unattended-Upgrade::Allowed-Origins;
#clear Unattended-Upgrade::Origins-Pattern;
Unattended-Upgrade::Allowed-Origins {
    "${distro_id}:${distro_codename}-security";
    "${distro_id}ESMApps:${distro_codename}-apps-security";
    "${distro_id}ESM:${distro_codename}-infra-security";
};
Unattended-Upgrade::Package-Blacklist {
    "^nftables$";
};
Unattended-Upgrade::Automatic-Reboot "false";
Unattended-Upgrade::Remove-Unused-Kernel-Packages "false";
Unattended-Upgrade::Remove-New-Unused-Dependencies "false";
Unattended-Upgrade::Remove-Unused-Dependencies "false";
EOF
chmod 0644 "$APT_CONF_DIR/52platinum-security-updates"

cat > "$NEEDRESTART_DIR/50-platinum.conf" <<'EOF'
# Managed by platinum infra/scripts/ensure-security-updates.sh. Do not edit.
# platinum-* units restart only through a health-gated roll, never from apt.
$nrconf{override_rc}->{qr(^platinum-)} = 0;
EOF
chmod 0644 "$NEEDRESTART_DIR/50-platinum.conf"

"$SYSTEMCTL" unmask apt-daily.timer apt-daily-upgrade.timer >/dev/null 2>&1 || true
"$SYSTEMCTL" enable --now apt-daily.timer apt-daily-upgrade.timer >/dev/null
say "on: -security pockets daily, no automatic reboot, nftables + kernel held for drained ops"
