#!/usr/bin/env bash
# Builds the builder image (./Dockerfile) on a host, as
#
#   /var/platinum/data/builds/build-vm-<version>.ext4
#
#   build-image.sh [--if-used] [/var/platinum/data/builds]      (as root)
#   build-image.sh --version
#
# The version is a hash of the Dockerfile. A host agent uses the one version it was
# built with, so an image is never replaced: the new agent's is put beside the one
# the running agent uses. It is there once this succeeds, and only then.
#
# template-from-docker.sh bakes it, as it bakes every template: that puts the
# host's own init, in-VM agent and modules into it.
#
# --if-used is a host roll's: do nothing on a host that builds without a VM
# (no PT_BUILD_VM=1 in host.env).
#
# BUILD_WITH: podman (default). PT_BAKE: the bake, for the tests.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
version="$(sha256sum < "$here/Dockerfile" | cut -c1-16)"
if [ "${1:-}" = --version ]; then echo "$version"; exit 0; fi
if [ "${1:-}" = --if-used ]; then
  shift
  grep -qx 'PT_BUILD_VM=1' "${PT_HOST_ENV:-/etc/platinum/host.env}" 2>/dev/null || exit 0
fi

dir="${1:-/var/platinum/data/builds}"
out="$dir/build-vm-$version.ext4"
agent="${PT_HOST_AGENT:-/usr/local/bin/host-agent}"
with="${BUILD_WITH:-podman}"
bake="${PT_BAKE:-$here/../scripts/template-from-docker.sh}"
name="_build-vm" # no template's: the control plane's names start with a letter or a digit
baked="$(dirname "$dir")/templates/$name"
die() { echo "build-vm: ERROR: $*" >&2; exit 1; }

mkdir -p "$dir"
exec 9>"$dir/.build-vm.lock"
flock 9 # an install and a roll may both want to build it

# Kept: this one, and the one the agent in place was built with.
prune() {
  local f v
  for f in "$dir"/build-vm-*.ext4; do
    v="${f##*/build-vm-}"; v="${v%.ext4}"
    [ "$v" = "$version" ] || grep -qaF "$v" "$agent" 2>/dev/null || rm -f "$f" "$f.sha256"
  done
}

if [ -s "$out" ] && [ "$(cat "$out.sha256" 2>/dev/null)" = "$(sha256sum < "$out" | cut -c1-64)" ]; then
  prune
  echo "build-vm: $out is there, sha256 $(cat "$out.sha256")"
  exit 0
fi

tag="localhost/pt-build-vm:$version"
cleanup() {
  "$with" rmi -f "$tag" >/dev/null 2>&1 || true
  rm -rf "$baked"
}
trap cleanup EXIT

# The base goes by its digest, so it is the same one from either registry.
digest="$(sed -n 's/^FROM ${REPO}@\(sha256:[0-9a-f]*\)$/\1/p' "$here/Dockerfile")"
from=''
for try in 1 2 3; do
  for repo in mirror.gcr.io/library/ubuntu docker.io/library/ubuntu; do
    if "$with" pull -q "$repo@$digest" >/dev/null; then from="$repo"; break 2; fi
  done
  [ "$try" = 3 ] || sleep $((try * 5))
done
[ -n "$from" ] || die "cannot pull the base image, ubuntu@$digest (above)"

"$with" build --no-cache --layers=false --network host --build-arg "REPO=$from" -t "$tag" "$here" || die "the build failed (above)"
rm -rf "$baked"
bash "$bake" "$tag" "$name" --skip-pull --size-mb auto --entrypoint none --kernel-modules runtime || die "the bake failed (above)"
[ -s "$baked/rootfs.ext4" ] || die "the bake left no image"
sync "$baked/rootfs.ext4"
sha256sum < "$baked/rootfs.ext4" | cut -c1-64 > "$out.sha256"
mv -f "$baked/rootfs.ext4" "$out"
prune
echo "build-vm: built $out, sha256 $(cat "$out.sha256"), $(du -m "$out" | cut -f1) MiB"
