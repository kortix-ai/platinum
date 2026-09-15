#!/usr/bin/env bash
set -euo pipefail
root=$(cd "$(dirname "$0")" && pwd)
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
cat >"$tmp/ps" <<'EOF'
#!/usr/bin/env bash
if [[ ${FIXTURE_PS_ERROR:-} = 1 ]]; then exit 77; fi
printf '%s\n' "${FIXTURE_PS_ROWS:-}"
EOF
chmod 700 "$tmp/ps"; PATH="$tmp:$PATH"
# shellcheck disable=SC1091
source "$root/qemu-guard.sh"
disk=/var/tmp/platinum-outage-vm-x/fixture.qcow2
# An awk process that happens to contain the disk and qemu text is not QEMU.
export FIXTURE_PS_ROWS=" 91 awk awk -v disk=$disk qemu-system-x86"
if fixture_disk_has_qemu_parent "$disk"; then exit 1; fi
# A QEMU comm for the exact overlay fences the retry.
export FIXTURE_PS_ROWS=" 92 qemu-system-x86 /usr/bin/qemu-system-x86_64 -drive file=$disk,if=virtio"
fixture_disk_has_qemu_parent "$disk"
# QEMU against another overlay does not fence this retry.
export FIXTURE_PS_ROWS=' 93 qemu-system-x86 /usr/bin/qemu-system-x86_64 -drive file=/other.qcow2,if=virtio'
if fixture_disk_has_qemu_parent "$disk"; then exit 1; fi
export FIXTURE_PS_ERROR=1
if fixture_disk_has_qemu_parent "$disk"; then exit 1; else [[ $? = 2 ]] || exit 1; fi
unset FIXTURE_PS_ERROR
printf 'boot\r\nPASS: isolated guest outage driver runtime tests\r\n' >"$tmp/serial"
fixture_serial_has_pass "$tmp/serial"
printf 'PASS: qemu retry guard source tests\n'
