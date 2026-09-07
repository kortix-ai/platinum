#!/usr/bin/env bash
# Retry only the no-NIC fault boot on an already-provisioned disposable disk.
set -euo pipefail

: "${TASKDIR:?existing disposable task directory}"
: "${QEMU_SYSTEM_X86_64:?path to qemu-system-x86_64}"
: "${CLOUD_LOCALDS:?path to cloud-localds}"
: "${OUTAGE_DRIVER_SRC:?candidate driver path}"
: "${OUTAGE_INSTALLER_SRC:?candidate installer path}"
qemu_accel=${QEMU_ACCEL:-tcg}
root=$(cd "$(dirname "$0")" && pwd)
disk="$TASKDIR/fixture.qcow2"

die() { echo "fixture retry: $*" >&2; exit 2; }
# shellcheck disable=SC1091
source "$root/qemu-guard.sh"
[[ $(id -u) != 0 ]] || die 'run as the unprivileged VM user'
[[ -d $TASKDIR && ! -L $TASKDIR && -f $disk && ! -L $disk ]] || die 'unsafe or missing existing task disk'
[[ -f "$TASKDIR/provision.serial" ]] || die 'missing completed provisioning evidence'
[[ -f "$OUTAGE_DRIVER_SRC" && ! -L "$OUTAGE_DRIVER_SRC" && -f "$OUTAGE_INSTALLER_SRC" && ! -L "$OUTAGE_INSTALLER_SRC" ]] || die 'unsafe candidate source'
case $qemu_accel in
  kvm) [[ -r /dev/kvm && -w /dev/kvm ]] || die 'caller lacks KVM access'; qemu_cpu=host ;;
  tcg) qemu_cpu=max ;;
  *) die 'QEMU_ACCEL must be kvm or tcg' ;;
esac
# A second QEMU against the same overlay can corrupt it. Refuse if it is live.
if fixture_disk_has_qemu_parent "$disk"; then
  die 'existing fixture disk still has a QEMU parent'
else
  qemu_guard_status=$?
  [[ $qemu_guard_status = 1 ]] || die 'cannot prove fixture disk has no QEMU parent'
fi
retry=$(mktemp -d "$TASKDIR/fault-retry.XXXXXXXX")
chmod 700 "$retry"
python3 - "$root" "$OUTAGE_DRIVER_SRC" "$OUTAGE_INSTALLER_SRC" "$retry/user-data" <<'PY'
import base64, hashlib, pathlib, sys
root, driver, installer, output = map(pathlib.Path, sys.argv[1:])
files=[
 ('/opt/platinum-outage-vm-fixture/guest-runner.sh',root/'guest-runner.sh','0755'),
 ('/opt/platinum-outage-vm-fixture/fake-juicefs-client.go',root/'fake-juicefs-client.go','0644'),
 ('/opt/platinum-outage-vm-fixture/nft-proof.sh',root/'nft-proof.sh','0644'),
 ('/opt/platinum-outage-vm-fixture/nft-text-diagnostic.sh',root/'nft-text-diagnostic.sh','0644'),
 ('/opt/platinum-outage-vm-fixture/verify/juicefs-outage-driver.py',driver,'0700'),
 ('/opt/platinum-outage-vm-fixture/verify/install-juicefs-outage-driver.sh',installer,'0700'),
]
doc=['#cloud-config','write_files:']
for dest, source, mode in files:
    doc += [f'  - path: {dest}', f'    permissions: "{mode}"', '    encoding: b64', f'    content: {base64.b64encode(source.read_bytes()).decode()}']
for name, source in [('driver.sha256',driver),('installer.sha256',installer)]:
    doc += [f'  - path: /opt/platinum-outage-vm-fixture/{name}', '    permissions: "0600"', f'    content: {hashlib.sha256(source.read_bytes()).hexdigest()}']
doc += ['runcmd:', '  - [ sh, -c, "/opt/platinum-outage-vm-fixture/guest-runner.sh > /dev/ttyS0 2>&1; rc=$?; poweroff; exit $rc" ]']
output.write_text('\n'.join(doc)+'\n')
PY
printf 'instance-id: platinum-outage-vm-fault-retry-%s\nlocal-hostname: platinum-outage-vm\n' "$(basename "$retry")" >"$retry/meta-data"
"$CLOUD_LOCALDS" "$retry/fault-retry.iso" "$retry/user-data" "$retry/meta-data"
timeout 600 "$QEMU_SYSTEM_X86_64" -accel "$qemu_accel" -cpu "$qemu_cpu" -smp 2 -m 2048 -drive file="$disk",if=virtio -drive file="$retry/fault-retry.iso",media=cdrom,readonly=on -nic none -nographic -serial "file:$retry/fault.serial"
fixture_serial_has_pass "$retry/fault.serial" || die "fault retry failed; inspect $retry/fault.serial"
echo "PASS: fault-only retry retained at $retry"
