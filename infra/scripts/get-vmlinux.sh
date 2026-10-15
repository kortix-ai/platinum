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

# has_all_req: true iff EVERY required .ko (or .ko.zst) exists under <dir>/kernel.
# The old check keyed off vsock.ko alone — a tree that had vsock but was missing a
# transport or virtiofs would pass, then brick at boot. Check the whole set.
has_all_req() {
  local kdir="$1" m
  [ -d "$kdir" ] || return 1
  for m in $GUEST_REQ_MODS; do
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

BOOT_DIR="${PT_BOOT_DIR:-/boot}"
HOST_KVER="${PT_HOST_KVER:-$(uname -r)}"
# PT_GUEST_KVER pins the guest kernel this host must stage (the fleet's ONE guest
# kernel — templates bake that kernel's modules and only boot on hosts that run
# the same one). Unset = the historical default, this host's own kernel.
WANT_KVER="${PT_GUEST_KVER:-}"
# PT_GUEST_KERNEL_FILE=<path> is the kernel to stage, already on disk: the
# control plane's dist/vmlinux, which install.sh ships as the fleet guest kernel.
# A staged vmlinux that is not byte-identical to it (nor to its .bzimage) is
# replaced through the same guarded swap as any other stale kernel below —
# install.sh used to overwrite it itself, which skipped the running-VM guard.
SHIP_FILE="${PT_GUEST_KERNEL_FILE:-}"
if [ -n "$SHIP_FILE" ] && [ ! -r "$SHIP_FILE" ]; then
  echo "ERROR: PT_GUEST_KERNEL_FILE=$SHIP_FILE is not readable" >&2; exit 1
fi

# A guest kernel is only replaced on a QUIESCENT host: no cloud-hypervisor VM
# running AND no host-agent that could start one. A running guest does not
# re-read the file, but a cold boot of anything built for the old kernel would
# no longer find its modules, and an idle host whose agent is up is still
# schedulable — the control plane can place a VM on it at any moment. "Drained"
# here means: the control plane drained the host, then `systemctl stop
# platinum-host-agent`. PT_GUEST_KERNEL_RESTAGE=1 overrides (the operator
# accepts that VMs may start on the new kernel).
#
# What this does NOT close, honestly: a shell script cannot hold a lock the
# host-agent honours, so a host-agent started (or a VM launched by hand) between
# the last check and the rename below still races the swap. The swap itself is
# a single rename(2) of a fully written file in the same directory, so whoever
# opens the kernel gets the whole old one or the whole new one, never a torn
# file. Keeping a VM off a host whose guest kernel does not match its template
# is the placement side's job (the control plane gates placement on the host's
# reported guest kernel).
vms_running() {
  command -v pgrep >/dev/null 2>&1 || return 1
  pgrep -f '(^|/)cloud-hypervisor( |$)' >/dev/null 2>&1
}
host_agent_active() {
  if command -v systemctl >/dev/null 2>&1 \
     && systemctl is-active --quiet platinum-host-agent 2>/dev/null; then
    return 0
  fi
  command -v pgrep >/dev/null 2>&1 && pgrep -x host-agent >/dev/null 2>&1
}
# swap_refused: non-zero (= allowed) on a quiescent host or with the override;
# otherwise prints why and returns 0.
swap_refused() {
  [ "${PT_GUEST_KERNEL_RESTAGE:-0}" = "1" ] && return 1
  local why=""
  if vms_running; then
    why="cloud-hypervisor VMs are running on this host"
  elif host_agent_active; then
    why="platinum-host-agent is running, so this host is schedulable and can start a VM on the old kernel during the swap"
  else
    return 1
  fi
  echo "ERROR: $why; refusing to swap the guest kernel. Drain the host (control-plane drain, then \`systemctl stop platinum-host-agent\`) and re-run, or re-run with PT_GUEST_KERNEL_RESTAGE=1." >&2
  return 0
}

# backup_stale <file> <label> [link]: keep <file> as <file>.stale-<label>-<ts>.
# Never a delete: an operator can always put the old kernel back by hand. With
# "link" the file stays in place (hard link, or a copy across filesystems) so the
# caller can replace it with one atomic rename — the path never goes missing.
backup_stale() {
  local f="$1" label="$2" bk
  [ -e "$f" ] || return 0
  bk="$f.stale-${label:-unknown}-$(date -u +%Y%m%dT%H%M%SZ)"
  if [ "${3:-}" = link ]; then
    ln "$f" "$bk" 2>/dev/null || cp -p "$f" "$bk"
  else
    mv "$f" "$bk"
  fi
  echo "  ↳ kept the previous file as $bk"
}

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
    # A .bzimage left by an OLDER kernel is not this kernel's bzImage: converting
    # it would silently swap the staged kernel for the old one. Keep only a
    # .bzimage that reports the same version as the vmlinux it sits beside.
    if [ -f "$BZ" ] && [ "$(pt_guest_kver "$BZ" || echo x)" != "$(pt_guest_kver "$DEST" || echo y)" ]; then
      echo "  ↳ $BZ is a different kernel ($(pt_guest_kver "$BZ" || echo unreadable)) than $DEST ($(pt_guest_kver "$DEST" || echo unreadable))"
      backup_stale "$BZ" "$(pt_guest_kver "$BZ" || echo unreadable)"
    fi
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
  # Keep the present kernel only if it is the one this host should run AND its
  # complete module set can be staged. Either failing means the host-agent
  # self-test can never pass (it gates `ready` on exactly that module set), so
  # keeping the file is not conservative — it is a host stuck in 'verifying'
  # forever, which a re-run of this script used to leave exactly as it was.
  # (Rig 2026-10-14: a vmlinux left by an older install reported 7.0.0-15 while
  # the host ran — and had staged modules for — 7.0.0-29; 7.0.0-15's modules
  # were no longer in the archive.)
  STALE=""
  if [ -z "$EXKVER" ]; then
    STALE="its kernel version cannot be read"
  elif [ -n "$WANT_KVER" ] && [ "$EXKVER" != "$WANT_KVER" ]; then
    STALE="it is $EXKVER but this host must stage the pinned guest kernel PT_GUEST_KVER=$WANT_KVER"
  elif [ -n "$SHIP_FILE" ] && ! cmp -s "$SHIP_FILE" "$DEST" \
       && ! { [ -f "$DEST.bzimage" ] && cmp -s "$SHIP_FILE" "$DEST.bzimage"; }; then
    STALE="it is not the shipped fleet kernel $SHIP_FILE"
  elif ! ensure_guest_modules "$EXKVER" "$(dirname "$DEST")/modules"; then
    STALE="it is $EXKVER and no complete module set for $EXKVER can be staged on this host"
  else
    exit 0
  fi
  REPL_KVER="${WANT_KVER:-$HOST_KVER}"
  echo "▶ The staged vmlinux is stale: $STALE"
  if [ -z "${KERNEL_URL:-}" ] && [ -z "$SHIP_FILE" ] && [ "$REPL_KVER" = "$EXKVER" ]; then
    echo "ERROR: the replacement would be $REPL_KVER — the same kernel. Ship its modules (a complete $(dirname "$DEST")/modules-$EXKVER.tar.zst from a host that has them), or pin another guest kernel with PT_GUEST_KVER=<kver>." >&2
    exit 1
  fi
  # Checked here to fail before any fetch, and again right before the rename.
  if swap_refused; then exit 1; fi
  echo "▶ Re-staging the guest kernel as ${SHIP_FILE:+$SHIP_FILE }${KERNEL_URL:+KERNEL_URL }$REPL_KVER (the stale one is kept, not deleted)"
  # Fall through to the fresh-stage path below with the replacement kernel. The
  # stale files are moved aside only once the replacement is in hand, so a failed
  # fetch never leaves the host with no kernel at all.
  RESTAGE_OLD="${EXKVER:-unreadable}"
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
# fleet must pin ONE kernel version across all hosts (snapshot portability, and a
# template only boots on a host whose guest kernel matches the one it was built
# with) — set PT_GUEST_KVER=<kver> on every host (or ship dist/vmlinux from the
# control plane, which install.sh installs and pins).
KVER="${WANT_KVER:-$HOST_KVER}"
SRC="$BOOT_DIR/vmlinuz-$KVER"
TMP="$DEST.tmp.$$"; trap 'rm -f "$TMP" "$TMP.bz" "$TMP.elf"' EXIT
if [ -n "$SHIP_FILE" ]; then
  echo "▶ Using the shipped kernel $SHIP_FILE"
  cp "$SHIP_FILE" "$TMP"
  [ "$(stat -c%s "$TMP" 2>/dev/null || echo 0)" -gt 1000000 ] \
    || { echo "ERROR: shipped kernel $SHIP_FILE implausibly small (<1MB)"; exit 1; }
elif [ -n "${KERNEL_URL:-}" ]; then
  echo "▶ Downloading vmlinux from KERNEL_URL → $DEST"
  curl -fsSL --retry 3 --retry-delay 2 --retry-connrefused -o "$TMP" "$KERNEL_URL" \
    || { echo "ERROR: KERNEL_URL download failed"; exit 1; }
  [ "$(stat -c%s "$TMP" 2>/dev/null || echo 0)" -gt 1000000 ] \
    || { echo "ERROR: downloaded kernel implausibly small (<1MB) — bad URL?"; exit 1; }
elif [ -r "$SRC" ]; then
  echo "▶ Using kernel $SRC (bzImage; CH-bootable; modules match $KVER)"
  cp "$SRC" "$TMP"
elif [ -n "$WANT_KVER" ]; then
  # The pinned guest kernel is not this host's own: take its bzImage from the
  # Ubuntu archive (the same package the two-arg mode uses).
  echo "▶ Downloading linux-image-unsigned-$KVER .deb (pinned guest kernel; this host runs $HOST_KVER)"
  DEBDIR=$(mktemp -d)
  ( cd "$DEBDIR" && apt-get download "linux-image-unsigned-$KVER" >/dev/null 2>&1 ) \
    && dpkg-deb -x "$DEBDIR"/linux-image-unsigned-*.deb "$DEBDIR/x" \
    && [ -s "$DEBDIR/x/boot/vmlinuz-$KVER" ] && cp "$DEBDIR/x/boot/vmlinuz-$KVER" "$TMP" \
    || { rm -rf "$DEBDIR"; echo "ERROR: pinned guest kernel $KVER is neither at $SRC nor downloadable as linux-image-unsigned-$KVER — ship it from the control plane (dist/vmlinux + dist/modules-$KVER.tar.zst)"; exit 1; }
  rm -rf "$DEBDIR"
else
  echo "ERROR: $SRC not readable and no KERNEL_URL set — cannot source a guest kernel"; exit 1
fi
# Optional pin: hard-fail on mismatch — never ship a kernel we didn't expect.
if [ -n "${PT_VMLINUX_SHA256:-}" ]; then
  got=$(sha256sum "$TMP" | awk '{print $1}')
  [ "$got" = "$PT_VMLINUX_SHA256" ] || { echo "ERROR: vmlinux sha256 $got != pinned $PT_VMLINUX_SHA256"; exit 1; }
  echo "✓ sha256 matches pin"
fi
# Hand Cloud Hypervisor an ELF vmlinux, not a bzImage. A bzImage makes the GUEST
# decompress 15 MB → 66 MB on its single vCPU at every boot; measured on us-east
# (5 boots each) that is 720 ms to guest-ready versus 552 ms for the identical
# kernel pre-decompressed here, once. Same kernel, same version, same modules.
# If decompression is not possible on this host the bzImage stays in place and
# everything works exactly as before, 168 ms slower.
# The new kernel is made COMPLETE beside $DEST first (same directory, so the
# final mv is one rename(2)): a VM start never reads a half-written kernel.
NEW="$TMP"; NEWBZ=""
if [ "$(head -c4 "$TMP" | od -An -tx1 | tr -d ' \n')" != "7f454c46" ]; then
  NEWBZ="$TMP.bz"
  cp -p "$TMP" "$NEWBZ"
  if pt_vmlinux_to_elf "$NEWBZ" "$TMP.elf" && \
     [ "$(pt_guest_kver "$TMP.elf" || echo x)" = "$(pt_guest_kver "$NEWBZ" || echo y)" ]; then
    NEW="$TMP.elf"
    echo "✓ decompressed to ELF vmlinux ($(stat -c%s "$NEWBZ") → $(stat -c%s "$NEW") bytes); bzImage kept at $DEST.bzimage"
  else
    rm -f "$TMP.elf"
    echo "WARNING: could not decompress the bzImage to an ELF vmlinux — booting the bzImage (guest decompresses each boot, ~170 ms slower)" >&2
  fi
fi
# Stage this guest kernel's modules into the canonical dir so the template
# builder never depends on the host still running it (see ensure_guest_modules).
# Derive the kver from the kernel ITSELF (as template-from-docker.sh does) — with
# KERNEL_URL the fetched kernel can differ from $(uname -r), so trusting uname -r
# here would stage the wrong modules. Done BEFORE the swap: a kernel whose
# module set cannot be staged never replaces the one in place.
VMKVER="$(pt_guest_kver "$NEW" || true)"
[ -n "$VMKVER" ] || VMKVER="$KVER"
if [ -n "$WANT_KVER" ] && [ "$VMKVER" != "$WANT_KVER" ]; then
  echo "ERROR: the kernel to stage reports $VMKVER but PT_GUEST_KVER pins $WANT_KVER" >&2
  exit 1
fi
ensure_guest_modules "$VMKVER" "$(dirname "$DEST")/modules"

if [ -n "${RESTAGE_OLD:-}" ]; then
  # Re-checked: the fetch and module staging above can take minutes.
  if swap_refused; then exit 1; fi
  backup_stale "$DEST" "$RESTAGE_OLD" link
  backup_stale "$DEST.bzimage" "$(pt_guest_kver "$DEST.bzimage" || echo unreadable)"
fi
mv -f "$NEW" "$DEST"
if [ -n "$NEWBZ" ]; then mv -f "$NEWBZ" "$DEST.bzimage"; fi
rm -f "$TMP"; trap - EXIT

ls -la "$DEST"
file "$DEST" 2>/dev/null || true
echo "✓ vmlinux ready at $DEST"
