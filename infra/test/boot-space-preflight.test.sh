#!/usr/bin/env bash
# boot-space-preflight.sh frees /boot ONLY from kernels that are neither running,
# nor the GRUB default, nor the fleet pin — and stops the install with a clear
# message when it cannot. dpkg/dpkg-query/df/uname/id/grub-editenv are stubbed
# over a fake package database so every branch runs without root or a real /boot.
set -u
cd "$(dirname "$0")/.." || exit 1
PASS=0; FAIL=0; pass() { echo "  PASS $1"; PASS=$((PASS+1)); }; fail() { echo "  FAIL $1"; FAIL=$((FAIL+1)); }
W=$(mktemp -d); trap 'rm -rf "$W"' EXIT
S="$W/state"; B="$W/bin"; mkdir -p "$S" "$B"

# ── stubs ────────────────────────────────────────────────────────────────────
# $S/pkgs: "<name> <status-abbrev>"; $S/size.<kver>: MB its /boot files take;
# $S/free: MB free; $S/required: packages something else depends on;
# $S/pending: dpkg --audit text; $S/need: MB `dpkg --configure -a` needs.
cat > "$B/dpkg-query" <<EOS
#!/usr/bin/env bash
S="$S"
EOS
cat >> "$B/dpkg-query" <<'EOS'
fmt=""; pats=()
for a in "$@"; do case "$a" in -W) ;; -f=*) fmt="${a#-f=}" ;; *) pats+=("$a") ;; esac; done
rc=1
for pat in "${pats[@]}"; do
  while read -r n st; do
    [ -n "$n" ] || continue
    case "$n" in $pat) ;; *) continue ;; esac
    rc=0
    case "$fmt" in '${Package} '*) echo "$n $st " ;; *) echo "$st " ;; esac
  done < "$S/pkgs"
done
exit $rc
EOS
cat > "$B/dpkg" <<EOS
#!/usr/bin/env bash
S="$S"
EOS
cat >> "$B/dpkg" <<'EOS'
echo "dpkg $*" >> "$S/dpkg.log"
case "$1" in
  --audit) cat "$S/pending" 2>/dev/null; exit 0 ;;
  --configure)
    if [ "$(cat "$S/free")" -ge "$(cat "$S/need" 2>/dev/null || echo 0)" ]; then : > "$S/pending"; exit 0; fi
    echo "mkinitramfs: No space left on device" >&2; exit 1 ;;
esac
dry=0; pkgs=()
for a in "$@"; do case "$a" in --dry-run) dry=1 ;; --force-hold|--purge) ;; *) pkgs+=("$a") ;; esac; done
for p in "${pkgs[@]}"; do grep -qx "$p" "$S/required" 2>/dev/null && { echo "dependency problems - not removing $p" >&2; exit 1; }; done
[ "$dry" = 1 ] && exit 0
for p in "${pkgs[@]}"; do
  grep -v "^$p " "$S/pkgs" > "$S/pkgs.new"; mv "$S/pkgs.new" "$S/pkgs"
  case "$p" in linux-image-*)
    k="${p#linux-image-}"; f=$(cat "$S/free"); echo $((f + $(cat "$S/size.$k" 2>/dev/null || echo 0))) > "$S/free" ;;
  esac
done
EOS
printf '#!/bin/sh\necho "Filesystem 1M-blocks Used Available Capacity Mounted"\necho "/dev/md0 469 0 $(cat %s/free) 0%% /boot"\n' "$S" > "$B/df"
printf '#!/bin/sh\ncat %s/running\n' "$S" > "$B/uname"
printf '#!/bin/sh\necho 0\n' > "$B/id"
printf '#!/bin/sh\ncat %s/grubenv 2>/dev/null\n' "$S" > "$B/grub-editenv"
chmod +x "$B"/*

# The rig: 6.8.0-139 running + GRUB-pinned, three spare 7.0.0 kernels (held), /boot
# full, an initramfs-tools configure pending that needs 120 MB.
setup() {
  rm -f "$S"/* 2>/dev/null
  : > "$S/pkgs"
  for k in 6.8.0-139-generic 7.0.0-15-generic 7.0.0-29-generic 7.0.0-38-generic; do
    printf 'linux-image-%s hi\nlinux-modules-%s hi\nlinux-modules-extra-%s hi\n' "$k" "$k" "$k" >> "$S/pkgs"
    echo 110 > "$S/size.$k"
  done
  echo "linux-main-modules-zfs-7.0.0-29-generic ii" >> "$S/pkgs"   # 7.0 split-out, depends on its image
  echo "linux-headers-7.0.0-15 ii" >> "$S/pkgs"                    # flavourless common headers: not this kernel's
  echo "linux-image-generic hi" >> "$S/pkgs"
  echo "initramfs-tools iF" >> "$S/pkgs"
  echo 0 > "$S/free"
  echo 6.8.0-139-generic > "$S/running"
  echo "The following packages are only half configured: initramfs-tools" > "$S/pending"
  echo 120 > "$S/need"
  printf 'GRUB_DEFAULT="Advanced options for Ubuntu>Ubuntu, with Linux 6.8.0-139-generic"\n' > "$S/grub"
}
run() { PATH="$B:$PATH" PT_BOOT_DIR=/boot PT_GRUB_DEFAULT_FILE="$S/grub" bash scripts/boot-space-preflight.sh > "$S/out" 2>&1; }
purged() { grep -c "^\[boot-preflight\] purging linux-" "$S/out" 2>/dev/null || true; }

# 1) the rig: frees the OLDEST spare kernels until 200 MB, configures dpkg, succeeds.
setup; run; rc=$?
[ "$rc" = 0 ] && pass "full /boot + pending initramfs → installer may continue" || fail "rc=$rc: $(cat "$S/out")"
grep -q "purging linux-image-7.0.0-15-generic" "$S/out" && grep -q "purging linux-modules-extra-7.0.0-29-generic" "$S/out" \
  && grep -q "purging linux-main-modules-zfs-7.0.0-29-generic" "$S/out" \
  && [ "$(purged)" = 7 ] && grep -q '^linux-image-7.0.0-38-generic ' "$S/pkgs" && grep -q '^linux-headers-7.0.0-15 ' "$S/pkgs" \
  && pass "…purged the two OLDEST spare kernels (enough) incl. split-out zfs modules, every package logged" || fail "wrong kernels purged: $(cat "$S/out")"
! grep -q "purging .*6.8.0-139" "$S/out" && grep -q '^linux-image-6.8.0-139-generic ' "$S/pkgs" \
  && pass "…never touched the running / GRUB-default kernel" || fail "running kernel touched"
grep -q -- "--configure -a" "$S/dpkg.log" && [ ! -s "$S/pending" ] && pass "…then dpkg --configure -a finished the pending work" || fail "dpkg not configured"

# 2) stop at the target: with 150 MB already free only ONE kernel (the oldest) goes.
setup; echo 150 > "$S/free"; : > "$S/pending"; run; rc=$?
[ "$rc" = 0 ] && [ "$(purged)" = 3 ] && grep -q "purging linux-image-7.0.0-15-generic" "$S/out" \
  && grep -q '^linux-image-7.0.0-29-generic ' "$S/pkgs" \
  && pass "removes oldest-first and stops once /boot has PT_BOOT_MIN_FREE_MB" || fail "rc=$rc purged=$(purged): $(cat "$S/out")"

# 3) the fleet pin is protected even when it is neither running nor GRUB default.
setup; PIN_KVER=7.0.0-15-generic PATH="$B:$PATH" PT_GRUB_DEFAULT_FILE="$S/grub" bash scripts/boot-space-preflight.sh > "$S/out" 2>&1
! grep -q "purging .*7.0.0-15" "$S/out" && grep -q '^linux-image-7.0.0-15-generic ' "$S/pkgs" \
  && pass "PIN_KVER (pin-host-kernel.sh's pinned kernel) is never removed" || fail "pinned kernel removed: $(cat "$S/out")"

# 4) a kernel something still depends on (linux-image-generic meta) is skipped, not half-removed.
setup; echo linux-image-7.0.0-15-generic > "$S/required"; run
grep -q "skip 7.0.0-15-generic" "$S/out" && grep -q '^linux-modules-7.0.0-15-generic ' "$S/pkgs" \
  && grep -q "purging linux-image-7.0.0-38-generic" "$S/out" \
  && pass "a depended-on kernel is skipped whole (dry-run first); the next one is used instead" || fail "depended-on kernel: $(cat "$S/out")"

# 5) GRUB_DEFAULT=saved resolves through grub-editenv (id form).
setup; echo 'GRUB_DEFAULT=saved' > "$S/grub"
echo 'saved_entry=gnulinux-advanced-abcd>gnulinux-7.0.0-29-generic-advanced-abcd' > "$S/grubenv"; run
grep -q "grub-default=7.0.0-29-generic" "$S/out" && ! grep -q "purging .*7.0.0-29" "$S/out" \
  && pass "GRUB_DEFAULT=saved → saved_entry kernel is protected" || fail "saved default: $(cat "$S/out")"

# 6) GRUB_DEFAULT=0 → the newest kernel boots by default, so it is protected.
setup; echo 'GRUB_DEFAULT=0' > "$S/grub"; run
grep -q "grub-default=7.0.0-38-generic" "$S/out" && ! grep -q "purging .*7.0.0-38" "$S/out" \
  && pass "GRUB_DEFAULT=0 → newest kernel is protected" || fail "default 0: $(cat "$S/out")"

# 7) an unresolvable GRUB default removes NOTHING and fails the install clearly.
setup; echo 'GRUB_DEFAULT="1>2"' > "$S/grub"; run; rc=$?
[ "$rc" = 20 ] && [ "$(purged)" = 0 ] && grep -q "FATAL" "$S/out" && grep -q "re-run the installer" "$S/out" \
  && pass "unresolvable GRUB default → nothing removed, actionable FATAL (exit 20)" || fail "rc=$rc: $(cat "$S/out")"

# 8) nothing removable and dpkg cannot finish → FATAL early, not a dpkg error mid-install.
setup; : > "$S/pkgs"; printf 'linux-image-6.8.0-139-generic ii\ninitramfs-tools iF\n' > "$S/pkgs"; run; rc=$?
[ "$rc" = 20 ] && grep -q "dpkg --configure -a still fails" "$S/out" \
  && pass "no safe candidates + wedged dpkg → FATAL exit 20 with the numbers" || fail "rc=$rc: $(cat "$S/out")"

# 9) a healthy host is a no-op: no dpkg mutation at all.
setup; echo 2000 > "$S/free"; : > "$S/pending"; : > "$S/dpkg.log"; run; rc=$?
[ "$rc" = 0 ] && ! grep -qE -- "--purge|--configure" "$S/dpkg.log" && grep -q "nothing to do" "$S/out" \
  && pass "healthy /boot + clean dpkg → read-only no-op" || fail "rc=$rc log=$(cat "$S/dpkg.log")"

# 10) dry-run reports, changes nothing.
setup; PT_BOOT_PREFLIGHT_DRY_RUN=1 PATH="$B:$PATH" PT_GRUB_DEFAULT_FILE="$S/grub" bash scripts/boot-space-preflight.sh > "$S/out" 2>&1; rc=$?
[ "$rc" = 0 ] && grep -q "DRY-RUN would purge kernel 7.0.0-15-generic" "$S/out" && ! grep -q -- " --purge\| --configure" <(grep -v dry-run "$S/dpkg.log") \
  && pass "PT_BOOT_PREFLIGHT_DRY_RUN=1 only reports" || fail "dry-run: rc=$rc $(cat "$S/out")"

# 11) installer opt-out.
setup; PT_BOOT_PREFLIGHT=0 PATH="$B:$PATH" bash scripts/boot-space-preflight.sh > "$S/out" 2>&1; rc=$?
[ "$rc" = 0 ] && [ ! -s "$S/dpkg.log" ] && pass "PT_BOOT_PREFLIGHT=0 skips" || fail "opt-out: rc=$rc"

echo; echo "  boot-space preflight: $PASS passed, $FAIL failed"; [ "$FAIL" -eq 0 ]
