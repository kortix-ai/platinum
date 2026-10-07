#!/usr/bin/env bash
# Stage, activate or roll back the Platinum guest kernel on a host.
#
#   install-guest-kernel.sh stage <source>   verify + stage the artifact
#   install-guest-kernel.sh activate         boot new guests with it
#   install-guest-kernel.sh rollback         boot new guests with the stock kernel
#   install-guest-kernel.sh status
#
# <source> is a directory or an https base URL holding build-guest-kernel.sh's
# output. Every file must match guest-kernel.lock, so a host only ever boots the
# exact bytes that were reviewed.
#
# Every template boots _kernel/vmlinux (templates.kernel_path), so `activate`
# switches all templates at their next cold boot, with no rebuild. A running or
# stopped VM resumes from its memory snapshot and keeps the kernel it booted
# with. The stock kernel is kept as vmlinux.stock; `rollback` restores it. Both
# switches are an atomic rename; Cloud Hypervisor reads the file only at boot.
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
KDIR=${PT_KERNEL_DIR:-/var/platinum/data/templates/_kernel}
LOCK=${GUEST_KERNEL_LOCK:-$HERE/guest-kernel.lock}
# shellcheck source=guest-kernel.lock
. "$LOCK"
STAGED="$KDIR/vmlinux-$GUEST_KVER"

sha_ok() { echo "$2  $1" | sha256sum -c --quiet - ; }

fetch() { # <source> <name> <dest>
  case "$1" in
    https://*) curl -fsSL --retry 3 -o "$3" "$1/$2" ;;
    *)         cp "$1/$2" "$3" ;;
  esac
}

case "${1:-}" in
stage)
  SRC=${2:?usage: stage <dir-or-https-base>}
  mkdir -p "$KDIR/modules"
  tmp=$(mktemp -d "$KDIR/.stage.XXXXXX"); trap 'rm -rf "$tmp"' EXIT
  fetch "$SRC" vmlinux "$tmp/vmlinux"
  fetch "$SRC" "modules-$GUEST_KVER.tar.zst" "$tmp/modules.tar.zst"
  sha_ok "$tmp/vmlinux" "$GUEST_VMLINUX_SHA256"
  sha_ok "$tmp/modules.tar.zst" "$GUEST_MODULES_SHA256"
  rm -rf "$tmp/mods" && mkdir "$tmp/mods"
  zstd -dc "$tmp/modules.tar.zst" | tar -C "$tmp/mods" -xf -
  # vsock + virtiofs must be built in: the in-VM agent's control channel.
  for m in vsock vmw_vsock_virtio_transport virtiofs; do
    grep -Eq "(^|/)$m\.ko$" "$tmp/mods/modules.builtin" \
      || { echo "ERROR: $m is not built into $GUEST_KVER" >&2; exit 1; }
  done
  rm -rf "$KDIR/modules/$GUEST_KVER"
  mv "$tmp/mods" "$KDIR/modules/$GUEST_KVER"
  # The durable module bundle guestkmod.go heals from.
  mv -f "$tmp/modules.tar.zst" "$KDIR/modules-$GUEST_KVER.tar.zst"
  mv -f "$tmp/vmlinux" "$STAGED"
  echo "✓ staged $GUEST_KVER at $STAGED"
  ;;
activate)
  [ -f "$STAGED" ] || { echo "ERROR: $GUEST_KVER is not staged (run: stage <source>)" >&2; exit 1; }
  sha_ok "$STAGED" "$GUEST_VMLINUX_SHA256"
  # Keep the kernel being replaced exactly once: the rollback target.
  [ -f "$KDIR/vmlinux.stock" ] || cp -p "$KDIR/vmlinux" "$KDIR/vmlinux.stock"
  cp -p "$STAGED" "$KDIR/vmlinux.new" && mv -f "$KDIR/vmlinux.new" "$KDIR/vmlinux"
  echo "✓ new guests boot $GUEST_KVER"
  ;;
rollback)
  [ -f "$KDIR/vmlinux.stock" ] || { echo "ERROR: no vmlinux.stock to roll back to" >&2; exit 1; }
  cp -p "$KDIR/vmlinux.stock" "$KDIR/vmlinux.new" && mv -f "$KDIR/vmlinux.new" "$KDIR/vmlinux"
  echo "✓ new guests boot the stock kernel again"
  ;;
status)
  if cmp -s "$KDIR/vmlinux" "$STAGED" 2>/dev/null; then echo "active: $GUEST_KVER (platinum)"
  else echo "active: stock (staged: $([ -f "$STAGED" ] && echo "$GUEST_KVER" || echo none))"; fi
  ;;
*)
  sed -n '2,18p' "$0"; exit 2 ;;
esac
