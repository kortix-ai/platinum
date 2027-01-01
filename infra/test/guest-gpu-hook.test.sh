#!/usr/bin/env bash
# pt-init's GPU hook (template-from-docker.sh, pt-gpu): the driver is loaded from
# its own dependency list when modules.dep does not know it, every attached GPU
# gets a device node, and /dev/pt-gpu says "ok" or what went wrong. Runs the real block against a fake /proc and tools.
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
  "modprobe nvidia"|"modprobe nvidia-uvm") exit 1 ;;
  "modprobe ecc") [ -z "$NO_ECC" ] || { echo "ecc not found" >&2; echo "modprobe ecc" >> "$LOG"; exit 1; } ;;
  "modinfo -F depends "*nvidia.ko) echo ecc; exit 0 ;;
  "modinfo "*) echo nvidia; exit 0 ;;
  "find "*nvidia-uvm*) [ -z "$NO_DRIVER" ] && echo /m/nvidia-uvm.ko; exit 0 ;;
  "find "*nvidia*) [ -z "$NO_DRIVER" ] && echo /m/nvidia.ko; exit 0 ;;
  "mknod "*) echo "$0 $*" | sed "s|.*/mknod|mknod|;s|$PT_GPU_DEV|/dev|" >> "$LOG"
    [ "$NO_NODE" != all ] && [ "$NO_NODE" != "${3##*/}" ] || { echo "Operation not permitted" >&2; exit 1; }
    ln -s /dev/null "$3"; exit 0 ;;   # a character device
  "sleep "*) echo x >> "$LOG.sleeps"; exit 0 ;;
  "insmod /m/nvidia-uvm.ko") [ -z "$NO_UVM" ] || { echo "Unknown symbol" >&2; exit 1; } ;;
esac
echo "${0##*/} $*" >> "$LOG"
[ "$*" != /m/nvidia.ko ] || echo "nvidia 1 0 - Live 0x0" >> "$PT_GPU_PROC/modules"
S
chmod +x "$T/bin/stub"; for c in modprobe modinfo insmod find mknod sleep; do ln -s stub "$T/bin/$c"; done
run() {
  : > "$log"; : > "$log.sleeps"; : > "$T/proc/modules"; rm -rf "$T/ready" "$T/dev"; mkdir "$T/dev"
  [ -z "${STALE:-}" ] || echo > "$T/dev/nvidia0"
  env LOG="$log" PT_GPU_PROC="$T/proc" PT_GPU_READY="$T/ready" PT_GPU_DEV="$T/dev" PATH="$T/bin:$PATH" "$@" sh "$T/hook" 2>/dev/null
  tr '\n' ';' < "$log"; printf '|'; [ ! -e "$T/ready" ] || cat "$T/ready"
}
want() { [ "$2" = "$3" ] || { printf 'FAIL: %s\n got  %s\n want %s\n' "$1" "$2" "$3"; exit 1; }; echo "ok: $1"; }

printf '0010\t1af41041\t0\n' > "$T/proc/bus/pci/devices"
want "a VM without a GPU does nothing, and says nothing" "$(run env)" "|"

printf '0010\t1af41041\t0\n0030\t10de26b9\tb\n0038\t10de26b9\tb\n' > "$T/proc/bus/pci/devices"
want "an image without a driver says so" "$(run env NO_DRIVER=1)" "|this image has no nvidia module for kernel $(uname -r)"

for i in 0 1; do mkdir -p "$T/proc/driver/nvidia/gpus/$i"; printf 'Model: \t\t X\nDevice Minor: \t %s\n' "$i" > "$T/proc/driver/nvidia/gpus/$i/information"; done
printf 'Character devices:\n195 nvidia\n511 nvidia-uvm\n' > "$T/proc/devices"
nv="mknod -m 666 /dev/nvidia0 c 195 0;mknod -m 666 /dev/nvidia1 c 195 1;mknod -m 666 /dev/nvidiactl c 195 255;"
nodes="${nv}mknod -m 666 /dev/nvidia-uvm c 511 0;mknod -m 666 /dev/nvidia-uvm-tools c 511 1;"
want "two GPUs, driver unknown to modules.dep: dependencies first, a node each, ok" "$(run env)" \
  "modprobe ecc;insmod /m/nvidia.ko;insmod /m/nvidia-uvm.ko;$nodes|ok"

out=$(run env NO_NODE=all); want "no node can be made" "${out#*|}" "no device node $T/dev/nvidia0: Operation not permitted"
for n in nvidia0 nvidia1 nvidiactl nvidia-uvm nvidia-uvm-tools; do
  out=$(run env NO_NODE=$n); want "no $n" "${out#*|}" "no device node $T/dev/$n: Operation not permitted"
done
out=$(STALE=1 run env NO_NODE=nvidia0); want "a file of that name is not the node" "${out#*|}" "no device node $T/dev/nvidia0: Operation not permitted"

out=$(run env NO_ECC=1)
want "no module disk: waited for, then named" "${out#*|}" "nvidia needs ecc, which did not load: ecc not found"
want "  for 30 s" "$(wc -l < "$log.sleeps" | tr -d ' ')" 60

printf 'Character devices:\n195 nvidia\n' > "$T/proc/devices"
want "nvidia-uvm fails: nvidia-smi's nodes, and the reason" "$(run env NO_UVM=1)" \
  "modprobe ecc;insmod /m/nvidia.ko;$nv|nvidia-uvm did not load: Unknown symbol"

printf 'Character devices:\n195 nvidia\n511 nvidia-uvm\n' > "$T/proc/devices"; rm -r "$T/proc/driver/nvidia/gpus/1"
out=$(run env); want "a GPU the driver did not take" "${out#*|}" "the driver took 1 of 2 GPUs"
