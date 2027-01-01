#!/usr/bin/env bash
# setup-data-dir.sh's fstab helpers: a commented-out data entry does not count
# as present, and an uncommented loop entry whose image file is gone is
# commented out (it would make the data mount fail), while a live one is kept.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
script="$here/../scripts/setup-data-dir.sh"
d="$(mktemp -d)"; trap 'rm -rf "$d"' EXIT
fail() { echo "FAIL: $*"; exit 1; }
warn() { :; }
touch "$d/live.xfs"
{
  echo "UUID=root / ext4 defaults 0 1"
  echo "#/var/platinum/data.xfs /var/platinum/data xfs loop,defaults 0 0"
  echo "$d/gone.xfs /var/platinum/data xfs loop,defaults 0 0"
} >"$d/fstab"
export FSTAB="$d/fstab"
# Load only the helper functions, not the script's side effects.
eval "$(sed -n '/^fstab_has_data_entry()/,/^}/p;/^fstab_drop_missing_data_images()/,/^}/p' "$script")"

fstab_has_data_entry /var/platinum/data.xfs && fail "commented-out entry counted as present"
fstab_has_data_entry "$d/gone.xfs" || fail "uncommented entry not seen"
fstab_drop_missing_data_images
fstab_has_data_entry "$d/gone.xfs" && fail "stale loop entry for a missing image kept"
grep -q '^UUID=root / ' "$d/fstab" || fail "root entry lost"
echo "$d/live.xfs /var/platinum/data xfs loop 0 0" >> "$d/fstab"
fstab_drop_missing_data_images
fstab_has_data_entry "$d/live.xfs" || fail "entry with an existing image was dropped"
echo PASS
