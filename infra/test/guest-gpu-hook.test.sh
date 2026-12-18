#!/usr/bin/env bash
# pt-init's GPU hook (template-from-docker.sh, pt-gpu): the driver is loaded from
# its own dependency list when modules.dep does not know it, and every attached
# GPU gets a device node. Runs the real block against a fake /proc and tools.
set -euo pipefail
cd "$(dirname "$0")/../.."
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
sed -n '/^# >>> pt-gpu$/,/^# <<< pt-gpu$/p' infra/scripts/template-from-docker.sh > "$T/hook"
[ -s "$T/hook" ] || { echo "FAIL: no pt-gpu block"; exit 1; }
mkdir -p "$T/bin" "$T/proc/bus/pci"
log="$T/log"
cat > "$T/bin/stub" <<'S'
#!/bin/sh
case "${0##*/} $*" in
  "modprobe nvidia"|"modprobe nvidia-uvm") [ -n "$KNOWN" ] || exit 1 ;;
  "modinfo -F depends "*nvidia.ko) echo ecc ; exit 0 ;;
  "modinfo "*) echo nvidia; exit 0 ;;
  "find "*nvidia-uvm*) [ -z "$NO_DRIVER" ] && echo /m/nvidia-uvm.ko; exit 0 ;;
  "find "*nvidia*) [ -z "$NO_DRIVER" ] && echo /m/nvidia.ko; exit 0 ;;
esac
echo "${0##*/} $*" >> "$LOG"
S
chmod +x "$T/bin/stub"; for c in modprobe modinfo insmod find mknod; do ln -s stub "$T/bin/$c"; done
run() { : > "$log"; env LOG="$log" PT_GPU_PROC="$T/proc" PATH="$T/bin:$PATH" "$@" sh "$T/hook"; tr '\n' ';' < "$log"; }
want() { [ "$2" = "$3" ] || { printf 'FAIL: %s\n got  %s\n want %s\n' "$1" "$2" "$3"; exit 1; }; echo "ok: $1"; }

printf '0010\t1af41041\t0\n' > "$T/proc/bus/pci/devices"
want "a VM without a GPU does nothing" "$(run env)" ""

printf '0010\t1af41041\t0\n0030\t10de26b9\tb\n0038\t10de26b9\tb\n' > "$T/proc/bus/pci/devices"
want "an image without a driver does nothing" "$(run env NO_DRIVER=1)" ""

for i in 0 1; do mkdir -p "$T/proc/driver/nvidia/gpus/$i"; printf 'Model: \t\t X\nDevice Minor: \t %s\n' "$i" > "$T/proc/driver/nvidia/gpus/$i/information"; done
printf 'Character devices:\n195 nvidia\n511 nvidia-uvm\n' > "$T/proc/devices"
nodes="mknod -m 666 /dev/nvidia0 c 195 0;mknod -m 666 /dev/nvidia1 c 195 1;mknod -m 666 /dev/nvidiactl c 195 255;mknod -m 666 /dev/nvidia-uvm c 511 0;mknod -m 666 /dev/nvidia-uvm-tools c 511 1;"
want "two GPUs, driver unknown to modules.dep: dependencies first, a node each" "$(run env)" \
  "modprobe ecc;insmod /m/nvidia.ko;insmod /m/nvidia-uvm.ko;$nodes"
