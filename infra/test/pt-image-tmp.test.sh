#!/bin/bash
# WHAT AN IMAGE SHIPS IN /tmp IS THERE IN THE SANDBOX, AS DOCKER SHOWS IT (2026-11-16).
#
# pt-init mounts a fresh /tmp at every boot (the pt-tmp block), which hid the
# image's own /tmp: a Terminal-Bench task that copies its documents to /tmp at
# build found none (Harbor integration build). template-from-docker.sh now moves
# the image's /tmp aside at build (pt-image-tmp block) and pt-init copies it into
# the fresh /tmp at boot (pt_tmp_seed in the pt-tmp block). This suite runs both
# exactly as the scripts embed them, against scratch directories:
#   1. build: every entry (hidden, nested, its mode, a symlink as a symlink)
#      moves to /var/lib/pt-image-tmp and /tmp ends empty; an empty /tmp or a
#      /tmp that is a symlink is left alone; an image symlink cannot send the
#      move outside the rootfs;
#   2. boot: the entries are copied into /tmp only when /tmp is a fresh mount,
#      /tmp is 1777 afterwards, and with no stash nothing happens.
set -u
cd "$(dirname "$0")/.."
fail=0
pass() { echo "  PASS $*"; }
bad() { echo "  FAIL $*"; fail=1; }

SCRIPT=${PT_INIT_SCRIPT:-scripts/template-from-docker.sh}
fn() { sed -n "/^$1() {/,/^}/p" "$SCRIPT"; }
STASH=$(sed -n '/^# >>> pt-image-tmp$/,/^# <<< pt-image-tmp$/p' "$SCRIPT")
[ -n "$STASH" ] || { echo "  FAIL $SCRIPT has no pt-image-tmp block"; exit 1; }
TMPBLOCK=$(sed -n '/^# >>> pt-tmp/,/^# <<< pt-tmp/p' "$SCRIPT")
SEED=$(printf '%s\n' "$TMPBLOCK" | sed -n '/^pt_tmp_seed=/p; /^pt_tmp_seed() {/,/^}/p')
printf '%s\n' "$SEED" | grep -q '^pt_tmp_seed() {' || { echo "  FAIL the pt-tmp block has no pt_tmp_seed"; exit 1; }
printf '%s\n' "$TMPBLOCK" | grep -q '; pt_tmp_seed ) &$' || bad "the pt-tmp block does not run pt_tmp_seed after the /tmp mount"

WORK=$(mktemp -d); trap 'rm -rf "$WORK"' EXIT
{ fn _rfs_resolve; fn rfs_d; echo 'log() { echo "log: $*" >&2; }'; printf '%s\n' "$STASH"; } > "$WORK/stash.sh"
tag="pt-image-tmp-test-$$-$RANDOM"   # a name no host has, to see an escape

# --- 1. build -------------------------------------------------------------------
# build <setup...>: a fresh rootfs, setup commands run inside it, then the block.
build() {
  rm -rf "$WORK/rfs"; mkdir -p "$WORK/rfs/etc" "$WORK/rfs/tmp"
  ( cd "$WORK/rfs" && for c in "$@"; do eval "$c"; done )
  WORK="$WORK" bash -c '. "$0"' "$WORK/stash.sh" 2>"$WORK/err"
}
build 'printf a > tmp/a.txt && chmod 0640 tmp/a.txt' 'printf h > tmp/.hidden' \
      'mkdir -p tmp/docs/sub && printf d > tmp/docs/sub/report.pdf' 'ln -s /etc/passwd tmp/link'
S="$WORK/rfs/var/lib/pt-image-tmp"
[ -z "$(ls -A "$WORK/rfs/tmp")" ] && pass "build: /tmp ends empty, so the mount hides nothing" || bad "build: /tmp still has $(ls -A "$WORK/rfs/tmp")"
[ "$(cat "$S/a.txt" 2>/dev/null)" = a ] && [ "$(stat -c %a "$S/a.txt")" = 640 ] && pass "build: a file moves with its mode" || bad "build: a.txt missing or mode changed"
[ -f "$S/.hidden" ] && [ -f "$S/docs/sub/report.pdf" ] && pass "build: hidden and nested entries move" || bad "build: hidden or nested entry missing"
[ -L "$S/link" ] && [ "$(readlink "$S/link")" = /etc/passwd ] && pass "build: a symlink moves as a symlink, never followed" || bad "build: the symlink was followed or lost"
[ "$(stat -c %a "$S")" = 700 ] && pass "build: the stash is 0700" || bad "build: stash mode $(stat -c %a "$S")"

build
[ ! -e "$WORK/rfs/var/lib/pt-image-tmp" ] && pass "build: an empty /tmp makes no stash" || bad "build: an empty /tmp made a stash"
build 'rm -rf tmp && mkdir -p var/tmp && printf x > var/tmp/x && ln -s var/tmp tmp'
[ -f "$WORK/rfs/var/tmp/x" ] && [ ! -e "$WORK/rfs/var/lib/pt-image-tmp" ] && pass "build: a /tmp that is a symlink is left alone" || bad "build: a symlinked /tmp was moved"
build 'printf a > tmp/a' "mkdir -p srv && ln -s /srv/$tag var"
[ -f "$WORK/rfs/srv/$tag/lib/pt-image-tmp/a" ] && [ ! -e "/srv/$tag" ] && pass "build: an image symlink on /var keeps the stash inside the rootfs" || bad "build: the stash left the rootfs or was not made"

# --- 2. boot --------------------------------------------------------------------
# The function as embedded, with its literal /tmp pointed at a scratch dir.
printf '%s\n' "$SEED" | sed "s#\"\$pt_tmp_seed/.\" /tmp/#\"\$pt_tmp_seed/.\" $WORK/boot/tmp/#; s#chmod 1777 /tmp\$#chmod 1777 $WORK/boot/tmp#" > "$WORK/seed.sh"
grep -q "$WORK/boot/tmp/" "$WORK/seed.sh" && grep -q "chmod 1777 $WORK/boot/tmp" "$WORK/seed.sh" || bad "could not point pt_tmp_seed at a scratch /tmp"
# boot <mounts line>: a fresh scratch /tmp, the stash from part 1, then pt_tmp_seed.
boot() {
  rm -rf "$WORK/boot"; mkdir -p "$WORK/boot/tmp"; chmod 0755 "$WORK/boot/tmp"
  printf '%s\n' "$1" > "$WORK/mounts"
  PT_TMP_SEED="$2" PT_TMP_MOUNTS="$WORK/mounts" sh -c '. "$0"; pt_tmp_seed' "$WORK/seed.sh"
}
build 'printf a > tmp/a.txt && chmod 0640 tmp/a.txt' 'printf h > tmp/.hidden' 'mkdir -p tmp/docs && printf d > tmp/docs/r.pdf'
boot "/dev/loop0 /tmp ext4 rw,nosuid,nodev,relatime 0 0" "$S"
[ "$(cat "$WORK/boot/tmp/a.txt" 2>/dev/null)" = a ] && [ "$(stat -c %a "$WORK/boot/tmp/a.txt")" = 640 ] \
  && [ -f "$WORK/boot/tmp/.hidden" ] && [ -f "$WORK/boot/tmp/docs/r.pdf" ] \
  && pass "boot: the image's /tmp is copied into the fresh mount, modes and hidden files kept" || bad "boot: entries not copied: $(ls -A "$WORK/boot/tmp")"
[ "$(stat -c %a "$WORK/boot/tmp")" = 1777 ] && pass "boot: /tmp is 1777 afterwards" || bad "boot: /tmp mode $(stat -c %a "$WORK/boot/tmp")"
[ -f "$S/a.txt" ] && pass "boot: the stash stays for the next boot" || bad "boot: the stash was consumed"
boot "/dev/vda / ext4 rw 0 0" "$S"
[ -z "$(ls -A "$WORK/boot/tmp")" ] && pass "boot: with no fresh /tmp mount, nothing is copied into the rootfs's /tmp" || bad "boot: copied without a /tmp mount"
boot "/dev/loop0 /tmp ext4 rw 0 0" "$WORK/no-such-stash"
[ -z "$(ls -A "$WORK/boot/tmp")" ] && pass "boot: no stash, nothing happens" || bad "boot: something appeared without a stash"

[ "$fail" = 0 ] && echo "pt-image-tmp: all passed" || echo "pt-image-tmp: FAILED"
exit "$fail"
