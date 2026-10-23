#!/usr/bin/env bash
# fstab-drop-stale.sh drops only absent UUID=/LABEL= entries that could hang a
# boot, keeps root mounts, nofail entries and anything mounted right now, backs
# up before writing, leaves an unchanged file untouched, and changes nothing
# when /dev cannot answer for devices.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
script="$here/../scripts/fstab-drop-stale.sh"
d="$(mktemp -d)"; trap 'rm -rf "$d"' EXIT
fail() { echo "FAIL: $*"; exit 1; }

cat >"$d/has" <<'EOF'
#!/usr/bin/env bash
case "$1" in UUID=present|LABEL=pt-data|UUID=root) exit 0 ;; *) exit 1 ;; esac
EOF
chmod +x "$d/has"
# Mounted right now: blkid cannot see its label, but the kernel has it mounted.
cat >"$d/mounted" <<'EOF'
#!/usr/bin/env bash
case "$1" in /var/platinum/mounted) exit 0 ;; *) exit 1 ;; esac
EOF
chmod +x "$d/mounted"
mkdir "$d/by-uuid"
export PT_FSTAB_HAS="$d/has" PT_FSTAB_MOUNTED="$d/mounted" PT_FSTAB_DEVDIR="$d/by-uuid"

printf '%s\n' \
  '# comment' \
  'UUID=gone	/data	ext4	defaults	0 2' \
  'UUID=gone	/	ext4	errors=remount-ro	0 1' \
  'UUID=gone2	/scratch	ext4	defaults,nofail	0 2' \
  'UUID=present	/boot	ext4	defaults	0 2' \
  'LABEL=pt-data /var/platinum/data xfs defaults 0 0' \
  'LABEL=pt-mounted /var/platinum/mounted xfs defaults 0 0' \
  'LABEL=gone /old xfs defaults 0 0' \
  '/var/platinum/data.xfs /var/platinum/data xfs loop,defaults 0 0' >"$d/fstab"

out="$(FSTAB="$d/fstab" bash "$script")"
grep -q '^# stale: UUID=gone is absent.*/data' "$d/fstab" || fail "absent /data entry kept"
grep -q '^# stale: LABEL=gone is absent.*/old' "$d/fstab" || fail "absent LABEL entry kept"
grep -q '^UUID=gone	/	ext4' "$d/fstab" || fail "root mount touched"
grep -q '^UUID=gone2	/scratch	ext4	defaults,nofail' "$d/fstab" || fail "nofail entry touched"
grep -q '^LABEL=pt-data /var/platinum/data' "$d/fstab" || fail "present entry touched"
grep -q '^LABEL=pt-mounted /var/platinum/mounted' "$d/fstab" || fail "mounted entry dropped"
grep -q '^/var/platinum/data.xfs ' "$d/fstab" || fail "path entry touched"
[ "$(echo "$out" | grep -c dropped)" = 2 ] || fail "expected 2 dropped lines, got: $out"
ls "$d"/fstab.bak-* >/dev/null 2>&1 || fail "no backup written"

# A clean file is left as it is: no backup, no rewrite.
printf 'UUID=present\t/boot\text4\tdefaults\t0 2\n' >"$d/clean"
before="$(stat -c %Y "$d/clean" 2>/dev/null || stat -f %m "$d/clean")"
FSTAB="$d/clean" bash "$script" >/dev/null
ls "$d"/clean.bak-* >/dev/null 2>&1 && fail "backup written for a clean file"
after="$(stat -c %Y "$d/clean" 2>/dev/null || stat -f %m "$d/clean")"
[ "$before" = "$after" ] || fail "clean file rewritten"

# /dev without its by-uuid links (prod node-4, 2026-10-23: a wiped devtmpfs)
# makes every device look absent; nothing may be dropped on that evidence.
printf 'LABEL=gone /old xfs defaults 0 0\n' >"$d/nodev"
out="$(FSTAB="$d/nodev" PT_FSTAB_DEVDIR="$d/no-such-dir" bash "$script")"
grep -q '^LABEL=gone /old' "$d/nodev" || fail "entry dropped while /dev could not answer"
ls "$d"/nodev.bak-* >/dev/null 2>&1 && fail "backup written while /dev could not answer"
echo "$out" | grep -q 'cannot be judged' || fail "no notice when /dev could not answer: $out"
echo "fstab-drop-stale: ok"
