#!/bin/bash
# AN IMAGE'S WORKDIR EXISTS IN THE SANDBOX, AND IS MADE INSIDE THE ROOTFS (2026-11-16).
#
# Docker gives a container its WORKDIR even when no layer created it. A build
# host's buildah leaves a final `WORKDIR /app` with no later step out of the
# image, so the sandbox had no /app (Harbor integration build, Terminal-Bench
# images built from their Dockerfiles). template-from-docker.sh now creates
# Config.WorkingDir in the rootfs, through rfs_d. This suite runs the script's
# own _rfs_resolve, rfs_d and pt-image-workdir block against a scratch rootfs:
#   1. a missing WORKDIR is created; `/` and an empty one create nothing;
#   2. an image symlink or `..` in the path never leaves the rootfs: an absolute
#      link restarts at the rootfs root, `..` stops there.
set -u
cd "$(dirname "$0")/.."
fail=0
pass() { echo "  PASS $*"; }
bad() { echo "  FAIL $*"; fail=1; }

SCRIPT=${PT_INIT_SCRIPT:-scripts/template-from-docker.sh}
fn() { sed -n "/^$1() {/,/^}/p" "$SCRIPT"; }
BLOCK=$(sed -n '/^  # >>> pt-image-workdir$/,/^  # <<< pt-image-workdir$/p' "$SCRIPT")
[ -n "$BLOCK" ] || { echo "  FAIL $SCRIPT has no pt-image-workdir block"; exit 1; }
for f in _rfs_resolve rfs_d; do [ -n "$(fn $f)" ] || { echo "  FAIL $SCRIPT has no $f"; exit 1; }; done

WORK=$(mktemp -d); trap 'rm -rf "$WORK"' EXIT
{ fn _rfs_resolve; fn rfs_d; echo 'log() { echo "log: $*" >&2; }'; printf '%s\n' "$BLOCK"; } > "$WORK/block.sh"
# Names no host has, so a write that escaped the rootfs would be visible.
tag="pt-workdir-test-$$-$RANDOM"
host_has() { [ -e "/$tag" ] || [ -e "/tmp/$tag" ] || [ -e "/srv/$tag" ]; }

# run <workdir> [setup...]: a fresh rootfs, optional setup commands run inside it, then the block.
run() {
  local wd="$1"; shift
  rm -rf "$WORK/rfs"; mkdir -p "$WORK/rfs/etc" "$WORK/rfs/srv"
  ( cd "$WORK/rfs" && for c in "$@"; do eval "$c"; done )
  WORK="$WORK" IMG_WORKDIR="$wd" bash -c '. "$0"' "$WORK/block.sh" 2>"$WORK/err"
}

run /app;                               [ -d "$WORK/rfs/app" ] && pass "a missing WORKDIR /app is created" || bad "/app was not created"
run /opt/task/work;                     [ -d "$WORK/rfs/opt/task/work" ] && pass "a nested WORKDIR is created with its parents" || bad "/opt/task/work missing"
run /;                                  [ -z "$(ls -A "$WORK/rfs" | grep -v -x -e etc -e srv)" ] && pass "WORKDIR / creates nothing" || bad "WORKDIR / created something"
run '';                                 [ -z "$(ls -A "$WORK/rfs" | grep -v -x -e etc -e srv)" ] && pass "no WORKDIR creates nothing" || bad "an empty WORKDIR created something"
run /app 'mkdir app && touch app/keep'; [ -f "$WORK/rfs/app/keep" ] && pass "an existing WORKDIR is left as it is" || bad "an existing WORKDIR lost its content"

run "/app" "ln -s /srv/$tag app"
[ -d "$WORK/rfs/srv/$tag" ] && ! host_has && pass "an absolute image link is followed inside the rootfs" \
  || bad "absolute link: rootfs has srv/$tag=$( [ -d "$WORK/rfs/srv/$tag" ] && echo yes || echo no ), host touched=$(host_has && echo YES || echo no)"
run "/app" "ln -s ../../../../../../$tag app"
[ -d "$WORK/rfs/$tag" ] && ! host_has && pass "a relative link climbing out stops at the rootfs root" \
  || bad "relative link escaped or was not created"
run "/../../../../tmp/$tag"
[ -d "$WORK/rfs/tmp/$tag" ] && ! host_has && pass "\`..\` in WORKDIR stops at the rootfs root" \
  || bad "\`..\` escaped or was not created"

[ "$fail" = 0 ] && echo "pt-image-workdir: all passed" || echo "pt-image-workdir: FAILED"
exit "$fail"
