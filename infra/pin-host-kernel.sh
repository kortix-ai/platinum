#!/usr/bin/env bash
# Pin the HOST kernel to a known-good version + stop unattended-upgrades from
# drifting it. Same failure class as the guest-kmod drift, one layer down:
#
#   Cloud-Hypervisor v52's userspace virtio-vsock talks to the guest through
#   the HOST kernel's KVM. When Ubuntu unattended-upgrades bumps the host
#   kernel and the box reboots into it, that KVM/vsock path can regress —
#   observed live 2026-07-06 on node-2 (host 6.8.0-134-generic): ~75-90% of
#   cold-boots failed with "in-VM agent didn't respond within 30s" (the guest
#   vsock device never came up), while node-1 on 6.8.0-88 (matching the pinned
#   guest vmlinux) was healthy. Boot-log breakpoint was exact: 0 failures on
#   6.8.0-124/-88, 45 on -134.
#
# The fix is boring on purpose: run the SAME kernel the guest vmlinux is built
# from (PIN_KVER, default 6.8.0-88-generic), apt-mark hold every linux-* meta
# and versioned package so `apt upgrade` (manual OR unattended) can't pull a
# newer kernel, and belt-and-braces exclude linux-image/-headers/-generic from
# unattended-upgrades. Idempotent — safe to re-run on every host.
#
# Usage:
#   sudo ./pin-host-kernel.sh                 # pin to the default known-good kver
#   sudo PIN_KVER=6.8.0-124-generic ./pin-host-kernel.sh
#
# After running, if the box is NOT already on PIN_KVER a reboot into it is
# required (GRUB default is set here; the operator reboots during a drain
# window). Running kernel is reported at the end.
set -euo pipefail

PIN_KVER="${PIN_KVER:-6.8.0-88-generic}"
log()  { echo "▶ $*"; }
ok()   { echo "  ✓ $*"; }
warn() { echo "  ! $*" >&2; }

[ "$(id -u)" -eq 0 ] || { echo "run as root (sudo)"; exit 1; }

RUNNING="$(uname -r)"
log "pinning host kernel to $PIN_KVER (running: $RUNNING)"

# 1. Ensure the pinned kernel is actually installed AND bootable. `/lib/modules`
#    can survive an autoremove that stripped the /boot vmlinuz + versioned
#    package (state 'rc') — so a modules dir alone is NOT proof it can boot.
#    Require the actual /boot/vmlinuz image too, else a reboot would brick.
if [ ! -e "/boot/vmlinuz-$PIN_KVER" ] || [ ! -d "/lib/modules/$PIN_KVER" ]; then
  log "linux-image-$PIN_KVER not fully installed (vmlinuz or modules missing) — installing"
  apt-get update -qq || warn "apt-get update failed (continuing; the .deb may already be cached)"
  if ! apt-get install -y "linux-image-$PIN_KVER" "linux-modules-$PIN_KVER" "linux-modules-extra-$PIN_KVER"; then
    # Ubuntu drops superseded kernels from the -updates pocket; by 24.04.5 the
    # 6.8.0-88 packages were gone from the archive (Launchpad's librarian still
    # serves the .debs by hand). A fresh box cannot get the pinned version from
    # apt, and exiting here left the installer's kernel step half done. Pin the
    # kernel that IS running — an explicit PIN_KVER, or a manually installed
    # .deb + re-run, still wins.
    warn "could not install $PIN_KVER from apt (not in the archive?) — pinning the RUNNING kernel $RUNNING instead"
    warn "  to get $PIN_KVER anyway: fetch linux-{image,modules,modules-extra}-$PIN_KVER from launchpad.net, dpkg -i them, re-run with PIN_KVER=$PIN_KVER"
    PIN_KVER="$RUNNING"
  fi
fi
ok "kernel $PIN_KVER present"

# 2. apt-mark hold: freeze the kernel meta-packages AND the specific version so
#    neither a manual `apt upgrade` nor unattended-upgrades can advance it.
#    Holding the meta (linux-image-generic etc.) is what actually stops drift;
#    holding the versioned pkg keeps the known-good one from being autoremoved.
HOLDS=(
  linux-image-generic linux-headers-generic linux-generic
  linux-image-virtual linux-headers-virtual linux-virtual
  "linux-image-$PIN_KVER" "linux-modules-$PIN_KVER" "linux-modules-extra-$PIN_KVER"
  "linux-headers-$PIN_KVER"
)
for pkg in "${HOLDS[@]}"; do
  if dpkg -l "$pkg" >/dev/null 2>&1; then
    apt-mark hold "$pkg" >/dev/null 2>&1 && ok "hold $pkg" || warn "could not hold $pkg"
  fi
done

# 3. Belt-and-braces: exclude kernel packages from unattended-upgrades even if a
#    future hold is dropped. The Package-Blacklist is a regex list.
UU=/etc/apt/apt.conf.d/51platinum-kernel-pin
cat > "$UU" <<'EOF'
// Platinum: never let unattended-upgrades advance the host kernel — a kernel
// bump can regress the KVM/virtio-vsock path CH relies on (guest boots fail
// "in-VM agent didn't respond"). Kernel upgrades are a manual, drained op.
Unattended-Upgrade::Package-Blacklist {
    "linux-image-";
    "linux-image-unsigned-";
    "linux-headers-";
    "linux-modules-";
    "linux-modules-extra-";
    "linux-generic";
    "linux-virtual";
};
EOF
ok "unattended-upgrades kernel blacklist installed → $UU"

# 4. Make GRUB boot the pinned kernel by default so a reboot lands on it
#    (not merely "the newest installed"). Find the exact submenu entry id.
if command -v grub-mkconfig >/dev/null 2>&1 || command -v update-grub >/dev/null 2>&1; then
  # GRUB_DEFAULT as "Advanced options for Ubuntu>Ubuntu, with Linux <kver>"
  ADV="Advanced options for Ubuntu"
  ENTRY="Ubuntu, with Linux $PIN_KVER"
  if grep -q '^GRUB_DEFAULT=' /etc/default/grub; then
    sed -i "s|^GRUB_DEFAULT=.*|GRUB_DEFAULT=\"$ADV>$ENTRY\"|" /etc/default/grub
  else
    echo "GRUB_DEFAULT=\"$ADV>$ENTRY\"" >> /etc/default/grub
  fi
  # A saved default needs GRUB_DEFAULT=saved; we use the explicit menu path
  # instead (simpler, survives kernel adds). Regenerate grub.cfg.
  ( update-grub 2>&1 || grub-mkconfig -o /boot/grub/grub.cfg 2>&1 ) | tail -2
  ok "GRUB default → $ENTRY"
else
  warn "no grub-mkconfig/update-grub — set the boot default manually"
fi

echo
if [ "$RUNNING" = "$PIN_KVER" ]; then
  ok "ALREADY running the pinned kernel ($PIN_KVER) — nothing to reboot"
else
  warn "running kernel is $RUNNING, pinned is $PIN_KVER"
  warn "REBOOT REQUIRED (in a drain window) to land on the pinned kernel:"
  warn "    drain this host (POST /v1/admin/hosts/:id/state {state:draining}), wait for it to empty, then: reboot"
fi
