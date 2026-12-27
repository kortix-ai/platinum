#!/usr/bin/env bash
# Builds the GPU scrub image (./Dockerfile) on a GPU host, as
#
#   /var/platinum/data/builds/gpu-scrub-<version>.ext4
#
#   build-image.sh [--if-used] [/var/platinum/data/builds]      (as root)
#   build-image.sh --version
#
# The version is a hash of the files the image is made of. A host agent runs the
# one version it was built with (gpuScrubVersion) and no other, so an image is
# never replaced: the new agent's is put beside the one the running agent uses.
# It is there once this succeeds, and only then. A build that fails is an error,
# whatever older image there is.
#
# /install.sh --gpu runs it, and so does every host roll before it puts the new
# agent in place. --if-used is the roll's: do nothing on a host whose agent would
# not use the image, one with no GPU on vfio-pci or with its own PT_GPU_SCRUB_CMD.
#
# On the host, not in CI: the image holds NVIDIA's driver files, which come from
# the Ubuntu archive to each host and are not ours to hand out.
#
# Does nothing when that image is there and is still what was built. A guest
# kernel other than the one the driver is built for is an error.
#
# BUILD_WITH: podman or docker (default: the one that is here).
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
version="$(cat "$here/Dockerfile" "$here/pt-gpu-scrub.c" | sha256sum | cut -c1-16)"
if [ "${1:-}" = --version ]; then echo "$version"; exit 0; fi

if [ "${1:-}" = --if-used ]; then
  shift
  env="${PT_HOST_ENV:-/etc/platinum/host.env}"
  gpus="$(grep -l '^0x03' "${PT_GPU_SYSFS:-/sys}"/bus/pci/drivers/vfio-pci/*:*/class 2>/dev/null || true)"
  # GPU_PCIS may name a device of another class.
  if [ -z "$gpus" ] && ! grep -qE '^GPU_PCIS=.*[0-9a-fA-F]' "$env" 2>/dev/null; then exit 0; fi
  if grep -qE '^PT_GPU_SCRUB_CMD=.*/' "$env" 2>/dev/null; then echo "gpu-scrub: this host has its own PT_GPU_SCRUB_CMD"; exit 0; fi
fi

dir="${1:-/var/platinum/data/builds}"
out="$dir/gpu-scrub-$version.ext4"
agent="${PT_HOST_AGENT:-/usr/local/bin/host-agent}"
die() { echo "gpu-scrub: ERROR: $*" >&2; exit 1; }

. "$here/../scripts/kernel-lib.sh"
want="$(sed -n 's/^ARG KVER=//p' "$here/Dockerfile")-generic"
vmlinux="$(dirname "$dir")/templates/_kernel/vmlinux"
have="$(pt_guest_kver "$vmlinux" || true)"
[ "$have" = "$want" ] || die "the guest kernel here ($vmlinux) is ${have:-unreadable}, the scrub image's driver is built for $want"

mkdir -p "$dir"
exec 9>"$dir/.gpu-scrub.lock"
flock 9 # an install and a roll may both want to build it

# An image takes 300 MB. Kept: this one, and the one the agent in place was built with.
prune() {
  local f v
  for f in "$dir"/gpu-scrub-*.ext4; do
    v="${f##*/gpu-scrub-}"; v="${v%.ext4}"
    [ "$v" = "$version" ] || grep -qaF "$v" "$agent" 2>/dev/null || rm -f "$f" "$f.sha256"
  done
}

if [ -s "$out" ] && [ "$(cat "$out.sha256" 2>/dev/null)" = "$(sha256sum < "$out" | cut -c1-64)" ]; then
  prune
  echo "gpu-scrub: $out is there, sha256 $(cat "$out.sha256")"
  exit 0
fi

with="${BUILD_WITH:-$(command -v podman || command -v docker || true)}"
[ -n "$with" ] || die "no podman or docker to build with"
tag="localhost/pt-gpu-scrub:$version"
opts=(--no-cache --network host --build-arg "VERSION=$version")
case "${with##*/}" in podman) opts+=(--layers=false) ;; esac # leave none behind

box='' tmp="$out.new"
cleanup() {
  [ -z "$box" ] || "$with" rm -f "$box" >/dev/null 2>&1 || true
  "$with" rmi -f "$tag" >/dev/null 2>&1 || true
  rm -f "$tmp"
}
trap cleanup EXIT

# The base goes by its digest, so it is the same one from either registry.
digest="$(sed -n 's/^FROM ${REPO}@\(sha256:[0-9a-f]*\) .*/\1/p' "$here/Dockerfile")"
pull() {
  local try repo
  for try in 1 2 3; do
    for repo in mirror.gcr.io/library/ubuntu docker.io/library/ubuntu; do
      if "$with" pull -q "$repo@$digest" >/dev/null; then opts+=(--build-arg "REPO=$repo"); return 0; fi
    done
    [ "$try" = 3 ] || sleep $((try * 5))
  done
  return 1
}
pull || die "cannot pull the base image, ubuntu@$digest (above)"
"$with" build "${opts[@]}" -t "$tag" "$here" || die "the build failed (above)"
# The image is one file and no program: a container is made to copy it from, never run.
box="$("$with" create "$tag" none)"
"$with" cp "$box:/gpu-scrub.ext4" "$tmp"
[ -s "$tmp" ] || die "the build left no image"
chmod 0644 "$tmp" # the scrub VM runs as a uid of its own and may only read it
sync "$tmp"
sha256sum < "$tmp" | cut -c1-64 > "$out.sha256"
mv -f "$tmp" "$out"
prune
echo "gpu-scrub: built $out, sha256 $(cat "$out.sha256"), $(du -m "$out" | cut -f1) MiB"
