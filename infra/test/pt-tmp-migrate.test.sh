#!/bin/bash
# pt-tmp-migrate.sh brings a guest booted before the disk-backed /tmp onto it.
#
# It rewrites /sbin/pt-init so the next cold boot mounts /tmp on disk, and
# never remounts a live /tmp. The script travels over exec as one command
# string, so every case runs it that way: `sh -c "$(cat …)"`, no file, no $0.
set -u
cd "$(dirname "$0")/.."
fail=0
pass() { echo "  PASS $*"; }
bad() { echo "  FAIL $*"; fail=1; }
block() { sed -n '/^# >>> pt-tmp/,/^# <<< pt-tmp/p' "$1"; }
MIGRATE=$(cat scripts/pt-tmp-migrate.sh)
if [ "$(block scripts/pt-tmp-migrate.sh)" = "$(block scripts/template-from-docker.sh)" ]; then
  pass "the migration carries the same pt-tmp block as new templates"
else bad "the pt-tmp block in pt-tmp-migrate.sh differs from template-from-docker.sh"; fi

WORK=$(mktemp -d); trap 'rm -rf "$WORK"' EXIT
OLD='mount -t tmpfs -o size=50%,mode=1777,nosuid,nodev tmpfs /tmp 2>/dev/null'
# /tmp is not a tmpfs here, so no case starts a sweeper on the test host.
printf '/dev/vda / ext4 rw 0 0\n/dev/vda /tmp ext4 rw 0 0\n' > "$WORK/mounts"
migrate() { PT_INIT="$WORK/pt-init" PT_MOUNTS="$WORK/mounts" sh -c "$MIGRATE" 2>&1; }

# A pt-init as templates baked it from 2026-05-26 until the disk-backed /tmp.
printf '#!/bin/sh\nmount -t proc proc /proc 2>/dev/null\nmkdir -p /tmp /run /var/log\n%s\nip link set lo up 2>/dev/null\n' "$OLD" > "$WORK/pt-init"
chmod 0750 "$WORK/pt-init"
out=$(migrate); rc=$?
[ "$rc" = 0 ] && pass "an old pt-init migrates (exit 0)" || bad "migration exited $rc: $out"
grep -q '^pt-init: patched' <<<"$out" && pass "it says it patched pt-init" || bad "unexpected output: $out"
grep -qxF -- "$OLD" "$WORK/pt-init" && bad "the tmpfs line is still there" || pass "the tmpfs line is gone"
[ "$(block "$WORK/pt-init")" = "$(block scripts/template-from-docker.sh)" ] && pass "the pt-tmp block took its place, byte for byte" || bad "the patched pt-init does not carry the template's block"
{ head -3 "$WORK/pt-init"; tail -1 "$WORK/pt-init"; } | diff -q - <(printf '#!/bin/sh\nmount -t proc proc /proc 2>/dev/null\nmkdir -p /tmp /run /var/log\nip link set lo up 2>/dev/null\n') >/dev/null \
  && pass "every other line is untouched" || bad "lines around the block changed"
sh -n "$WORK/pt-init" && pass "the patched pt-init is valid sh" || bad "the patched pt-init does not parse"
# The block builds /tmp in the background; an old pt-init starts invm-agent
# without waiting for it, so the migration must wait right after the block.
[ "$(sed -n '/^# <<< pt-tmp/{n;p;}' "$WORK/pt-init")" = 'wait "$PT_TMP_PID" 2>/dev/null' ] \
  && pass "a migrated pt-init waits for /tmp right after the block" || bad "a migrated pt-init does not wait for the background /tmp build"
[ "$(stat -c %a "$WORK/pt-init" 2>/dev/null || stat -f %Lp "$WORK/pt-init")" = 750 ] && pass "its mode is kept" || bad "its mode changed"
[ -z "$(ls "$WORK" | grep -F 'pt-init.pt-tmp.')" ] && pass "no temporary file is left beside it" || bad "a temporary file was left behind"

# Running it again changes nothing.
before=$(cksum < "$WORK/pt-init")
out=$(migrate)
[ "$(cksum < "$WORK/pt-init")" = "$before" ] && grep -q 'already mounts /tmp on disk' <<<"$out" \
  && pass "a second run leaves pt-init as it is" || bad "a second run changed pt-init: $out"

# A pt-init this script does not recognise is never rewritten.
printf '#!/bin/sh\nmkdir -p /tmp\nexec /sbin/init\n' > "$WORK/pt-init"
before=$(cksum < "$WORK/pt-init")
out=$(migrate)
[ "$(cksum < "$WORK/pt-init")" = "$before" ] && grep -q 'left alone' <<<"$out" \
  && pass "a pt-init without the tmpfs line is left alone" || bad "an unrecognised pt-init was changed: $out"

# Two tmpfs lines is not a shape any template built; do not guess.
printf '#!/bin/sh\n%s\n%s\n' "$OLD" "$OLD" > "$WORK/pt-init"
before=$(cksum < "$WORK/pt-init")
migrate >/dev/null
[ "$(cksum < "$WORK/pt-init")" = "$before" ] && pass "an ambiguous pt-init is left alone" || bad "an ambiguous pt-init was changed"

# A disk-backed /tmp from before 2026-11-04 is mounted with discard: its
# discards reached / as punch holes while vold held / frozen. The migration
# drops discard live (a remount keeps open files) and from pt-init.
mkdir -p "$WORK/bin"
printf '#!/bin/sh\necho "$*" >> "%s/mount.log"\n' "$WORK" > "$WORK/bin/mount"; chmod +x "$WORK/bin/mount"
printf '#!/bin/sh\n# >>> pt-tmp\ntrue \\\n    && mount -t ext4 -o loop,discard,relatime,nosuid,nodev "$pt_tmp_img" /tmp \\\n    && chmod 1777 /tmp\n# <<< pt-tmp\n' > "$WORK/pt-init"
printf '/dev/vda / ext4 rw 0 0\n/dev/loop0 /tmp ext4 rw,nosuid,nodev,relatime,discard 0 0\n' > "$WORK/mounts"
out=$(PATH="$WORK/bin:$PATH" migrate)
grep -qx -- '-o remount,nodiscard /tmp' "$WORK/mount.log" 2>/dev/null && grep -q 'discard dropped' <<<"$out" \
  && pass "a /tmp mounted with discard is remounted without it, live" || bad "discard was not dropped: $out"
grep -q 'loop,discard,relatime' "$WORK/pt-init" && bad "pt-init still mounts /tmp with discard" || pass "pt-init mounts /tmp without discard from the next boot"
rm -f "$WORK/mount.log"
printf '/dev/vda / ext4 rw 0 0\n/dev/loop0 /tmp ext4 rw,nosuid,nodev,relatime 0 0\n' > "$WORK/mounts"
PATH="$WORK/bin:$PATH" migrate >/dev/null
[ ! -e "$WORK/mount.log" ] && pass "a /tmp without discard is not remounted" || bad "a /tmp without discard was remounted"
printf '/dev/vda / ext4 rw 0 0\n/dev/vda /tmp ext4 rw 0 0\n' > "$WORK/mounts"

# The host agent runs this script after every restore and resume, from a copy
# go:embed can reach (it cannot leave the host-agent module).
if cmp -s scripts/pt-tmp-migrate.sh ../hosts/host-agent/cmd/host-agent/pt-tmp-migrate.sh; then pass "the host agent embeds this script byte for byte"
else bad "hosts/host-agent/cmd/host-agent/pt-tmp-migrate.sh differs from infra/scripts/pt-tmp-migrate.sh"; fi
if grep -q 'sleep 0.2' scripts/pt-tmp-migrate.sh; then pass "the sweeper launch lingers so setsid lands before exec kills the group"
else bad "the sweeper launch returns before setsid can land"; fi

exit $fail
