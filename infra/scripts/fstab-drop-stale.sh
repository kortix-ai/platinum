#!/usr/bin/env bash
# Comment out /etc/fstab entries whose device no longer exists, so a reboot
# cannot hang on them.
#
# Prod 2026-10-19, node-1 (51.158.248.121): the Scaleway install mounted its
# data partition at /data (ext4, UUID=7c7cce66-...). setup-data-raid0.sh later
# rebuilt that space as the xfs `pt-data` array at /var/platinum/data, and the
# /data line stayed. Without `nofail`, systemd waits 90 s for the missing UUID,
# fails local-fs.target and stops in emergency mode: no sshd, no host-agent,
# no heartbeat. Two boots of that host ended there, and every host built the
# same way would end there on its next reboot.
#
# An entry is dropped only when it names its device by UUID= or LABEL=, that
# device is absent, and it is neither a root mount (/, /boot, /boot/efi) nor
# already `nofail`. The file is backed up first and rewritten only when
# something changed. Prints one line per dropped entry.
#
# Test seams: FSTAB (path), PT_FSTAB_HAS (a command that exits 0 when its
# argument, `UUID=x` or `LABEL=x`, names a present device).
set -euo pipefail
fstab="${FSTAB:-/etc/fstab}"
has() {
  if [ -n "${PT_FSTAB_HAS:-}" ]; then "$PT_FSTAB_HAS" "$1"; return; fi
  case "$1" in
    UUID=*)  blkid -U "${1#UUID=}" >/dev/null 2>&1 ;;
    LABEL=*) blkid -L "${1#LABEL=}" >/dev/null 2>&1 ;;
    *) return 0 ;;
  esac
}
[ -f "$fstab" ] || exit 0
tmp="$(mktemp)"; trap 'rm -f "$tmp"' EXIT
changed=0
while IFS= read -r line || [ -n "$line" ]; do
  read -r dev mp _ opts _ <<<"$line" || true
  case "$dev" in
    UUID=*|LABEL=*)
      case "$mp" in /|/boot|/boot/efi) ;; *)
        if [[ ",$opts," != *,nofail,* ]] && ! has "$dev"; then
          printf '# stale: %s is absent, so a boot would hang on it (fstab-drop-stale.sh): %s\n' "$dev" "$line" >>"$tmp"
          echo "fstab: dropped stale $dev $mp"
          changed=1
          continue
        fi ;;
      esac ;;
  esac
  printf '%s\n' "$line" >>"$tmp"
done <"$fstab"
[ "$changed" = 1 ] || exit 0
cp -a "$fstab" "$fstab.bak-$(date -u +%Y%m%dT%H%M%SZ)"
cat "$tmp" >"$fstab"
