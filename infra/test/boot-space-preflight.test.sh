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
# $S/pending: dpkg --audit text; $S/need: MB `dpkg --configure -a` needs;
# $S/conferr: if set, `dpkg --configure -a` fails with this (non-space) error.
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
    if [ -s "$S/conferr" ]; then cat "$S/conferr" >&2; exit 2; fi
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
printf '#!/bin/sh\necho "apt-get $*" >> %s/apt.log\ncase "$*" in *--fix-broken*) [ -f %s/aptfixes ] && : > %s/conferr ;; esac\nexit 0\n' "$S" "$S" "$S" > "$B/apt-get"
chmod +x "$B"/*

# The rig: 6.8.0-139 running + GRUB-pinned, three spare 7.0.0 kernels (held), /boot
# full, an initramfs-tools configure pending that needs 120 MB.
setup() {
  rm -rf "$S"/* 2>/dev/null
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
run() { PATH="$B:$PATH" PT_BOOT_DIR=/boot PT_GRUB_DEFAULT_FILE="$S/grub" PT_GRUB_CFG="$S/grub.cfg" bash scripts/boot-space-preflight.sh > "$S/out" 2>&1; }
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

# 12) a trailing comment after the quoted value is not part of the kernel version
#     (it used to yield GRUB_KVER='7.0.0-29-generic" # pinned' → the real default purged).
setup; printf 'GRUB_DEFAULT="Advanced options for Ubuntu>Ubuntu, with Linux 7.0.0-29-generic" # pinned\n' > "$S/grub"; run
grep -q "grub-default=7.0.0-29-generic " "$S/out" && ! grep -q "purging .*7.0.0-29" "$S/out" && grep -q '^linux-image-7.0.0-29-generic ' "$S/pkgs" \
  && pass "GRUB_DEFAULT=\"…\" # comment → the named default is protected" || fail "comment: $(cat "$S/out")"

# 13) `export GRUB_DEFAULT='…'` (single-quoted) is parsed too.
setup; printf "export GRUB_DEFAULT='Advanced options for Ubuntu>Ubuntu, with Linux 7.0.0-15-generic'\n" > "$S/grub"; run
grep -q "grub-default=7.0.0-15-generic " "$S/out" && ! grep -q "purging .*7.0.0-15" "$S/out" \
  && pass "export GRUB_DEFAULT='…' → the named default is protected" || fail "export: $(cat "$S/out")"

# 14) a /etc/default/grub.d/*.cfg drop-in overrides the main file (unquoted, commented).
setup; mkdir -p "$S/grub.d"; printf 'GRUB_DEFAULT=gnulinux-advanced-ab>gnulinux-7.0.0-15-generic-advanced-ab # d\n' > "$S/grub.d/50-pin.cfg"; run
grep -q "grub-default=7.0.0-15-generic " "$S/out" && ! grep -q "purging .*7.0.0-15" "$S/out" \
  && pass "grub.d drop-in GRUB_DEFAULT wins over /etc/default/grub" || fail "drop-in: $(cat "$S/out")"

# 15) a default naming a kernel that is NOT installed is unresolved → nothing removed.
setup; printf 'GRUB_DEFAULT="Advanced options for Ubuntu>Ubuntu, with Linux 7.0.0-99-generic"\n' > "$S/grub"; run; rc=$?
[ "$rc" = 20 ] && [ "$(purged)" = 0 ] && grep -q "7.0.0-99-generic, which is not an installed kernel" "$S/out" \
  && pass "GRUB default not an installed kernel → unresolved, nothing removed, says why" || fail "rc=$rc: $(cat "$S/out")"

# 16) a malformed version (garbage after it) is unresolved → nothing removed.
setup; printf 'GRUB_DEFAULT="Advanced options for Ubuntu>Ubuntu, with Linux 7.0.0-29-generic-old"\n' > "$S/grub"; run; rc=$?
[ "$rc" = 20 ] && [ "$(purged)" = 0 ] && grep -q 'resolves to "7.0.0-29-generic-old", not a kernel version' "$S/out" \
  && pass "malformed GRUB default version → unresolved, nothing removed" || fail "rc=$rc: $(cat "$S/out")"

# grub.cfg as update-grub writes it with a separate /boot: top "Ubuntu" entry boots
# the newest kernel (7.0.0-29 here — 7.0.0-38 was installed after the last update-grub).
grubcfg() {
  cat > "$S/grub.cfg" <<'CFG'
menuentry 'Ubuntu' --class ubuntu --class gnu-linux --class gnu --class os $menuentry_id_option 'gnulinux-simple-1234-abcd' {
	recordfail
	linux	/vmlinuz-7.0.0-29-generic root=/dev/md1 ro  quiet splash $vt_handoff
	initrd	/initrd.img-7.0.0-29-generic
}
submenu 'Advanced options for Ubuntu' $menuentry_id_option 'gnulinux-advanced-1234-abcd' {
	menuentry 'Ubuntu, with Linux 7.0.0-29-generic' --class ubuntu $menuentry_id_option 'gnulinux-7.0.0-29-generic-advanced-1234-abcd' {
		linux	/vmlinuz-7.0.0-29-generic root=/dev/md1 ro  quiet splash $vt_handoff
	}
	menuentry 'Ubuntu, with Linux 6.8.0-139-generic' --class ubuntu $menuentry_id_option 'gnulinux-6.8.0-139-generic-advanced-1234-abcd' {
		linux	/vmlinuz-6.8.0-139-generic root=/dev/md1 ro  quiet splash $vt_handoff
	}
}
CFG
}

# 17) saved_entry=gnulinux-simple-<uuid> → the kernel grub.cfg's simple entry boots.
setup; grubcfg; echo 'GRUB_DEFAULT=saved' > "$S/grub"; echo 'saved_entry=gnulinux-simple-1234-abcd' > "$S/grubenv"; run
grep -q "grub-default=7.0.0-29-generic " "$S/out" && ! grep -q "purging .*7.0.0-29" "$S/out" && grep -q "purging linux-image-7.0.0-15-generic" "$S/out" \
  && pass "saved_entry=gnulinux-simple-<uuid> → resolved via grub.cfg, that kernel protected" || fail "simple id: $(cat "$S/out")"

# 18) saved_entry=Ubuntu (title form of the same entry) → same.
setup; grubcfg; echo 'GRUB_DEFAULT=saved' > "$S/grub"; echo 'saved_entry=Ubuntu' > "$S/grubenv"; run
grep -q "grub-default=7.0.0-29-generic " "$S/out" && ! grep -q "purging .*7.0.0-29" "$S/out" \
  && pass "saved_entry=Ubuntu → resolved via grub.cfg, that kernel protected" || fail "simple title: $(cat "$S/out")"

# 19) the same without a readable grub.cfg → refuse, and say exactly why.
setup; echo 'GRUB_DEFAULT=saved' > "$S/grub"; echo 'saved_entry=gnulinux-simple-1234-abcd' > "$S/grubenv"; run; rc=$?
[ "$rc" = 20 ] && [ "$(purged)" = 0 ] && grep -q 'saved_entry="gnulinux-simple-1234-abcd" names no kernel version and .*grub.cfg is not readable' "$S/out" \
  && pass "gnulinux-simple without grub.cfg → nothing removed, message names the reason" || fail "rc=$rc: $(cat "$S/out")"

# 20) dpkg --configure -a failing for a NON-space reason (lock held) purges nothing
#     beyond the normal oldest-first target and stops with dpkg's error (exit 21).
setup; echo "dpkg: error: dpkg frontend lock was locked by another process with pid 4242" > "$S/conferr"; run; rc=$?
[ "$rc" = 21 ] && [ "$(purged)" = 7 ] && grep -q '^linux-image-7.0.0-38-generic ' "$S/pkgs" && grep -q "other than /boot space" "$S/out" \
  && grep -q "frontend lock was locked" "$S/out" && ! grep -q "removing the remaining candidates" "$S/out" \
  && pass "configure fails on a held lock → no 'purge everything', exit 21 with dpkg's error" || fail "rc=$rc purged=$(purged): $(cat "$S/out")"

# 21) …while an out-of-space configure failure still purges the rest and retries.
setup; echo 300 > "$S/need"; run; rc=$?
[ "$rc" = 0 ] && grep -q "ran out of space — removing the remaining candidates" "$S/out" && grep -q "purging linux-image-7.0.0-38-generic" "$S/out" \
  && ! grep -q "purging .*6.8.0-139" "$S/out" \
  && pass "configure fails with ENOSPC → remaining candidates purged, retry succeeds" || fail "rc=$rc: $(cat "$S/out")"

# a package whose dependency was never installed: apt adds it, nothing is removed.
broken() { setup; echo 300 > "$S/free"; echo "dpkg: dependency problems prevent configuration of linux-modules-extra-6.8.0-88-generic: depends on wireless-regdb" > "$S/conferr"; }
broken; : > "$S/aptfixes"; run; rc=$?
[ $rc = 0 ] && grep -q -- "--fix-broken --ignore-hold --no-remove" "$S/apt.log" && [ "$(purged)" = 0 ] && pass "a missing dependency is installed, no kernel is purged" || fail "missing dependency: rc=$rc $(cat "$S/out")"
broken; run; rc=$?
[ $rc = 21 ] && [ "$(purged)" = 0 ] && pass "a dependency apt cannot add still stops the install" || fail "unfixable dependency: rc=$rc"

echo; echo "  boot-space preflight: $PASS passed, $FAIL failed"; [ "$FAIL" -eq 0 ]
