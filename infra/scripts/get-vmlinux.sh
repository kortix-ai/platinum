#!/usr/bin/env bash
# Fetch a vmlinux for AEC guest VMs. Two modes:
#
#   ./get-vmlinux.sh [DEST]
#       Fetches the cloud-hypervisor upstream minimal kernel (Ubuntu jammy
#       cloud image vmlinux). Default DEST = /var/platinum/data/templates/_kernel/vmlinux.
#       This is the historical default — small + fast boot but minimal
#       config, no module loader, can't host out-of-tree drivers (e.g. nvidia.ko).
#
#   ./get-vmlinux.sh <ubuntu-kver> <DEST>
#       e.g.  ./get-vmlinux.sh 6.8.0-117-generic \
#               /var/platinum/data/templates/_kernel/vmlinux-stock-117
#       Downloads Ubuntu's linux-image-unsigned-<kver> .deb, extracts the
#       compressed vmlinuz, runs scripts/extract-vmlinux to decompress to
#       an ELF vmlinux that Cloud Hypervisor can boot directly. This kernel
#       has CONFIG_MODULES=y so nvidia-535 et al can modprobe inside the guest.
#       Used by `infra/scripts/template-cuda.sh` for the aec-cuda template.

set -euo pipefail

. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/kernel-lib.sh"

# Stage the guest kernel's loadable modules NEXT TO the vmlinux at
# <_kernel>/modules/<kver>, so template-from-docker.sh always finds vsock +
# virtio for the kernel the GUEST actually boots — INDEPENDENT of whatever
# kernel the build host happens to be running right now.
#
# Why this is load-bearing: the guest vmlinux is pinned (e.g. 6.8.0-88) but a
# host's own kernel drifts via unattended apt upgrades (→ 6.8.0-124, -134) and
# `apt autoremove` then deletes the superseded kernel's /lib/modules tree — often
# leaving a headers-only stub dir with no .ko. Once host-kver != pinned guest-kver,
# /lib/modules/<guest-kver> has no vsock.ko, template-from-docker.sh's vsock guard
# refuses to build, and EVERY template build on that host fails. Staging the
# modules into the canonical _kernel/modules dir at install decouples them from
# the host kernel: after that, kernel drift can never strip them. (Caught prod
# 2026-07: node-2 running 6.8.0-124, guest vmlinux 6.8.0-88, _kernel/modules
# empty → every warm build bricked; node-1 only "worked" by luck of still running
# the matching kernel.)
#
# FAIL LOUD: if the modules for <kver> cannot be sourced, return non-zero so the
# caller (host-install.sh, `set -e`) aborts the install. A host that cannot stage
# guest modules must NOT be marked install-complete — a loud bootstrap failure is
# far better than a host that silently fails every build days later.

# The REQUIRED loadable guest modules (the ones invm-agent's pt-init insmods and
# template-from-docker.sh copies). On Ubuntu's generic/cloud 6.8 kernel these are
# the ONLY genuinely-loadable .ko the guest needs — virtio/virtio_net/virtio_blk/
# fuse are BUILT-IN (in modules.builtin, no .ko). Keeping virtiofs here means a
# kernel without it is caught at STAGING, not silently at guest boot.
GUEST_REQ_MODS="vsock vmw_vsock_virtio_transport_common vmw_vsock_virtio_transport virtiofs"

# is_builtin: <dir>/modules.builtin lists the module — compiled into the kernel,
# so there is no .ko to stage (the Platinum guest kernel, infra/kernel/).
is_builtin() {
  grep -Eq "(^|/)$2\.ko$" "$1/modules.builtin" 2>/dev/null
}

# has_all_req: true iff EVERY required module is a .ko (or .ko.zst) under
# <dir>/kernel or built into the kernel. The old check keyed off vsock.ko alone —
# a tree that had vsock but was missing a transport or virtiofs would pass, then
# brick at boot. Check the whole set.
has_all_req() {
  local kdir="$1" m
  [ -d "$kdir" ] || return 1
  for m in $GUEST_REQ_MODS; do
    is_builtin "$(dirname "$kdir")" "$m" && continue
    find "$kdir" -name "$m.ko*" 2>/dev/null | grep -q . || return 1
  done
  return 0
}

# depmod_regen: rebuild modules.dep for the staged tree so it matches THESE files
# (the host's /lib copy can be drift/usrmerge stale). depmod -b <base> expects
# <base>/lib/modules/<kver>; our staged dir IS the <kver> dir, so build that layout
# under a temp base with a symlink and point depmod at it. Run once at STAGE time.
depmod_regen() {
  local dst="$1" KVER="$2" tmpbase
  command -v depmod >/dev/null 2>&1 || return 0
  tmpbase=$(mktemp -d)
  mkdir -p "$tmpbase/lib/modules"
  ln -sfn "$dst" "$tmpbase/lib/modules/$KVER"
  depmod -b "$tmpbase" "$KVER" 2>/dev/null || true
  rm -rf "$tmpbase"
}

# dep_resolves_all: presence of files != a *loadable* set — confirm each required
# module RESOLVES in modules.dep (its path + deps are indexed). Read-only, so it's
# cheap to call on the fast idempotent path too. Fail loud when incomplete.
dep_resolves_all() {
  local dst="$1" KVER="$2" dep m
  dep="$dst/modules.dep"
  [ -f "$dep" ] || { echo "ERROR: no modules.dep under $dst for $KVER" >&2; return 1; }
  for m in $GUEST_REQ_MODS; do
    is_builtin "$dst" "$m" && continue
    grep -Eq "(^|/)$m\.ko" "$dep" \
      || { echo "ERROR: required guest module '$m' for $KVER not resolved in $dep — staged tree is incomplete" >&2; return 1; }
  done
  return 0
}

# pin_guest_kernel_apt: neutralize the DRIFT DRIVER. `apt autoremove` (often
# triggered by unattended-upgrades pulling a newer kernel) is what strips the
# pinned guest kver's /lib/modules tree, leaving the canonical dir as the sole
# surviving source. apt-mark hold on the guest kver's packages makes autoremove
# leave them alone, so /lib/modules/<guest-kver> stays a live re-stage source.
# ADDITIVE + SAFE: only HOLDS the pinned guest kver's packages (never the running
# kernel, never removes anything). No-op if the packages aren't installed.
pin_guest_kernel_apt() {
  local KVER="$1" p
  command -v apt-mark >/dev/null 2>&1 || return 0
  for p in "linux-image-$KVER" "linux-image-unsigned-$KVER" \
           "linux-modules-$KVER" "linux-modules-extra-$KVER"; do
    dpkg -s "$p" >/dev/null 2>&1 && apt-mark hold "$p" >/dev/null 2>&1 || true
  done
  echo "  ↳ apt-mark hold on $KVER kernel/modules packages (autoremove can't strip the guest kernel)"
}

ensure_guest_modules() {
  local KVER="$1" MODBASE="$2" dst src cand BUNDLE
  dst="$MODBASE/$KVER"
  BUNDLE="$(dirname "$MODBASE")/modules-$KVER.tar.zst"
  # Always (re)assert the hold — cheap, idempotent, and it protects the on-host
  # /lib source that self-heal falls back to.
  pin_guest_kernel_apt "$KVER"
  if has_all_req "$dst/kernel" && dep_resolves_all "$dst" "$KVER" >/dev/null 2>&1; then
    echo "✓ guest modules for $KVER already staged + complete at $dst"; return 0
  fi
  # Source 0: durable co-located bundle. This is the ONLY recovery source that does
  # not depend on the outside world — and both external sources genuinely fail on a
  # drifted host (verified 2026-07 on node-2: /lib/modules/<guest-kver> is a
  # vsock-less STUB after autoremove, AND `linux-modules-<guest-kver>` has "no
  # installation candidate" once the archive drops the superseded kernel). Prefer it.
  if [ -f "$BUNDLE" ]; then
    echo "▶ Restoring guest modules $KVER from durable bundle $BUNDLE"
    mkdir -p "$dst"
    if tar xaf "$BUNDLE" -C "$dst" 2>/dev/null \
       && has_all_req "$dst/kernel" && dep_resolves_all "$dst" "$KVER" >/dev/null 2>&1; then
      echo "✓ guest modules for $KVER restored from bundle at $dst"; return 0
    fi
    echo "  ↳ bundle restore incomplete — falling back to on-host tree / apt"
  fi
  # Prefer an on-host modules tree for this EXACT kver (present iff the host is,
  # or recently was, running it). /lib is usrmerged to /usr/lib on modern Ubuntu.
  src=""
  for cand in "/usr/lib/modules/$KVER" "/lib/modules/$KVER"; do
    if has_all_req "$cand/kernel"; then src="$cand"; break; fi
  done
  # Not on host (host kernel has drifted away from the pinned guest kernel) →
  # fetch the matching modules package from the Ubuntu archive. -extra carries the
  # vsock transports on some kernels, so pull both.
  if [ -z "$src" ]; then
    echo "▶ Guest modules for $KVER not complete on host — installing linux-modules(+extra)-$KVER"
    apt-get install -y -q "linux-modules-$KVER" "linux-modules-extra-$KVER" >/dev/null 2>&1 \
      || apt-get install -y -q "linux-modules-$KVER" >/dev/null 2>&1 || true
    for cand in "/usr/lib/modules/$KVER" "/lib/modules/$KVER"; do
      if has_all_req "$cand/kernel"; then src="$cand"; break; fi
    done
  fi
  if [ -z "$src" ]; then
    echo "ERROR: cannot source a COMPLETE guest module set for kernel $KVER (need $GUEST_REQ_MODS under /usr/lib/modules/$KVER, or an installable linux-modules[-extra]-$KVER). Refusing to finish install: template builds pinned to this guest kernel would brick every VM on this host." >&2
    return 1
  fi
  echo "▶ Staging guest modules $KVER: $src → $dst"
  mkdir -p "$dst"
  cp -a "$src/." "$dst/"
  has_all_req "$dst/kernel" \
    || { echo "ERROR: required guest modules still missing under $dst after staging $KVER" >&2; return 1; }
  depmod_regen "$dst" "$KVER"
  dep_resolves_all "$dst" "$KVER" || return 1
  # Persist the durable bundle so every future heal (this host or a drifted one)
  # can recover WITHOUT the on-host tree or the apt archive. Atomic; best-effort.
  if command -v tar >/dev/null 2>&1; then
    ( tar caf "$BUNDLE.tmp.$$" -C "$dst" . 2>/dev/null && mv -f "$BUNDLE.tmp.$$" "$BUNDLE" \
      && echo "  ↳ wrote durable module bundle $BUNDLE ($(du -h "$BUNDLE" 2>/dev/null | cut -f1))" ) \
      || rm -f "$BUNDLE.tmp.$$" 2>/dev/null || true
  fi
  echo "✓ guest modules for $KVER staged + verified at $dst ($(find "$dst" -name '*.ko*' 2>/dev/null | wc -l) modules)"
}

# Two-arg mode: extract a specific Ubuntu kernel package.
if [ "${1:-}" != "" ] && [ "${2:-}" != "" ]; then
  KVER="$1"
  DEST="$2"
  mkdir -p "$(dirname "$DEST")"
  WORK=$(mktemp -d)
  trap "rm -rf $WORK" EXIT
  echo "▶ Downloading linux-image-unsigned-$KVER .deb"
  ( cd "$WORK" && apt-get download "linux-image-unsigned-$KVER" 2>&1 | tail -3 )
  echo "▶ Extracting vmlinuz from .deb"
  dpkg-deb -x "$WORK"/linux-image-unsigned-*.deb "$WORK/extracted/"
  VMLINUZ="$WORK/extracted/boot/vmlinuz-$KVER"
  [ -f "$VMLINUZ" ] || { echo "ERROR: vmlinuz not found in .deb"; exit 1; }
  echo "▶ Decompressing vmlinuz → vmlinux (ELF)"
  EXTRACT=$(find /usr/src -name extract-vmlinux -type f 2>/dev/null | head -1)
  if [ -z "$EXTRACT" ]; then
    echo "▶ Installing linux-tools-common for extract-vmlinux"
    apt-get install -y -q linux-tools-common >/dev/null 2>&1 || true
    EXTRACT=$(find /usr/src -name extract-vmlinux -type f 2>/dev/null | head -1)
  fi
  [ -n "$EXTRACT" ] || { echo "ERROR: extract-vmlinux script not found — install linux-source-* package"; exit 1; }
  "$EXTRACT" "$VMLINUZ" > "$DEST"
  ls -la "$DEST"
  file "$DEST" 2>/dev/null || true
  echo "✓ stock vmlinux ($KVER) ready at $DEST"
  ensure_guest_modules "$KVER" "$(dirname "$DEST")/modules"
  exit 0
fi

# Single-arg / default mode: the host's OWN kernel as the guest kernel.
DEST="${1:-/var/platinum/data/templates/_kernel/vmlinux}"
mkdir -p "$(dirname "$DEST")"

if [ -f "$DEST" ] && [ "$(stat -c%s "$DEST" 2>/dev/null || echo 0)" -gt 1000000 ]; then
  ls -la "$DEST"; echo "✓ vmlinux already present at $DEST"
  # Stage modules even when the vmlinux already exists — the host kernel may have
  # drifted since the vmlinux was installed, and re-running this script is exactly
  # how a fleet re-stages after a guest-kernel pin bump. Derive the kver from the
  # vmlinux ITSELF (not uname -r), so we always match the kernel the guest boots.
  # An EXISTING host staged a bzImage (that was the old default). Convert it in
  # place: the fleet gets the ~170 ms/boot back by re-running this script, with
  # no re-fetch and no change of kernel. Keep the bzImage beside it.
  if [ "$(head -c4 "$DEST" | od -An -tx1 | tr -d ' \n')" != "7f454c46" ]; then
    BZ="$DEST.bzimage"
    [ -f "$BZ" ] || cp -p "$DEST" "$BZ"
    if pt_vmlinux_to_elf "$BZ" "$DEST.elf.new" && \
       [ "$(pt_guest_kver "$DEST.elf.new" || echo x)" = "$(pt_guest_kver "$BZ" || echo y)" ]; then
      mv "$DEST.elf.new" "$DEST"
      echo "✓ converted the staged bzImage to an ELF vmlinux ($(stat -c%s "$BZ") → $(stat -c%s "$DEST") bytes); bzImage kept at $BZ"
    else
      rm -f "$DEST.elf.new"
      echo "WARNING: could not decompress $BZ — leaving the bzImage in place (guest decompresses each boot)" >&2
    fi
  fi
  EXKVER="$(pt_guest_kver "$DEST" || true)"
  if [ -n "$EXKVER" ]; then
    ensure_guest_modules "$EXKVER" "$(dirname "$DEST")/modules"
  else
    echo "WARNING: could not read kernel version from $DEST — cannot verify guest modules are staged" >&2
  fi
  exit 0
fi

# DEFAULT = the host's own kernel bzImage (/boot/vmlinuz-$(uname -r)). Why this and
# NOT a downloaded "CH-minimal" kernel:
#   * Deterministic + reproducible — no external mirror. The old default (Azure's
#     ch-images mirror) is DEAD (404s on every cold install), and an unproven
#     extract-to-ELF was a wrong guess: CH boots a bzImage directly.
#   * Modules MATCH at capture time — and we then STAGE them into
#     _kernel/modules/<kver> (ensure_guest_modules, below) so the template builder
#     keeps finding vsock/virtio for the guest kernel even after the host's own
#     kernel later drifts via apt upgrades. A mismatched module set bricks every VM.
#   * It's literally what the prod/dev hosts run (stock Ubuntu kernel bzImage).
# Override with KERNEL_URL=<url> to fetch a specific kernel. NOTE: a multi-host
# fleet must pin ONE kernel version across all hosts (snapshot portability) — use
# the two-arg mode `get-vmlinux.sh <kver> <dest>` (Ubuntu archive) on every host.
KVER="$(uname -r)"
SRC="/boot/vmlinuz-$KVER"
TMP="$DEST.tmp.$$"; trap 'rm -f "$TMP"' EXIT
if [ -n "${KERNEL_URL:-}" ]; then
  echo "▶ Downloading vmlinux from KERNEL_URL → $DEST"
  curl -fsSL --retry 3 --retry-delay 2 --retry-connrefused -o "$TMP" "$KERNEL_URL" \
    || { echo "ERROR: KERNEL_URL download failed"; exit 1; }
  [ "$(stat -c%s "$TMP" 2>/dev/null || echo 0)" -gt 1000000 ] \
    || { echo "ERROR: downloaded kernel implausibly small (<1MB) — bad URL?"; exit 1; }
elif [ -r "$SRC" ]; then
  echo "▶ Using host kernel $SRC (bzImage; CH-bootable; modules match $KVER)"
  cp "$SRC" "$TMP"
else
  echo "ERROR: $SRC not readable and no KERNEL_URL set — cannot source a guest kernel"; exit 1
fi
# Optional pin: hard-fail on mismatch — never ship a kernel we didn't expect.
if [ -n "${PT_VMLINUX_SHA256:-}" ]; then
  got=$(sha256sum "$TMP" | awk '{print $1}')
  [ "$got" = "$PT_VMLINUX_SHA256" ] || { echo "ERROR: vmlinux sha256 $got != pinned $PT_VMLINUX_SHA256"; exit 1; }
  echo "✓ sha256 matches pin"
fi
mv "$TMP" "$DEST"; trap - EXIT

# Hand Cloud Hypervisor an ELF vmlinux, not a bzImage. A bzImage makes the GUEST
# decompress 15 MB → 66 MB on its single vCPU at every boot; measured on us-east
# (5 boots each) that is 720 ms to guest-ready versus 552 ms for the identical
# kernel pre-decompressed here, once. Same kernel, same version, same modules.
# If decompression is not possible on this host the bzImage stays in place and
# everything works exactly as before, 168 ms slower.
if [ "$(head -c4 "$DEST" | od -An -tx1 | tr -d ' \n')" != "7f454c46" ]; then
  BZ="$DEST.bzimage"
  cp -p "$DEST" "$BZ"
  if pt_vmlinux_to_elf "$BZ" "$DEST.elf.new" && \
     [ "$(pt_guest_kver "$DEST.elf.new" || echo x)" = "$(pt_guest_kver "$BZ" || echo y)" ]; then
    mv "$DEST.elf.new" "$DEST"
    echo "✓ decompressed to ELF vmlinux ($(stat -c%s "$BZ") → $(stat -c%s "$DEST") bytes); bzImage kept at $BZ"
  else
    rm -f "$DEST.elf.new"
    echo "WARNING: could not decompress $BZ to an ELF vmlinux — booting the bzImage (guest decompresses each boot, ~170 ms slower)" >&2
  fi
fi

# Stage this guest kernel's modules into the canonical dir so the template
# builder never depends on the host still running it (see ensure_guest_modules).
# Derive the kver from the vmlinux ITSELF via `file` (exactly as
# template-from-docker.sh does) — with KERNEL_URL the fetched kernel can differ
# from $(uname -r), so trusting uname -r here would stage the wrong modules.
VMKVER="$(pt_guest_kver "$DEST" || true)"
[ -n "$VMKVER" ] || VMKVER="$KVER"
ensure_guest_modules "$VMKVER" "$(dirname "$DEST")/modules"

ls -la "$DEST"
file "$DEST" 2>/dev/null || true
echo "✓ vmlinux ready at $DEST"
