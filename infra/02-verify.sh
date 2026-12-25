#!/usr/bin/env bash
# Platinum — verify host hardening took effect AFTER reboot.
#
# Run modes (env-controlled):
#   default        — full check, exits 1 on any err (use post-reboot)
#   PT_VERIFY_LENIENT=1 — every err becomes a warn, exits 0 always
#                        (use during install BEFORE reboot, or on
#                        sandbox-only hosts that don't run Postgres)
#   PT_VERIFY_ROLE=sandbox — skip CP-specific checks (Postgres, DB roles)

set -euo pipefail
LENIENT="${PT_VERIFY_LENIENT:-0}"
ROLE="${PT_VERIFY_ROLE:-host}"   # host | sandbox | cp

ok()   { printf "\033[32m✓\033[0m %s\n" "$*"; }
warn() { printf "\033[33m⚠\033[0m %s\n" "$*"; }
err()  {
  if [ "$LENIENT" = "1" ]; then
    printf "\033[33m⚠\033[0m %s (would-fail; lenient mode)\n" "$*"
  else
    printf "\033[31m✗\033[0m %s\n" "$*"
    FAIL=1
  fi
}
FAIL=0

echo "═════ Platinum host verify ═════"

# 1. KVM
[ -e /dev/kvm ] && ok "/dev/kvm present" || err "/dev/kvm missing"

# 2. SMT
SMT=$(cat /sys/devices/system/cpu/smt/active 2>/dev/null || echo "?")
[ "$SMT" = "0" ] && ok "SMT disabled (security per 08 §16)" || warn "SMT state: $SMT (expected 0)"

# 3. IOMMU
if dmesg 2>/dev/null | grep -qiE 'IOMMU enabled|AMD-Vi'; then
  ok "AMD IOMMU active"
else
  warn "IOMMU not detected in dmesg (may need privilege to read)"
fi

# 4. Lockdown mode
LD=$(cat /sys/kernel/security/lockdown 2>/dev/null || echo "?")
case "$LD" in
  *"[integrity]"*|*"[confidentiality]"*) ok "lockdown=$LD" ;;
  *) warn "lockdown=$LD (Secure Boot may not be enabled)" ;;
esac

# 5. cgroupsv2
if mountpoint -q /sys/fs/cgroup; then
  ok "cgroupsv2 mounted"
else
  err "cgroupsv2 not mounted"
fi

# 6. Hugepages: none expected — guest RAM is a shared memfd with THP, not hugetlbfs
HP_TOTAL=$(awk '/HugePages_Total/{print $2}' /proc/meminfo)
[ "${HP_TOTAL:-0}" -eq 0 ] && ok "HugePages_Total=0 (guest RAM is memfd + THP)" || warn "HugePages_Total=$HP_TOTAL: a hugetlb pool nothing uses (01-bootstrap releases it when unused)"

# 7. XFS reflink
if mountpoint -q /var/platinum/data; then
  if xfs_info /var/platinum/data 2>/dev/null | grep -q 'reflink=1'; then
    ok "/var/platinum/data XFS reflink=1"
  else
    err "/var/platinum/data XFS reflink missing"
  fi
else
  warn "/var/platinum/data not mounted (re-run bootstrap if nvme1n1 was missing)"
fi

# 7b. Encryption at rest, on a host installed with PT_DATA_CRYPT=1
#     (docs/internal/host-disk-encryption.md): data volume, keyslots, swap.
# The udev label link, not blkid -L: that probes every block device, ublk ones included.
if grep -qx 'PT_DATA_CRYPT=1' /etc/platinum/host.env 2>/dev/null || [ -e /dev/disk/by-label/pt-data-luks ]; then
  if bash "$(dirname "$0")/scripts/setup-data-crypt.sh" check; then
    ok "data volume and swap encrypted at rest"
  else
    err "encryption at rest: the contract above is broken"
  fi
fi

# 8. Spectre/MDS mitigations summary
echo ""
echo "── CPU vulnerability mitigations ──"
for f in /sys/devices/system/cpu/vulnerabilities/*; do
  v=$(cat "$f" 2>/dev/null)
  case "$v" in
    *Mitigation*|*Not\ affected*) ok "$(basename $f): $v" ;;
    *) warn "$(basename $f): $v" ;;
  esac
done

# 9. Service user + kvm membership (Unix user is still named `platinum` —
# load-bearing identifier owned by /var/platinum/data/ etc., rename is a
# separate migration). The kvm-group check is on the SAME user.
id platinum >/dev/null 2>&1 && ok "service user 'platinum' exists" || err "service user 'platinum' missing"
groups platinum 2>/dev/null | grep -qw kvm && ok "'platinum' is in kvm group" || err "'platinum' NOT in kvm group"

# 10. Postgres — CP-only. Skip on sandbox hosts (PT_VERIFY_ROLE=sandbox).
if [ "$ROLE" != "sandbox" ]; then
  if pg_isready -h 127.0.0.1 -U platinum_admin -d platinum -t 3 >/dev/null 2>&1; then
    ok "Postgres reachable"
  else
    warn "Postgres not reachable (run bootstrap, or check service)"
  fi
else
  ok "Postgres check skipped (PT_VERIFY_ROLE=sandbox)"
fi

# 11. nftables
nft list table inet platinum_filter >/dev/null 2>&1 && ok "nftables platinum_filter loaded" || warn "nftables filter missing"

# 11b. Always-on metadata/link-local guard chain (see egress.go). Grep the whole
# rule, not just the CIDR, so this cannot pass on a rule in some other chain.
# WARN and not err on purpose: err sets FAIL=1 and exits non-zero, which would
# block deploys on every host that has not yet taken the new host-agent, while
# the agent-side failure mode is deliberately fail-open. Promote to err once the
# fleet is confirmed green.
if [ "$ROLE" != "cp" ]; then
  if nft list chain inet platinum_filter guard 2>/dev/null | grep -qE 'daddr 169\.254\.0\.0/16 .*counter'; then
    ok "link-local metadata guard present"
  else
    warn "link-local metadata guard MISSING (upgrade host-agent or re-run 03-network.sh)"
  fi
fi

# 12. Per-VM cgroup isolation. Without systemd-run + pt-vms.slice the host-agent
# falls back to a bare exec: every Cloud Hypervisor process runs with no
# MemoryMax/CPUQuota/TasksMax and lands in the agent's OWN cgroup
# (system.slice/platinum-host-agent.service), so a guest OOM can kill the agent,
# and per-VM cpu/mem telemetry (which globs pt-vms.slice/pt-vm-*.scope) vanishes.
# Skipped for role=cp: a control-plane-only box has no slices and must not fail.
# NOTE: the generated installer runs this LENIENT and at a stage BEFORE
# host-install.sh installs the slice units, so it warns there by design.
# platinum-host-agent.service has no ExecStartPre calling this script, so a
# failing verify can never block the agent.
if [ "$ROLE" != "cp" ]; then
  command -v systemd-run >/dev/null 2>&1 \
    && ok "systemd-run present" \
    || err "systemd-run missing: host-agent runs VMs with NO cgroup caps"
  systemctl show pt-vms.slice --property=LoadState 2>/dev/null | grep -q 'LoadState=loaded' \
    && ok "pt-vms.slice loaded" \
    || err "pt-vms.slice NOT loaded: VMs run uncapped (install infra/systemd/pt-vms.slice + systemctl daemon-reload)"
  systemctl show pt-builds.slice --property=LoadState 2>/dev/null | grep -q 'LoadState=loaded' \
    && ok "pt-builds.slice loaded" \
    || warn "pt-builds.slice not loaded: builds keep nice/ionice only"
else
  ok "cgroup slice checks skipped (PT_VERIFY_ROLE=cp)"
fi

echo ""
[ "$FAIL" -eq 0 ] && echo "✅ all critical checks passed" || { echo "❌ FAIL — fix above before continuing"; exit 1; }
