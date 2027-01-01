#!/usr/bin/env bash
# Prepares a GPU host for passthrough: the next boot binds every discrete GPU
# (and its companion functions on the same PCI slot, e.g. its HDMI audio) to
# vfio-pci instead of a host driver, which is what host-agent hands to sandboxes.
#
#   bash infra/scripts/prep-gpu-vfio.sh      (run by /install.sh --gpu, as root)
#
# Writes, each run in full (idempotent):
#   /etc/modprobe.d/platinum-vfio.conf             options vfio-pci ids=<vendor:device,...>
#   /etc/modprobe.d/platinum-vfio-blacklist.conf   GPU drivers blacklisted; vfio-pci loads before any of them
#   /etc/modules-load.d/platinum-vfio.conf         vfio, vfio_iommu_type1, vfio_pci for the booted system
#   /etc/initramfs-tools/modules                   the same three modules, appended once
#   /etc/initramfs-tools/hooks/platinum-vfio       puts the vfio modules in the initramfs
#   /etc/initramfs-tools/scripts/init-top/platinum-vfio
#                                                  loads vfio-pci before init-top/udev's coldplug,
#                                                  so it claims the GPUs before nouveau, snd_hda_intel,
#                                                  xhci_pci or i2c_nvidia_gpu can
# then rebuilds the initramfs of the kernel the host boots next (the one
# pin-host-kernel.sh pinned in GRUB_DEFAULT, not merely the newest installed)
# and of the running kernel, unpacks each image and checks it carries the
# vfio-pci module and byte for byte the files above.
# The reboot that ends the install turns it on; 01-bootstrap.sh's GRUB line
# turns the IOMMU on.
#
# Only NVIDIA display-class devices (class 0x03*, vendor 0x10de) are taken.
# BMC and onboard display adapters (ASPEED, Matrox, Intel integrated, ...) are
# other vendors and never touched, so the console keeps working. A companion is
# bound only if it is NVIDIA, on the GPU's own slot, and of a GPU companion
# class (audio, USB, UCSI, SMBus): never a NIC, disk controller or bridge.
# vfio-pci ids= matches by vendor:device across the whole host, so any device
# left out that shares an id with a bound one stops the run.
#
# Exits non-zero, writing nothing, when it finds no GPU, when the firmware has the
# IOMMU off, when (IOMMU already on) no GPU would pass host-agent's checks, when
# another /etc/modprobe.d file sets vfio-pci options, or when the initramfs could
# not be built and checked, so `--gpu` cannot quietly enroll a host with no
# usable GPU.
#
# Test knobs: PT_GPU_SYSFS (sysfs root, default /sys), PT_GPU_ROOT (where /etc,
# /boot and /lib/modules are, default /; any other root skips the initramfs
# rebuild unless PT_GPU_UPDATE_INITRAMFS is set), PT_GPU_UPDATE_INITRAMFS,
# PT_GPU_LSINITRAMFS and PT_GPU_UNMKINITRAMFS (the commands),
# PT_GPU_RUNNING_KVER (default uname -r), and PT_DRY_RUN=1 (print the files,
# write nothing). PT_GPU_KVER names the kernel to build for instead of the
# pinned one.
set -euo pipefail

SYSFS="${PT_GPU_SYSFS:-/sys}"
ROOT="${PT_GPU_ROOT:-/}"
RP="${ROOT%/}"   # for joining paths: "" when ROOT is /
DRY_RUN="${PT_DRY_RUN:-0}"
UPDATE_INITRAMFS="${PT_GPU_UPDATE_INITRAMFS:-update-initramfs}"
LSINITRAMFS="${PT_GPU_LSINITRAMFS:-lsinitramfs}"
UNMKINITRAMFS="${PT_GPU_UNMKINITRAMFS:-unmkinitramfs}"
GPU_VENDOR=0x10de
MARK="written by infra/scripts/prep-gpu-vfio.sh"

log()  { echo "[gpu-prep] $*"; }
warn() { echo "[gpu-prep] WARN $*" >&2; }
die()  { echo "[gpu-prep] FATAL $*" >&2; exit 1; }

read_attr() { cat "$1" 2>/dev/null || true; }
link_base() { local l; l=$(readlink "$1" 2>/dev/null) || return 0; basename "$l"; }
group_of()  { link_base "$SYSFS/bus/pci/devices/$1/iommu_group"; }
driver_of() { link_base "$SYSFS/bus/pci/devices/$1/driver"; }
class_of()  { read_attr "$SYSFS/bus/pci/devices/$1/class"; }
id_of()     { local d="$SYSFS/bus/pci/devices/$1"; echo "$(read_attr "$d/vendor" | sed 's/^0x//'):$(read_attr "$d/device" | sed 's/^0x//')"; }
is_selected() { case " ${selected[*]} " in *" $1 "*) return 0 ;; *) return 1 ;; esac; }
# Functions a GPU carries on its slot: HD audio, USB-C (xHCI), UCSI, SMBus.
companion_class() { case "$1" in 0x0403*|0x0c03*|0x0c05*|0x0c80*) return 0 ;; *) return 1 ;; esac; }

[ -d "$SYSFS/bus/pci/devices" ] || die "no $SYSFS/bus/pci/devices: not a PCI host?"

# 1. Discrete GPUs.
gpus=()
for dev in "$SYSFS"/bus/pci/devices/*; do
  [ -e "$dev" ] || continue
  class=$(read_attr "$dev/class")
  vendor=$(read_attr "$dev/vendor")
  case "$class" in 0x03*) ;; *) continue ;; esac
  if [ "$vendor" != "$GPU_VENDOR" ]; then
    log "skip $(basename "$dev") ($vendor display adapter, not an NVIDIA GPU: left to the host)"
    continue
  fi
  gpus+=("$(basename "$dev")")
done
[ "${#gpus[@]}" -gt 0 ] || die "no NVIDIA GPU (PCI class 0x03, vendor $GPU_VENDOR) on this host: drop --gpu, or check the card is seated and visible in lspci"

# 2. Each GPU plus its NVIDIA companion functions on its own slot (0000:bb:dd.*).
#    When the IOMMU is already on, a function in another group is not needed for
#    the GPU and is left alone.
selected=()
iommu_on=0
[ -n "$(ls -A "$SYSFS/kernel/iommu_groups" 2>/dev/null)" ] && iommu_on=1
for gpu in "${gpus[@]}"; do
  group=$(group_of "$gpu")
  selected+=("$gpu")
  log "GPU $gpu $(id_of "$gpu") iommu_group=${group:-none}"
  for fn in "$SYSFS"/bus/pci/devices/"${gpu%.*}".*; do
    f=$(basename "$fn")
    [ "$f" != "$gpu" ] || continue
    [ "$(read_attr "$fn/vendor")" = "$GPU_VENDOR" ] || { log "  skip $f (same slot, not NVIDIA)"; continue; }
    fclass=$(class_of "$f")
    companion_class "$fclass" || { log "  skip $f (same slot, class $fclass is not a GPU companion: never a NIC, storage or bridge)"; continue; }
    if [ "$iommu_on" = 1 ] && [ "$(group_of "$f")" != "$group" ]; then
      log "  skip $f (same slot, other iommu_group $(group_of "$f"))"; continue
    fi
    selected+=("$f")
    log "  companion $f $(id_of "$f") class=$fclass"
  done
done

ids=$(for s in "${selected[@]}"; do id_of "$s"; done | sort -u | paste -sd, -)

# 3. vfio-pci ids= binds every device with a listed vendor:device, not only the
#    selected ones: one left out that shares an id would be taken from the host.
for dev in "$SYSFS"/bus/pci/devices/*; do
  [ -e "$dev" ] || continue
  b=$(basename "$dev")
  is_selected "$b" && continue
  id=$(id_of "$b")
  case ",$ids," in *",$id,"*) ;; *) continue ;; esac
  for s in "${selected[@]}"; do
    if [ "$(id_of "$s")" = "$id" ]; then
      die "$b ($id, class $(class_of "$b")) is not bound here but shares its vendor:device with $s, which is: vfio-pci ids=$id would take $b from the host too. Bind it on purpose (move it next to a GPU) or take the GPU out of this host"
    fi
  done
done

# 4. With the IOMMU on, predict what host-agent will offer (hosts/host-agent gpu.go):
#    a GPU is left out when its group holds another GPU (it excludes both, even
#    for one multi-GPU sandbox), when a group member that is neither a bridge nor
#    bound here is on a host driver, or when reset_method (absent when the kernel
#    can reset nothing) lists no function or bus reset, only "pm" or nothing.
if [ "$iommu_on" = 1 ]; then
  usable=0
  for gpu in "${gpus[@]}"; do
    group=$(group_of "$gpu")
    why=""
    if [ -z "$group" ]; then
      why="no iommu_group"
    else
      for other in "${gpus[@]}"; do
        if [ "$other" != "$gpu" ] && [ "$(group_of "$other")" = "$group" ]; then
          why="${why:+$why; }shares iommu_group $group with GPU $other: host-agent offers neither of them, even to one sandbox"
        fi
      done
      for m in "$SYSFS/kernel/iommu_groups/$group/devices"/*; do
        [ -e "$m" ] || continue
        b=$(basename "$m")
        is_selected "$b" && continue
        case "$(class_of "$b")" in 0x06*) continue ;; esac
        drv=$(driver_of "$b")
        if [ -n "$drv" ] && [ "$drv" != vfio-pci ]; then
          why="${why:+$why; }iommu_group $group also holds $b ($(id_of "$b")) on host driver $drv"
        else
          warn "iommu_group $group also holds $b ($(id_of "$b")), not bound here and on no driver now: host-agent refuses $gpu if a host driver claims it at boot"
        fi
      done
    fi
    reset=$(read_attr "$SYSFS/bus/pci/devices/$gpu/reset_method")
    can_reset=0
    for method in $reset; do [ "$method" = pm ] || can_reset=1; done
    [ "$can_reset" = 1 ] || why="${why:+$why; }no function or bus reset (kernel offers: ${reset:-none})"
    if [ -n "$why" ]; then
      warn "$gpu will NOT be offered by host-agent: $why"
    else
      usable=$((usable + 1))
    fi
  done
  [ "$usable" -gt 0 ] || die "none of the ${#gpus[@]} GPU(s) would be offered by host-agent (see the WARN lines above): try other slots, or ACS / a BIOS IOMMU setting that splits the groups"
  log "$usable of ${#gpus[@]} GPU(s) pass host-agent's IOMMU group and reset checks"
else
  # The kernel finds an IOMMU through its ACPI table, DMAR (Intel) or IVRS (AMD).
  # Firmware that has it switched off leaves the table out, and no kernel option
  # brings it back: say so now, not after a reboot that ends with no GPU offered.
  acpi="$SYSFS/firmware/acpi/tables"
  if [ -d "$acpi" ] && [ ! -e "$acpi/DMAR" ] && [ ! -e "$acpi/IVRS" ]; then
    die "the IOMMU is off in this host's firmware (no ACPI DMAR or IVRS table), so no GPU can be passed to a sandbox: turn on VT-d or AMD IOMMU in the BIOS, or ask the hosting provider to, then run the install again"
  fi
  log "IOMMU not on yet (it turns on at the reboot): host-agent checks the groups after it"
fi

log "vfio-pci ids=$ids (${#gpus[@]} GPU(s), ${#selected[@]} PCI function(s))"

# 5. Everything that can stop the run is checked before the first write.
# Prints 1 when a modprobe.d file has an `options vfio-pci` line, read the way
# kmod does: - and _ are the same, a trailing backslash joins lines, # comments.
sets_vfio_options() { # <file>
  awk '
    function check(line, w, n) {
      n = split(line, w, " ")
      if (n >= 2 && w[1] == "options") { gsub(/-/, "_", w[2]); if (w[2] == "vfio_pci") found = 1 }
    }
    /\\$/ { held = held substr($0, 1, length($0) - 1); next }
    { check(held $0); held = "" }
    END { check(held); print found + 0 }' "$1"
}
# modprobe takes the last ids= it reads, so another file's could replace ours.
# The first version of this script wrote vfio.conf: one carrying our mark is
# removed below, one an operator wrote is checked like any other file.
for conf in "$RP"/etc/modprobe.d/*.conf; do
  [ -e "$conf" ] && [ ! -d "$conf" ] || continue
  case "$(basename "$conf")" in
    platinum-vfio.conf|platinum-vfio-blacklist.conf) continue ;;
    vfio.conf) if grep -qF "$MARK" "$conf"; then continue; fi ;;
  esac
  found=$(sets_vfio_options "$conf") || die "cannot read $conf to check it for vfio-pci options"
  [ "$found" = 0 ] || die "$conf sets options for vfio-pci, which could override the ids= this script writes: move them out of that file (it was left as is), then run this again"
done

# initramfs-tools reads /etc/initramfs-tools/modules, not modules-load.d. Lines
# an operator put there stay, so a file that cannot be read is not replaced.
modfile="$RP/etc/initramfs-tools/modules"
modules=""
if [ -e "$modfile" ]; then
  [ -r "$modfile" ] || die "$modfile exists but cannot be read: not replacing it"
  modules=$(cat "$modfile") || die "reading $modfile failed: not replacing it"
fi

# The kernels whose initramfs is rebuilt: the one the host boots next, plus the
# running one.
kvers=()
if [ "$DRY_RUN" != 1 ] && { [ "$ROOT" = / ] || [ -n "${PT_GPU_UPDATE_INITRAMFS:-}" ]; }; then
  for tool in "$UPDATE_INITRAMFS" "$LSINITRAMFS" "$UNMKINITRAMFS"; do
    command -v "$tool" >/dev/null || die "$tool not found, so the initramfs cannot be built and checked: apt-get install initramfs-tools"
  done
  # Same lookup as /install.sh: pin-host-kernel.sh (run by 01-bootstrap.sh) points
  # GRUB_DEFAULT at "...with Linux <kver>"; update-initramfs -u alone would only
  # rebuild the newest installed kernel, which is not the one GRUB boots.
  running="${PT_GPU_RUNNING_KVER:-$(uname -r)}"
  pinned=$(sed -n 's/^GRUB_DEFAULT=".*with Linux \(.*\)"$/\1/p' "$RP/etc/default/grub" 2>/dev/null | tail -n1 || true)
  if [ -n "${PT_GPU_KVER:-}" ]; then target="$PT_GPU_KVER"; why="PT_GPU_KVER"
  elif [ -n "$pinned" ]; then target="$pinned"; why="pinned in GRUB_DEFAULT"
  else target="$running"; why="running; no kernel pinned in GRUB_DEFAULT"; fi
  log "initramfs target kernel $target ($why); running $running"
  [ -d "$RP/lib/modules/$target" ] || die "kernel $target has no /lib/modules/$target: cannot build its initramfs (is it installed? pin-host-kernel.sh installs the pinned one)"
  kvers=("$target")
  [ "$running" = "$target" ] || [ ! -d "$RP/lib/modules/$running" ] || kvers+=("$running")
  for k in "${kvers[@]}"; do
    if grep -qE '(^|/)vfio-pci\.ko' "$RP/lib/modules/$k/modules.builtin" 2>/dev/null; then
      die "kernel $k has vfio-pci built in, and a built-in driver never reads /etc/modprobe.d: boot a kernel with vfio-pci as a module, or put vfio-pci.ids=$ids on the kernel command line yourself"
    fi
  done
fi

# 6. Config files. Each goes through a temp file in its own directory; any failed
#    step exits non-zero (set -e), and the trap removes what a stopped run leaves.
TMP=""
UNPACKED=""
drop_unpacked() { [ -z "$UNPACKED" ] || rm -rf "${UNPACKED:?}"; UNPACKED=""; }
trap 'if [ -n "$TMP" ]; then rm -f "$TMP"; fi; drop_unpacked' EXIT
# mv onto a directory moves the file into it and succeeds; GNU mv -T refuses.
MV=(mv -f)
if mv --version 2>/dev/null | grep -q GNU; then MV=(mv -fT); fi
write() { # <path under ROOT> <mode> <content>
  local path="$RP/${1#/}" dir
  [ ! -d "$path" ] || die "$path is a directory: cannot write the file there"
  if [ "$DRY_RUN" = 1 ]; then printf '# %s (%s)\n%s\n' "$1" "$2" "$3"; return; fi
  dir=$(dirname "$path")
  mkdir -p "$dir"
  TMP=$(mktemp "$dir/.platinum-vfio.XXXXXX")
  printf '%s\n' "$3" > "$TMP"
  chmod "$2" "$TMP"
  "${MV[@]}" -- "$TMP" "$path"
  TMP=""
  log "wrote $1"
}

# The first version of this script wrote vfio.conf; one an operator wrote stays.
for old in /etc/modprobe.d/vfio.conf /etc/modules-load.d/vfio.conf; do
  [ -e "$RP/${old#/}" ] || continue
  if grep -qF "$MARK" "$RP/${old#/}" 2>/dev/null; then
    if [ "$DRY_RUN" = 1 ]; then log "would remove $old (an older copy of this script's)"; else rm -f "$RP/${old#/}"; log "removed $old (an older copy of this script's)"; fi
  else
    log "$old was not written by this script: left as is"
  fi
done

write /etc/modprobe.d/platinum-vfio.conf 0644 "# Platinum GPU passthrough: $MARK
options vfio-pci ids=$ids"
write /etc/modprobe.d/platinum-vfio-blacklist.conf 0644 "# Platinum GPU passthrough: $MARK
# No host GPU driver; vfio-pci claims the GPUs and their companions first.
blacklist nouveau
blacklist nvidia
blacklist nvidia_drm
blacklist nvidia_modeset
blacklist nvidia_uvm
softdep nouveau pre: vfio-pci
softdep nvidia pre: vfio-pci
softdep nvidia_drm pre: vfio-pci
softdep nvidia_modeset pre: vfio-pci
softdep nvidia_uvm pre: vfio-pci
softdep snd_hda_intel pre: vfio-pci
softdep i2c_nvidia_gpu pre: vfio-pci
softdep ucsi_ccg pre: vfio-pci
softdep xhci_pci pre: vfio-pci"
write /etc/modules-load.d/platinum-vfio.conf 0644 "# Platinum GPU passthrough: $MARK
vfio
vfio_iommu_type1
vfio_pci"

# Each vfio module is appended once to what /etc/initramfs-tools/modules lists.
added=""
for m in vfio vfio_iommu_type1 vfio_pci; do
  if ! grep -qE "^[[:space:]]*${m//_/[-_]}([[:space:]]|\$)" <<<"$modules"; then added="$added$m
"; fi
done
if [ -n "$added" ]; then
  if ! grep -qF "$MARK" <<<"$modules"; then added="# Platinum GPU passthrough: $MARK
$added"; fi
  write /etc/initramfs-tools/modules 0644 "${modules:+$modules
}${added%$'\n'}"
else
  log "/etc/initramfs-tools/modules already lists the vfio modules"
fi

write /etc/initramfs-tools/hooks/platinum-vfio 0755 "#!/bin/sh
# Platinum GPU passthrough: $MARK
# Puts the vfio modules in the initramfs for init-top/platinum-vfio.
PREREQ=\"\"
prereqs() { echo \"\$PREREQ\"; }
case \"\$1\" in prereqs) prereqs; exit 0 ;; esac
. /usr/share/initramfs-tools/hook-functions
manual_add_modules vfio vfio_iommu_type1 vfio_pci"
write /etc/initramfs-tools/scripts/init-top/platinum-vfio 0755 "#!/bin/sh
# Platinum GPU passthrough: $MARK
# Loads vfio-pci (ids= from /etc/modprobe.d/platinum-vfio.conf) before
# init-top/udev's coldplug, so it claims the GPUs before any host driver.
PREREQ=\"\"
prereqs() { echo \"\$PREREQ\"; }
case \"\$1\" in prereqs) prereqs; exit 0 ;; esac
modprobe -q vfio-pci || echo \"platinum-vfio: modprobe vfio-pci failed; the GPUs may get a host driver\" >&2
exit 0"

# 7. Rebuild each initramfs, then read it back: update-initramfs can exit 0 and
#    leave an old image (e.g. update_initramfs=no), whose files have the right
#    names and the wrong ids.
if [ "${#kvers[@]}" -eq 0 ]; then
  log "initramfs not rebuilt (dry run or PT_GPU_ROOT=$ROOT)"
  log "done: the next reboot binds ${#gpus[@]} GPU(s) to vfio-pci"
  exit 0
fi
verify_initramfs() { # <image> <kernel>
  local img="$1" k="$2" list f want got copies root dir conf found
  [ -s "$img" ] || die "$img is missing or empty after the rebuild"
  list=$("$LSINITRAMFS" "$img") || die "$LSINITRAMFS $img failed"
  grep -qE "(^|/)lib/modules/${k//./\\.}/(.*/)?vfio-pci\.ko(\.[a-z0-9]+)?\$" <<<"$list" \
    || die "$img has no vfio-pci module for $k: the GPUs would get a host driver at boot"
  UNPACKED=$(mktemp -d "${TMPDIR:-/var/tmp}/platinum-vfio.XXXXXX")
  "$UNMKINITRAMFS" "$img" "$UNPACKED/img" || die "$UNMKINITRAMFS $img failed"
  for f in etc/modprobe.d/platinum-vfio.conf etc/modprobe.d/platinum-vfio-blacklist.conf scripts/init-top/platinum-vfio; do
    case "$f" in
      scripts/*) want="$RP/etc/initramfs-tools/$f" ;;
      *)         want="$RP/$f" ;;
    esac
    # An image is one archive, unpacked to img/, or several, to img/early*/ and
    # img/main/. The kernel unpacks them over each other, so every copy must match.
    copies=0
    for got in "$UNPACKED/img/$f" "$UNPACKED"/img/early*/"$f" "$UNPACKED/img/main/$f"; do
      [ -e "$got" ] || [ -L "$got" ] || continue
      if [ -L "$got" ] || ! cmp -s "$want" "$got"; then
        die "$img carries an old $f that differs from $want: the initramfs is stale, and the GPUs could get a host driver at boot"
      fi
      copies=$((copies + 1))
    done
    [ "$copies" -gt 0 ] || die "$img has no $f: the GPUs would get a host driver at boot"
  done
  for root in "$UNPACKED/img" "$UNPACKED"/img/early* "$UNPACKED/img/main"; do
    for dir in "$root/etc/modprobe.d" "$root/usr/lib/modprobe.d" "$root/lib/modprobe.d" "$root/run/modprobe.d"; do
      for conf in "$dir"/*.conf; do
        [ -e "$conf" ] && [ ! -d "$conf" ] || continue
        case "$(basename "$conf")" in
          platinum-vfio.conf|platinum-vfio-blacklist.conf) continue ;;
        esac
        found=$(sets_vfio_options "$conf") || die "cannot read $conf inside $img to check it for vfio-pci options"
        [ "$found" = 0 ] || die "$img carries ${conf#"$UNPACKED/img/"} setting options for vfio-pci, which could override the ids= this script writes"
      done
    done
  done
  drop_unpacked
}
for k in "${kvers[@]}"; do
  img="$RP/boot/initrd.img-$k"
  mode=-c; [ ! -e "$img" ] || mode=-u
  "$UPDATE_INITRAMFS" "$mode" -k "$k"
  log "initramfs $mode -k $k"
  verify_initramfs "$img" "$k"
  log "initramfs $img carries vfio-pci, its ids and the early load"
done
log "done: the next reboot binds ${#gpus[@]} GPU(s) to vfio-pci"
