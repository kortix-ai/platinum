#!/usr/bin/env bash
# ONE JSON LINE: THIS BOX'S OS PATCH STATE. Read-only, changes nothing.
#
# The record host-patch-report.yml collects weekly from every box as SOC 2
# evidence (Vulnerability Management Policy). Run as root so the
# unattended-upgrades log is readable:
#   sudo bash patch-status.sh <role>          # role: host | control-plane
#
# auto_security_updates is "enabled" only when unattended-upgrades is
# installed, apt runs it daily, and apt-daily-upgrade.timer is enabled.
# pending_security_packages lists every upgradable package whose candidate is
# in a -security pocket, held ones included (the pinned kernel, nftables):
# those are the drained, manual updates. Dates are UTC ISO-8601, null if never.
set -uo pipefail

ROLE="${1:-host}"
R="${PT_ROOT:-}"   # tests point this at a fixture tree

json_str() { # JSON string or null
  [ -n "${1:-}" ] || { printf null; return; }
  local s=${1//\\/\\\\}; s=${s//\"/\\\"}; s=${s//$'\t'/ }; s=${s//$'\n'/ }
  printf '"%s"' "$s"
}
json_list() { # newline-separated words -> JSON array of strings
  local first=1 w
  printf '['
  while IFS= read -r w; do
    [ -n "$w" ] || continue
    [ $first = 1 ] || printf ','
    json_str "$w"; first=0
  done
  printf ']'
}
mtime_iso() { [ -e "$1" ] && date -u -d "@$(stat -c %Y "$1")" +%Y-%m-%dT%H:%M:%SZ; }

host_id="$(cat "$R/var/lib/platinum/host-id" 2>/dev/null | tr -d '[:space:]')"
os="$(sed -n 's/^PRETTY_NAME=//p' "$R/etc/os-release" 2>/dev/null | tr -d '"')"

installed=no
[ "$(dpkg-query -W -f='${Status}' unattended-upgrades 2>/dev/null)" = "install ok installed" ] && installed=yes
periodic="$(apt-config shell V APT::Periodic::Unattended-Upgrade 2>/dev/null | sed -n "s/^V='\(.*\)'$/\1/p")"
timer="$(systemctl is-enabled apt-daily-upgrade.timer 2>/dev/null || true)"
auto=disabled
[ "$installed" = yes ] && [ "$periodic" = 1 ] && [ "$timer" = enabled ] && auto=enabled
managed=false
[ -f "$R/etc/apt/apt.conf.d/52platinum-security-updates" ] && managed=true

# Last time unattended-upgrades installed something: it logs the package list
# with a timestamp ("2026-10-20 06:14:02,118 INFO Packages that will be upgraded: ...").
last_update="$(
  for f in "$R"/var/log/unattended-upgrades/unattended-upgrades.log*; do
    [ -e "$f" ] || continue
    case "$f" in *.gz) zcat "$f" 2>/dev/null ;; *) cat "$f" ;; esac
  done | sed -n 's/^\([0-9-]\{10\}\) \([0-9:]\{8\}\).*Packages that will be upgraded: .*/\1T\2Z/p' | sort | tail -1
)"

pending="$(apt list --upgradable 2>/dev/null | grep -E '^[^/ ]+/[^ ]*-security' | cut -d/ -f1 | sort -u)"
held="$(apt-mark showhold 2>/dev/null | sort -u)"
reboot=false
[ -e "$R/var/run/reboot-required" ] && reboot=true

printf '{"host_id":%s,"hostname":%s,"role":%s,"os":%s,"kernel":%s' \
  "$(json_str "$host_id")" "$(json_str "$(hostname)")" "$(json_str "$ROLE")" "$(json_str "$os")" "$(json_str "$(uname -r)")"
printf ',"auto_security_updates":%s,"config_managed":%s' "$(json_str "$auto")" "$managed"
printf ',"last_security_update":%s,"last_unattended_run":%s,"package_lists_updated":%s' \
  "$(json_str "$last_update")" \
  "$(json_str "$(mtime_iso "$R/var/lib/apt/periodic/unattended-upgrades-stamp")")" \
  "$(json_str "$(mtime_iso "$R/var/lib/apt/periodic/update-success-stamp")")"
printf ',"pending_security_updates":%s,"pending_security_packages":%s' \
  "$(printf '%s\n' "$pending" | grep -c . || true)" "$(printf '%s\n' "$pending" | json_list)"
printf ',"held_packages":%s,"reboot_required":%s,"reboot_required_packages":%s' \
  "$(printf '%s\n' "$held" | json_list)" "$reboot" \
  "$(sort -u "$R/var/run/reboot-required.pkgs" 2>/dev/null | json_list)"
printf ',"collected_at":%s}\n' "$(json_str "$(date -u +%Y-%m-%dT%H:%M:%SZ)")"
