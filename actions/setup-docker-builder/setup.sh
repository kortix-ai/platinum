#!/bin/bash
# actions/setup-docker-builder (and build-push-action, when no builder was
# set up first). Inputs in PB_*; writes `name` and `sticky` to $GITHUB_OUTPUT.
#
# Docker's data root is on the sticky disk when the runner has one
# (PT_STICKY_DISK, set by the image's run-job.sticky.sh), so all this has to
# do is reuse the same builder every run: with the docker-container driver,
# the BuildKit state volume buildx_buildkit_<name>0_state is in that data root
# and survives; the builder's container and buildx's own metadata (in the
# runner's ~/.docker, which does not) are made again.
set -euo pipefail
name="${PB_NAME:-platinum}"
driver="${PB_DRIVER:-docker-container}"
out="${GITHUB_OUTPUT:-/dev/null}"

if [[ ! "$name" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]*$ ]]; then
  echo "::error::setup-docker-builder: bad builder name '$name'"
  exit 1
fi

sticky=false
if [ -n "${PT_STICKY_DISK:-}" ]; then
  sticky=true
  echo "Sticky disk at $PT_STICKY_DISK: Docker's data root and BuildKit's cache persist across runs."
else
  echo "::notice title=No sticky disk::This runner has no Platinum sticky disk, so this build starts cold. Turn sticky disks on for this repository on the Platinum dashboard (Runners, Sticky disks)."
fi

docker buildx version
if [ "$driver" = docker ]; then
  # dockerd's embedded BuildKit: its cache is <data root>/buildkit.
  docker buildx use default
  name=default
else
  # Last run's container (stopped when the VM shut Docker down) holds no
  # state of its own; its state volume is kept by a plain rm (no -v).
  docker rm -f "buildx_buildkit_${name}0" >/dev/null 2>&1 || true
  docker buildx rm --keep-state "$name" >/dev/null 2>&1 || true
  args=(--name "$name" --driver docker-container --bootstrap --use)
  [ -z "${PB_FLAGS:-}" ] || args+=(--buildkitd-flags "$PB_FLAGS")
  if [ -n "${PB_CONFIG:-}" ]; then
    cfg="$(mktemp)"
    printf '%s\n' "$PB_CONFIG" > "$cfg"
    args+=(--buildkitd-config "$cfg")
  else
    # The image's Docker Hub mirror for buildx builders, when it has one.
    [ ! -s "$HOME/.docker/buildx/buildkitd.default.toml" ] || args+=(--buildkitd-config "$HOME/.docker/buildx/buildkitd.default.toml")
  fi
  docker buildx create "${args[@]}"
fi
docker buildx inspect "$name"
{ echo "name=$name"; echo "sticky=$sticky"; } >> "$out"
