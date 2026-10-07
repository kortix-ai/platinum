#!/usr/bin/env bash
# install-guest-kernel.sh: stage verifies every byte against the lock, activate
# swaps _kernel/vmlinux and keeps the stock kernel, rollback restores it, and a
# tampered or incomplete artifact never reaches a host.
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
SCRIPT="$ROOT/infra/kernel/install-guest-kernel.sh"
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
pass() { echo "  PASS $*"; }
fail() { echo "  FAIL $*"; exit 1; }

KVER=6.8.12-88-platinum
art="$T/artifact"; mkdir -p "$art" "$T/mods"
printf 'platinum-vmlinux' > "$art/vmlinux"
printf 'kernel/net/vmw_vsock/vsock.ko\nkernel/net/vmw_vsock/vmw_vsock_virtio_transport.ko\nkernel/fs/fuse/virtiofs.ko\n' > "$T/mods/modules.builtin"
tar -C "$T/mods" -cf - . | zstd -q -o "$art/modules-$KVER.tar.zst"
lock() { cat > "$T/lock" <<L
GUEST_KVER=$KVER
GUEST_VMLINUX_SHA256=$1
GUEST_MODULES_SHA256=$2
L
}
lock "$(sha256sum "$art/vmlinux" | cut -d' ' -f1)" "$(sha256sum "$art/modules-$KVER.tar.zst" | cut -d' ' -f1)"
export GUEST_KERNEL_LOCK="$T/lock" PT_KERNEL_DIR="$T/_kernel"
mkdir -p "$PT_KERNEL_DIR"; printf 'stock-vmlinux' > "$PT_KERNEL_DIR/vmlinux"

bash "$SCRIPT" status | grep -q "active: stock (staged: none)" && pass "status before staging" || fail "status before staging"
bash "$SCRIPT" stage "$art" >/dev/null
[ -f "$PT_KERNEL_DIR/vmlinux-$KVER" ] && [ -f "$PT_KERNEL_DIR/modules/$KVER/modules.builtin" ] \
  && [ -f "$PT_KERNEL_DIR/modules-$KVER.tar.zst" ] && pass "stage writes vmlinux, modules dir and bundle" || fail "stage outputs"
[ "$(cat "$PT_KERNEL_DIR/vmlinux")" = stock-vmlinux ] && pass "stage alone changes nothing a guest boots" || fail "stage switched the kernel"
bash "$SCRIPT" activate >/dev/null
[ "$(cat "$PT_KERNEL_DIR/vmlinux")" = platinum-vmlinux ] && [ "$(cat "$PT_KERNEL_DIR/vmlinux.stock")" = stock-vmlinux ] \
  && pass "activate switches vmlinux and keeps vmlinux.stock" || fail "activate"
bash "$SCRIPT" activate >/dev/null
[ "$(cat "$PT_KERNEL_DIR/vmlinux.stock")" = stock-vmlinux ] && pass "a second activate keeps the original stock kernel" || fail "re-activate overwrote vmlinux.stock"
bash "$SCRIPT" status | grep -q "active: $KVER" && pass "status after activate" || fail "status after activate"
bash "$SCRIPT" rollback >/dev/null
[ "$(cat "$PT_KERNEL_DIR/vmlinux")" = stock-vmlinux ] && pass "rollback restores the stock kernel" || fail "rollback"

printf 'tampered' > "$art/vmlinux"
if bash "$SCRIPT" stage "$art" >/dev/null 2>&1; then fail "a tampered vmlinux was staged"; else pass "a vmlinux that does not match the lock is refused"; fi

printf 'platinum-vmlinux' > "$art/vmlinux"
: > "$T/mods/modules.builtin"; tar -C "$T/mods" -cf - . | zstd -q -f -o "$art/modules-$KVER.tar.zst"
lock "$(sha256sum "$art/vmlinux" | cut -d' ' -f1)" "$(sha256sum "$art/modules-$KVER.tar.zst" | cut -d' ' -f1)"
if bash "$SCRIPT" stage "$art" >/dev/null 2>&1; then fail "a kernel without built-in vsock was staged"; else pass "a kernel without built-in vsock/virtiofs is refused"; fi
echo "PASS guest-kernel-install"
