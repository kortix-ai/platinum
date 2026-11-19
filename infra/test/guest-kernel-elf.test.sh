#!/bin/bash
# THE GUEST KERNEL IS STAGED DECOMPRESSED, AND ITS VERSION IS READ FROM THE IMAGE
# ITSELF — NEVER FROM `file`'s ELF FORMAT VERSION.
#
# A bzImage makes the guest decompress ~15 MB → ~66 MB on its single vCPU at
# EVERY boot. Measured on us-east 2026-09-17 (5 boots each, same kernel):
# guest-ready 720 ms as a bzImage, 552 ms as a pre-decompressed ELF. So
# get-vmlinux.sh stages the ELF form.
#
# That change has one trap, and this guard exists for it: `file -b` on a bzImage
# says "… version 6.8.0-88-generic …", but on an ELF vmlinux it says "ELF 64-bit
# LSB executable, x86-64, version 1 (SYSV)". The old one-line reader
# (grep -oE 'version [^ ]+') therefore returned "1" — silently staging and
# verifying guest modules for a kernel named "1". Every reader must go through
# pt_guest_kver, which refuses an implausible version and falls back to the
# kernel's own "Linux version …" banner inside the image.
set -u
cd "$(dirname "$0")/.."
fail=0
. scripts/kernel-lib.sh

ok()   { echo "  ok   — $1"; }
bad()  { echo "  FAIL — $1"; fail=1; }

# 1. No script may still read the kernel version with the naive grep.
# kernel-lib.sh itself is the one legitimate caller of `file`: it validates the
# token immediately and falls back to the banner. Every OTHER script must go
# through it rather than re-deriving the version.
naive=$(grep -rn "file -b .*grep -oE 'version" scripts/*.sh 2>/dev/null | grep -v '^scripts/kernel-lib.sh:' || true)
[ -z "$naive" ] && ok "no script reads the kernel version with the naive file/grep" \
  || bad "naive kernel-version read still present:
$naive"

# 2. Every script that needs a guest kver sources the shared helper.
for s in get-vmlinux.sh build-guest-rootfs.sh template-from-docker.sh; do
  if grep -q 'pt_guest_kver' "scripts/$s"; then
    grep -q 'kernel-lib.sh' "scripts/$s" && ok "$s sources kernel-lib.sh" \
      || bad "$s calls pt_guest_kver without sourcing kernel-lib.sh"
  fi
done

# 2b. The roll reaches the guest kernel through sudo. It runs as the deploy user,
#     and on a host whose /var/platinum is 0750 an unprivileged [ -f ] is false,
#     so the bzImage-to-ELF conversion silently never ran (prod 2026-10-28: 3 of 5
#     hosts still booted the bzImage, ~270 ms more per cold boot).
if grep -nE '\[ +-[fe] +/var/platinum/data/templates/_kernel' deploy-hosts.sh >/dev/null; then
  bad "deploy-hosts.sh tests the guest kernel path without sudo:
$(grep -nE '\[ +-[fe] +/var/platinum/data/templates/_kernel' deploy-hosts.sh)"
else
  grep -q 'sudo test -f /var/platinum/data/templates/_kernel/vmlinux' deploy-hosts.sh \
    && ok "deploy-hosts.sh checks the guest kernel with sudo test" \
    || bad "deploy-hosts.sh no longer checks the guest kernel with sudo test"
fi

# 3. The reader accepts a bzImage-style version, accepts a banner-only ELF, and
#    refuses ELF's "version 1".
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
printf '\177ELF' > "$tmp/elf"
head -c 2000 /dev/zero >> "$tmp/elf"
printf 'Linux version 6.8.0-88-generic (buildd@lcy02) #89-Ubuntu SMP\0' >> "$tmp/elf"
got=$(pt_guest_kver "$tmp/elf" || echo "")
[ "$got" = "6.8.0-88-generic" ] && ok "ELF vmlinux → 6.8.0-88-generic (banner, not \"1\")" \
  || bad "ELF vmlinux → '$got', want 6.8.0-88-generic"

printf '\177ELF' > "$tmp/nobanner"; head -c 4096 /dev/zero >> "$tmp/nobanner"
if pt_guest_kver "$tmp/nobanner" >/dev/null 2>&1; then
  bad "an image with no banner returned a version instead of failing"
else
  ok "an image with no banner is refused, not guessed"
fi

for bogus in 1 "" "(SYSV)"; do
  if pt__plausible_kver "$bogus"; then bad "plausible_kver accepted '$bogus'"; fi
done
ok "ELF's \"version 1\" is rejected as a kernel version"

# 4. get-vmlinux.sh's default path must hand CH an ELF (or say why it could not).
grep -q 'pt_vmlinux_to_elf' scripts/get-vmlinux.sh \
  && ok "get-vmlinux.sh decompresses the staged kernel" \
  || bad "get-vmlinux.sh no longer decompresses the staged kernel — every boot pays for it"

# 5. A real bzImage, if this machine has one, round-trips to an ELF with the
#    same version. Skipped where /boot has no kernel (CI containers, macOS).
src=$(ls -1 /boot/vmlinuz-* 2>/dev/null | head -1 || true)
if [ -n "$src" ] && [ -r "$src" ]; then
  if pt_vmlinux_to_elf "$src" "$tmp/out" 2>/dev/null; then
    [ "$(head -c4 "$tmp/out" | od -An -tx1 | tr -d ' \n')" = "7f454c46" ] \
      && ok "$(basename "$src") decompressed to an ELF vmlinux" \
      || bad "decompressed output of $src is not an ELF"
    [ "$(pt_guest_kver "$tmp/out")" = "$(pt_guest_kver "$src")" ] \
      && ok "decompressed kernel reports the same version as the bzImage" \
      || bad "version drifted: bzImage $(pt_guest_kver "$src"), ELF $(pt_guest_kver "$tmp/out")"
  else
    echo "  skip — $src could not be decompressed here (no matching decompressor?)"
  fi
else
  echo "  skip — no /boot/vmlinuz-* on this machine"
fi

[ $fail -eq 0 ] && echo "PASS guest-kernel-elf" || echo "FAIL guest-kernel-elf"
exit $fail
