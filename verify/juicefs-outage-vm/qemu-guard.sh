#!/usr/bin/env bash
# Host-side process guard for an exact disposable QCOW2 overlay.
fixture_disk_has_qemu_parent() {
  local disk=$1 rows
  rows=$(ps -eo pid=,comm=,args=) || return 2
  awk -v disk="$disk" '
    # Linux comm is commonly truncated to 15 bytes (qemu-system-x86).
    $2 ~ /^qemu-system-x86(_64)?$/ && index($0, disk) { found=1 }
    END { exit found ? 0 : 1 }
  ' <<<"$rows"
}

fixture_serial_has_pass() {
  local serial=$1
  # QEMU serial capture may retain CRLF; normalize only CR before exact match.
  tr -d '\r' <"$serial" | grep -Fqx 'PASS: isolated guest outage driver runtime tests'
}
