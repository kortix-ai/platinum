#!/usr/bin/env bash
# Builds the GPU scrub image (./Dockerfile) on a GPU host and puts it where the
# host agent looks for it:
#
#   build-image.sh [/var/platinum/data/builds/gpu-scrub.ext4]      (as root)
#
# On the host, not in CI: the image holds NVIDIA's driver files, which come from
# the Ubuntu archive to each host and are not ours to hand out.
#
# Does nothing when the image there was built from these same files. The image is
# replaced in one step, so a scrub that is running keeps the file it opened. A
# build that fails leaves the last one in place, which still does its work, and
# is a warning; with no image there it is an error. So is a guest kernel other
# than the one the driver is built for.
#
# BUILD_WITH: podman or docker (default: the one that is here).
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
out="${1:-/var/platinum/data/builds/gpu-scrub.ext4}"
base=mirror.gcr.io/library/ubuntu:24.04
die() { echo "gpu-scrub: ERROR: $*" >&2; exit 1; }

. "$here/../scripts/kernel-lib.sh"
want="$(sed -n 's/^ARG KVER=//p' "$here/Dockerfile")-generic"
vmlinux="$(dirname "$(dirname "$out")")/templates/_kernel/vmlinux"
have="$(pt_guest_kver "$vmlinux" || true)"
[ "$have" = "$want" ] || die "the guest kernel here ($vmlinux) is ${have:-unreadable}, the scrub image's driver is built for $want"

mkdir -p "$(dirname "$out")"
exec 9>"$out.lock"
flock 9 # an install and a roll may both want to build it

inputs="$(cat "$here/Dockerfile" "$here/pt-gpu-scrub.c" | sha256sum | cut -c1-16)"
if [ -s "$out" ] && [ "$(cat "$out.inputs" 2>/dev/null || true)" = "$inputs" ]; then
  echo "gpu-scrub: $out is up to date ($inputs)"
  exit 0
fi

with="${BUILD_WITH:-$(command -v podman || command -v docker || true)}"
[ -n "$with" ] || die "no podman or docker to build with"
tag="localhost/pt-gpu-scrub:$inputs"
opts=(--no-cache --network host --build-arg "BASE=$base") # a cached apt index names packages that are gone
case "${with##*/}" in podman) opts+=(--layers=false) ;; esac # and leave none behind

box='' tmp="$out.new"
cleanup() {
  [ -z "$box" ] || "$with" rm -f "$box" >/dev/null 2>&1 || true
  "$with" rmi -f "$tag" >/dev/null 2>&1 || true
  rm -f "$tmp"
}
trap cleanup EXIT

build() {
  PULL_WITH="$with" bash "$here/../scripts/pull-public-image.sh" "$base" &&
    "$with" build "${opts[@]}" -t "$tag" "$here" &&
    # The image is one file and no program: a container is made to copy it from, never run.
    box="$("$with" create "$tag" none)" &&
    "$with" cp "$box:/gpu-scrub.ext4" "$tmp" && [ -s "$tmp" ]
}
if ! build; then
  [ -s "$out" ] || die "the build failed (above) and there is no earlier image"
  echo "gpu-scrub: WARN: the build failed (above); $out stays the one of $(cat "$out.inputs" 2>/dev/null || echo 'an unknown version')" >&2
  exit 0
fi
chmod 0644 "$tmp" # the scrub VM runs as a uid of its own and may only read it
sync "$tmp"
mv -f "$tmp" "$out"
echo "$inputs" > "$out.inputs"
echo "gpu-scrub: built $out ($inputs, $(du -m "$out" | cut -f1) MiB)"
