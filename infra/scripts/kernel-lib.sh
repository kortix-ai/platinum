# Guest-kernel helpers shared by get-vmlinux.sh, build-guest-rootfs.sh and
# template-from-docker.sh. Source it: . "$(dirname "$0")/kernel-lib.sh"
#
# Two jobs, both about the image Cloud Hypervisor actually boots:
#
#   pt_guest_kver <image>   the kernel version the GUEST will report, for a
#                           bzImage or a decompressed ELF vmlinux.
#   pt_vmlinux_to_elf <src> <dst>
#                           decompress a bzImage to the ELF vmlinux CH can load
#                           directly.
#
# WHY the ELF form matters (measured on us-east, 2026-09-17, 5 boots each):
# with a bzImage the guest decompresses 15 MB → 66 MB on its single vCPU at
# EVERY boot; guest-ready went 720 ms → 552 ms with the byte-identical kernel
# pre-decompressed. It is the same kernel, the same modules and the same
# config — only the unpacking moved from every boot to staging time.
#
# WHY pt_guest_kver is not `file -b … | grep version`: that worked only for a
# bzImage ("… version 6.8.0-88-generic (buildd@…)"). On an ELF vmlinux `file`
# says "ELF 64-bit LSB executable, x86-64, version 1 (SYSV)" — the same grep
# then yields "1", and callers stage/verify modules for a kernel named "1"
# (build-guest-rootfs.sh then FATALs, or worse, silently matches nothing).

# Print the guest kernel version of <image>, or nothing.
pt_guest_kver() {
  local img="$1" v=""
  [ -r "$img" ] || return 1
  # bzImage: file reports "… version <kver> (builder@…)". On an ELF vmlinux the
  # same field is the ELF format's own "version 1 (SYSV)" — hence the plausibility
  # check BEFORE deciding whether a fallback is needed: a "1" is not an answer.
  v=$(file -b "$img" 2>/dev/null | grep -oE 'version [0-9][^ ]*' | head -1 | awk '{print $2}')
  pt__plausible_kver "$v" || v=""
  if [ -z "$v" ]; then
    # The kernel's own banner, "Linux version 6.8.0-88-generic (buildd@…) …",
    # is inside the image whatever its container format.
    v=$(LC_ALL=C grep -a -m1 -oE 'Linux version [0-9][^ ]*' "$img" 2>/dev/null | awk '{print $3}')
    pt__plausible_kver "$v" || return 1
  fi
  printf '%s\n' "$v"
}

# A kernel version starts with a digit and contains a dot. ELF's "version 1"
# does not — and a misread kver is worse than none: it stages the wrong modules.
pt__plausible_kver() {
  case "$1" in
    [0-9]*.[0-9]*) return 0 ;;
    *) return 1 ;;
  esac
}

# Decompress the kernel payload of <src> (a bzImage) into <dst> (ELF vmlinux).
# Returns non-zero and writes nothing on failure — callers keep the bzImage.
pt_vmlinux_to_elf() {
  local src="$1" dst="$2" tmp fmt off magic
  [ -r "$src" ] || return 1
  # Already an ELF: nothing to do.
  if [ "$(head -c4 "$src" | od -An -tx1 | tr -d ' \n')" = "7f454c46" ]; then
    [ "$src" = "$dst" ] || cp -p "$src" "$dst"
    return 0
  fi
  tmp="$dst.elf.$$"
  # The compressed vmlinux sits at an offset inside the bzImage, after the
  # real-mode setup code. Find each known payload magic and try it in turn —
  # the first one that decompresses to an ELF wins. (Same approach as the
  # kernel tree's scripts/extract-vmlinux, written here so a host needs no
  # linux-source package.)
  for fmt in gzip xz zstd lz4 bzip2 lzma; do
    case "$fmt" in
      gzip)  magic=$'\x1f\x8b\x08' ;;
      xz)    magic=$'\xfd\x37\x7a\x58\x5a\x00' ;;
      zstd)  magic=$'\x28\xb5\x2f\xfd' ;;
      lz4)   magic=$'\x02\x21\x4c\x18' ;;
      bzip2) magic=$'\x42\x5a\x68' ;;
      lzma)  magic=$'\x5d\x00\x00\x00' ;;
    esac
    command -v "$(pt__decomp_cmd "$fmt")" >/dev/null 2>&1 || continue
    for off in $(LC_ALL=C grep -abo -- "$magic" "$src" 2>/dev/null | cut -d: -f1 | head -8); do
      tail -c "+$((off + 1))" "$src" 2>/dev/null | $(pt__decomp_cmd "$fmt") $(pt__decomp_args "$fmt") > "$tmp" 2>/dev/null
      if [ -s "$tmp" ] && [ "$(head -c4 "$tmp" | od -An -tx1 | tr -d ' \n')" = "7f454c46" ]; then
        mv "$tmp" "$dst"; return 0
      fi
    done
  done
  rm -f "$tmp"
  return 1
}

pt__decomp_cmd() {
  case "$1" in
    gzip) echo gzip ;; xz) echo xz ;; zstd) echo zstd ;;
    lz4) echo lz4 ;; bzip2) echo bzip2 ;; lzma) echo xz ;;
  esac
}
pt__decomp_args() {
  case "$1" in
    gzip|bzip2) echo "-dc" ;;
    xz|lzma)    echo "-dc --single-stream" ;;
    zstd)       echo "-dc" ;;
    lz4)        echo "-dc" ;;
  esac
}
