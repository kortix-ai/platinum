#!/bin/bash
# A STAGED GUEST KERNEL THAT CAN NEVER PASS SELF-TEST IS REPLACED, NOT KEPT.
#
# Rig 2026-10-14: a host reinstalled from the control plane kept a vmlinux an
# older install had left behind. It reported 7.0.0-15; the host ran 7.0.0-29 and
# 7.0.0-15's modules were gone from the archive. get-vmlinux.sh printed
# "✓ vmlinux already present" and kept it, the host-agent self-test failed on
# the guest module set forever, and the remediation it printed — re-run
# get-vmlinux.sh — kept the same file again. The host sat in 'verifying'.
#
# Runs the real script against fake kernels in a temp dir (no root, no /boot,
# no apt). Linux only: the script uses GNU stat.
set -u
cd "$(dirname "$0")/.." || exit 1
fail=0
ok()  { echo "  ok   — $1"; }
bad() { echo "  FAIL — $1"; fail=1; }

if ! stat -c%s / >/dev/null 2>&1; then
  echo "  skip — needs GNU stat (Linux)"; echo "PASS get-vmlinux-stale (skipped)"; exit 0
fi

tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
SCRIPT="$PWD/scripts/get-vmlinux.sh"
MODS="vsock vmw_vsock_virtio_transport_common vmw_vsock_virtio_transport virtiofs"

# fake_kernel <path> <kver>: an ELF vmlinux (>1 MB) carrying the kernel banner.
fake_kernel() {
  { printf '\177ELF'; head -c 1100000 /dev/zero
    printf 'Linux version %s (buildd@test) #1 SMP\0' "$2"; } > "$1"
}
# stage_mods <_kernel dir> <kver>: a complete canonical module tree.
stage_mods() {
  local d="$1/modules/$2" m
  mkdir -p "$d/kernel/net"
  : > "$d/modules.dep"
  for m in $MODS; do : > "$d/kernel/net/$m.ko"; echo "kernel/net/$m.ko:" >> "$d/modules.dep"; done
}

# Each case gets a fresh _kernel dir, /boot dir and fake pgrep + systemctl on
# PATH. setup <name> [pgrep exit] [systemctl is-active exit]: 0 = VMs running /
# host-agent active.
setup() {
  K="$tmp/$1/_kernel"; B="$tmp/$1/boot"; BIN="$tmp/$1/bin"
  mkdir -p "$K" "$B" "$BIN"
  printf '#!/bin/sh\nexit %s\n' "${2:-1}" > "$BIN/pgrep"; chmod +x "$BIN/pgrep"
  printf '#!/bin/sh\nexit %s\n' "${3:-3}" > "$BIN/systemctl"; chmod +x "$BIN/systemctl"
}
run() { # run <host kver> [env...] — runs the script, output to $OUT, status to $RC
  local hk="$1"; shift
  OUT=$(env PATH="$BIN:$PATH" PT_BOOT_DIR="$B" PT_HOST_KVER="$hk" "$@" bash "$SCRIPT" "$K/vmlinux" 2>&1); RC=$?
}
kver_of() { . scripts/kernel-lib.sh; pt_guest_kver "$1"; }
backups() { ls "$K"/vmlinux.stale-* 2>/dev/null | wc -l | tr -d ' '; }

# 1. The rig case: stale 7.0.0-15 present, host runs 7.0.0-29 with its modules.
setup rig
fake_kernel "$K/vmlinux" 7.0.0-15-generic
fake_kernel "$B/vmlinuz-7.0.0-29-generic" 7.0.0-29-generic
stage_mods "$K" 7.0.0-29-generic
run 7.0.0-29-generic
[ "$RC" = 0 ] && ok "stale vmlinux: script succeeds" || bad "stale vmlinux: exit $RC
$OUT"
[ "$(kver_of "$K/vmlinux")" = 7.0.0-29-generic ] && ok "stale vmlinux re-staged as the host's 7.0.0-29" \
  || bad "staged kernel is $(kver_of "$K/vmlinux"), want 7.0.0-29-generic"
bk=$(ls "$K"/vmlinux.stale-7.0.0-15-generic-* 2>/dev/null | head -1)
[ -n "$bk" ] && [ "$(kver_of "$bk")" = 7.0.0-15-generic ] && ok "stale 7.0.0-15 kept as $(basename "$bk")" \
  || bad "no backup of the stale kernel: $(ls "$K")"

# 2. A healthy present kernel is kept, even when the host kernel has drifted.
setup keep
fake_kernel "$K/vmlinux" 6.8.0-88-generic
stage_mods "$K" 6.8.0-88-generic
fake_kernel "$B/vmlinuz-6.8.0-124-generic" 6.8.0-124-generic
run 6.8.0-124-generic
[ "$RC" = 0 ] && [ "$(kver_of "$K/vmlinux")" = 6.8.0-88-generic ] && [ "$(backups)" = 0 ] \
  && ok "a complete 6.8.0-88 guest kernel is kept on a drifted 6.8.0-124 host" \
  || bad "healthy kernel was not kept (rc=$RC, now $(kver_of "$K/vmlinux"), backups $(backups))
$OUT"

# 3. Stale, but the only replacement is the same kernel: fail loud, touch nothing.
setup same
fake_kernel "$K/vmlinux" 7.0.0-15-generic
fake_kernel "$B/vmlinuz-7.0.0-15-generic" 7.0.0-15-generic
run 7.0.0-15-generic
[ "$RC" != 0 ] && [ "$(kver_of "$K/vmlinux")" = 7.0.0-15-generic ] && [ "$(backups)" = 0 ] \
  && ok "no different replacement → fails loud and leaves the kernel alone" \
  || bad "same-kernel case: rc=$RC, now $(kver_of "$K/vmlinux"), backups $(backups)"

# 4. The replacement cannot be sourced: fail, and the stale kernel is still there.
setup nosrc
fake_kernel "$K/vmlinux" 7.0.0-15-generic
run 7.0.0-29-generic
[ "$RC" != 0 ] && [ -f "$K/vmlinux" ] && [ "$(kver_of "$K/vmlinux")" = 7.0.0-15-generic ] && [ "$(backups)" = 0 ] \
  && ok "unsourceable replacement → fails without moving the stale kernel away" \
  || bad "nosrc case: rc=$RC, files: $(ls "$K")"

# 5. Running VMs: refuse to swap, unless the operator says so.
setup busy 0
fake_kernel "$K/vmlinux" 7.0.0-15-generic
fake_kernel "$B/vmlinuz-7.0.0-29-generic" 7.0.0-29-generic
stage_mods "$K" 7.0.0-29-generic
run 7.0.0-29-generic
[ "$RC" != 0 ] && [ "$(kver_of "$K/vmlinux")" = 7.0.0-15-generic ] \
  && ok "VMs running → refuses to swap the guest kernel" || bad "busy case swapped the kernel (rc=$RC)"
run 7.0.0-29-generic PT_GUEST_KERNEL_RESTAGE=1
[ "$RC" = 0 ] && [ "$(kver_of "$K/vmlinux")" = 7.0.0-29-generic ] \
  && ok "PT_GUEST_KERNEL_RESTAGE=1 overrides the running-VM guard" || bad "override failed (rc=$RC)
$OUT"

# 6. A fleet pin wins over a present, otherwise healthy kernel.
setup pin
fake_kernel "$K/vmlinux" 6.8.0-88-generic
stage_mods "$K" 6.8.0-88-generic
fake_kernel "$B/vmlinuz-6.8.0-100-generic" 6.8.0-100-generic
stage_mods "$K" 6.8.0-100-generic
run 6.8.0-124-generic PT_GUEST_KVER=6.8.0-100-generic
[ "$RC" = 0 ] && [ "$(kver_of "$K/vmlinux")" = 6.8.0-100-generic ] && [ "$(backups)" = 1 ] \
  && ok "PT_GUEST_KVER=6.8.0-100 replaces a present 6.8.0-88 (backup kept)" \
  || bad "pin case: rc=$RC, now $(kver_of "$K/vmlinux"), backups $(backups)
$OUT"
run 6.8.0-124-generic PT_GUEST_KVER=6.8.0-100-generic
[ "$RC" = 0 ] && [ "$(backups)" = 1 ] && ok "a matching pin is a no-op on re-run" \
  || bad "re-run with a matching pin changed something (rc=$RC, backups $(backups))"

# 7. Idle but schedulable (host-agent up, no VM yet): still refused — the agent
#    can start a VM between the check and the swap.
setup sched 1 0
fake_kernel "$K/vmlinux" 7.0.0-15-generic
fake_kernel "$B/vmlinuz-7.0.0-29-generic" 7.0.0-29-generic
stage_mods "$K" 7.0.0-29-generic
run 7.0.0-29-generic
[ "$RC" != 0 ] && [ "$(kver_of "$K/vmlinux")" = 7.0.0-15-generic ] && [ "$(backups)" = 0 ] \
  && echo "$OUT" | grep -q 'platinum-host-agent is running' \
  && ok "host-agent active, no VMs → refuses to swap" || bad "schedulable host swapped (rc=$RC)
$OUT"
run 7.0.0-29-generic PT_GUEST_KERNEL_RESTAGE=1
[ "$RC" = 0 ] && [ "$(kver_of "$K/vmlinux")" = 7.0.0-29-generic ] \
  && ok "PT_GUEST_KERNEL_RESTAGE=1 overrides the schedulable-host guard" || bad "override failed (rc=$RC)
$OUT"

# 8. The swap is atomic: the old kernel is kept by hard link (same inode), the
#    new one renamed in, and no temp file is left beside it.
setup atomic
fake_kernel "$K/vmlinux" 7.0.0-15-generic
fake_kernel "$B/vmlinuz-7.0.0-29-generic" 7.0.0-29-generic
stage_mods "$K" 7.0.0-29-generic
old_ino=$(stat -c%i "$K/vmlinux")
run 7.0.0-29-generic
bk=$(ls "$K"/vmlinux.stale-7.0.0-15-generic-* 2>/dev/null | head -1)
[ "$RC" = 0 ] && [ -n "$bk" ] && [ "$(stat -c%i "$bk")" = "$old_ino" ] && [ "$(stat -c%i "$K/vmlinux")" != "$old_ino" ] \
  && ok "old kernel kept as the same inode; new kernel renamed in" || bad "atomic swap: rc=$RC, $(ls -i "$K")
$OUT"
ls "$K" | grep -q '\.tmp\.' && bad "temp file left behind: $(ls "$K")" || ok "no temp file left beside the kernel"
grep -q 'mv -f "$NEW" "$DEST"' "$SCRIPT" && ! grep -q 'mv "$TMP" "$DEST"' "$SCRIPT" \
  && ok "the swap is a single rename of a complete file" || bad "the swap is not a single rename"

# 9. A VM appears while the replacement is fetched: the re-check before the
#    rename refuses, and nothing has moved.
setup race
fake_kernel "$K/vmlinux" 7.0.0-15-generic
fake_kernel "$B/vmlinuz-7.0.0-29-generic" 7.0.0-29-generic
stage_mods "$K" 7.0.0-29-generic
cat > "$BIN/pgrep" <<EOS
#!/bin/sh
# idle on the first check, a VM running from then on (host-agent never up)
case "\$*" in *host-agent*) exit 1 ;; esac
[ -f "$BIN/seen" ] && exit 0
: > "$BIN/seen"; exit 1
EOS
chmod +x "$BIN/pgrep"
run 7.0.0-29-generic
[ "$RC" != 0 ] && [ "$(kver_of "$K/vmlinux")" = 7.0.0-15-generic ] && [ "$(backups)" = 0 ] \
  && ! ls "$K" | grep -q '\.tmp\.' \
  && echo "$OUT" | grep -q 'Re-staging the guest kernel' \
  && ok "VM started mid-restage → refused at the final check, kernel untouched" \
  || bad "race case: rc=$RC, now $(kver_of "$K/vmlinux"), files $(ls "$K")
$OUT"

# 10. A replacement whose modules cannot be staged never replaces the kernel.
setup nomods
fake_kernel "$K/vmlinux" 6.8.0-88-generic
stage_mods "$K" 6.8.0-88-generic
fake_kernel "$B/vmlinuz-6.8.0-100-generic" 6.8.0-100-generic
printf '#!/bin/sh\nexit 1\n' > "$BIN/apt-get"; chmod +x "$BIN/apt-get"
run 6.8.0-124-generic PT_GUEST_KVER=6.8.0-100-generic
[ "$RC" != 0 ] && [ "$(kver_of "$K/vmlinux")" = 6.8.0-88-generic ] && [ "$(backups)" = 0 ] \
  && ok "replacement without a module set → the staged kernel stays" \
  || bad "nomods case: rc=$RC, now $(kver_of "$K/vmlinux"), backups $(backups)
$OUT"

# 11. install.sh path (PT_GUEST_KERNEL_FILE = the CP's dist/vmlinux): a differing
#     staged kernel goes through the same guard, then is replaced and kept.
setup ship
fake_kernel "$K/vmlinux" 7.0.0-15-generic
fake_kernel "$tmp/ship/cp-vmlinux" 6.8.0-88-generic
stage_mods "$K" 6.8.0-88-generic
printf '#!/bin/sh\nexit 0\n' > "$BIN/pgrep"
run 7.0.0-29-generic PT_GUEST_KVER=6.8.0-88-generic PT_GUEST_KERNEL_FILE="$tmp/ship/cp-vmlinux"
[ "$RC" != 0 ] && [ "$(kver_of "$K/vmlinux")" = 7.0.0-15-generic ] \
  && ok "shipped kernel, VMs running → refused (the installer can no longer bypass the guard)" \
  || bad "ship+busy swapped the kernel (rc=$RC)
$OUT"
printf '#!/bin/sh\nexit 1\n' > "$BIN/pgrep"
run 7.0.0-29-generic PT_GUEST_KVER=6.8.0-88-generic PT_GUEST_KERNEL_FILE="$tmp/ship/cp-vmlinux"
[ "$RC" = 0 ] && cmp -s "$K/vmlinux" "$tmp/ship/cp-vmlinux" && [ "$(backups)" = 1 ] \
  && ok "shipped kernel on a quiescent host → installed, old one kept" \
  || bad "ship case: rc=$RC, now $(kver_of "$K/vmlinux"), backups $(backups)
$OUT"
run 7.0.0-29-generic PT_GUEST_KVER=6.8.0-88-generic PT_GUEST_KERNEL_FILE="$tmp/ship/cp-vmlinux"
[ "$RC" = 0 ] && [ "$(backups)" = 1 ] && ok "re-install with the same shipped kernel is a no-op" \
  || bad "re-install changed something (rc=$RC, backups $(backups))"
# Same version, different bytes (a rebuilt fleet kernel): replaced too.
fake_kernel "$tmp/ship/cp-vmlinux" 6.8.0-88-generic; printf 'rebuilt' >> "$tmp/ship/cp-vmlinux"
run 7.0.0-29-generic PT_GUEST_KVER=6.8.0-88-generic PT_GUEST_KERNEL_FILE="$tmp/ship/cp-vmlinux"
[ "$RC" = 0 ] && cmp -s "$K/vmlinux" "$tmp/ship/cp-vmlinux" && [ "$(backups)" = 2 ] \
  && ok "same kver, different shipped bytes → replaced through the guard" \
  || bad "rebuilt-kernel case: rc=$RC, backups $(backups)
$OUT"

[ $fail -eq 0 ] && echo "PASS get-vmlinux-stale" || echo "FAIL get-vmlinux-stale"
exit $fail
