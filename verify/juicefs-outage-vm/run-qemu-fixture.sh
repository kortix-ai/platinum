#!/usr/bin/env bash
# Host launcher: QEMU only; no host network namespace/firewall/service changes.
set -euo pipefail

: "${QEMU_SYSTEM_X86_64:?set QEMU_SYSTEM_X86_64}"
: "${CLOUD_LOCALDS:?set CLOUD_LOCALDS}"
: "${UBUNTU_MINIMAL_IMAGE:?set verified Ubuntu minimal image path}"
: "${OUTAGE_DRIVER_SRC:?candidate driver path}"
: "${OUTAGE_INSTALLER_SRC:?candidate installer path}"
qemu_accel=${QEMU_ACCEL:-tcg}
expected_image_sha256=46b0dbaffa6950a7da5ff2dc5ed34c46084610b3b6d1fae8f1ec2d7e953984a3
[[ $(id -u) != 0 ]] || { echo 'run as the unprivileged KVM user, not root' >&2; exit 2; }
case $qemu_accel in
  kvm) [[ -r /dev/kvm && -w /dev/kvm ]] || { echo 'caller lacks /dev/kvm access' >&2; exit 2; }; qemu_cpu=host ;;
  tcg) qemu_cpu=max ;;
  *) echo 'QEMU_ACCEL must be kvm or tcg' >&2; exit 2 ;;
esac
[[ $(sha256sum "$UBUNTU_MINIMAL_IMAGE" | awk '{print $1}') = "$expected_image_sha256" ]] || { echo 'Ubuntu image checksum mismatch' >&2; exit 2; }
if [[ -n ${TASKDIR:-} ]]; then
  taskdir=$TASKDIR
  [[ ! -e $taskdir ]] || { echo "TASKDIR must be a fresh nonexistent path: $taskdir" >&2; exit 2; }
  install -d -m 700 "$taskdir"
else
  taskdir=$(mktemp -d /var/tmp/platinum-outage-vm-XXXXXXXX)
  chmod 700 "$taskdir"
fi
base=$(cd "$(dirname "$0")" && pwd)
# shellcheck disable=SC1091
source "$base/qemu-guard.sh"
cp "$UBUNTU_MINIMAL_IMAGE" "$taskdir/base.img"
qemu-img create -f qcow2 -b "$taskdir/base.img" -F qcow2 "$taskdir/fixture.qcow2" 12G
python3 - "$base" "$OUTAGE_DRIVER_SRC" "$OUTAGE_INSTALLER_SRC" "$taskdir/provision-user-data" "$taskdir/fault-user-data" <<'PY'
import base64, hashlib, pathlib, sys
base, driver, installer, provision, fault = map(pathlib.Path, sys.argv[1:])
files=[('/opt/platinum-outage-vm-fixture/guest-runner.sh',base/'guest-runner.sh','0755'),('/opt/platinum-outage-vm-fixture/fake-juicefs-client.go',base/'fake-juicefs-client.go','0644'),('/opt/platinum-outage-vm-fixture/nft-proof.sh',base/'nft-proof.sh','0644'),('/opt/platinum-outage-vm-fixture/nft-text-diagnostic.sh',base/'nft-text-diagnostic.sh','0644'),('/opt/platinum-outage-vm-fixture/verify/juicefs-outage-driver.py',driver,'0700'),('/opt/platinum-outage-vm-fixture/verify/install-juicefs-outage-driver.sh',installer,'0700')]
payload=['#cloud-config','write_files:']
for dest,src,perm in files:
    payload += [f'  - path: {dest}',f'    permissions: "{perm}"','    encoding: b64',f'    content: {base64.b64encode(src.read_bytes()).decode()}']
for name,src in [('driver.sha256',driver),('installer.sha256',installer)]:
    payload += [f'  - path: /opt/platinum-outage-vm-fixture/{name}','    permissions: "0600"',f'    content: {hashlib.sha256(src.read_bytes()).hexdigest()}']
payload += ['packages: [nftables, golang-go]','runcmd:','  - [ sh, -c, "umask 077; printf isolated-juicefs-outage-fixture-v1 > /etc/platinum-outage-vm-fixture" ]','  - [ poweroff ]']
provision.write_text('\n'.join(payload)+'\n')
fault.write_text('#cloud-config\nruncmd:\n  - [ sh, -c, "/opt/platinum-outage-vm-fixture/guest-runner.sh > /dev/ttyS0 2>&1; rc=$?; poweroff; exit $rc" ]\n')
PY
printf 'instance-id: platinum-outage-vm-provision\nlocal-hostname: platinum-outage-vm\n' >"$taskdir/provision-meta-data"
printf 'instance-id: platinum-outage-vm-fault\nlocal-hostname: platinum-outage-vm\n' >"$taskdir/fault-meta-data"
"$CLOUD_LOCALDS" "$taskdir/provision-seed.iso" "$taskdir/provision-user-data" "$taskdir/provision-meta-data"
"$CLOUD_LOCALDS" "$taskdir/fault-seed.iso" "$taskdir/fault-user-data" "$taskdir/fault-meta-data"
# Provision only: QEMU user networking has no host forwarding. Guest powers off
# after cloud-init obtains its guest-local packages. The fault boot has no NIC.
timeout 900 "$QEMU_SYSTEM_X86_64" -accel "$qemu_accel" -cpu "$qemu_cpu" -smp 2 -m 2048 -drive file="$taskdir/fixture.qcow2",if=virtio -drive file="$taskdir/provision-seed.iso",media=cdrom,readonly=on -nic user,model=virtio -nographic -serial "file:$taskdir/provision.serial"
timeout 600 "$QEMU_SYSTEM_X86_64" -accel "$qemu_accel" -cpu "$qemu_cpu" -smp 2 -m 2048 -drive file="$taskdir/fixture.qcow2",if=virtio -drive file="$taskdir/fault-seed.iso",media=cdrom,readonly=on -nic none -nographic -serial "file:$taskdir/fault.serial"
fixture_serial_has_pass "$taskdir/fault.serial" || { echo "fixture failed; inspect $taskdir/fault.serial" >&2; exit 1; }
echo "PASS: task artifacts retained at $taskdir; delete this exact directory after review"
