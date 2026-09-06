#!/usr/bin/env bash
# Build the only JuiceFS client allowed to expose Platinum's checkpoint socket.
# The result is deliberately an input to host deployment, never downloaded by a
# host from a release tag.
set -euo pipefail
repo=$(cd "$(dirname "$0")/.." && pwd)
runtime="$repo/infra/juicefs-runtime"
# shellcheck disable=SC1091
. "$runtime/runtime.lock"
patch="$runtime/$PATCH"
[ -f "$patch" ] && [ ! -L "$patch" ] || { echo 'missing runtime patch' >&2; exit 2; }
actual=$(sha256sum "$patch" | awk '{print $1}')
[ "$actual" = "$PATCH_SHA256" ] || { echo 'runtime patch digest mismatch' >&2; exit 2; }
engine=${CONTAINER_ENGINE:-}
if [ -z "$engine" ]; then
  if command -v podman >/dev/null; then engine=podman
  elif command -v docker >/dev/null; then engine=docker
  else echo 'docker or podman is required to build the pinned JuiceFS runtime' >&2; exit 2
  fi
fi
case "$engine" in docker|podman) command -v "$engine" >/dev/null || exit 2;; *) echo 'CONTAINER_ENGINE must be docker or podman' >&2; exit 2;; esac
work=$(mktemp -d "${TMPDIR:-/tmp}/platinum-juicefs-runtime.XXXXXX")
cleanup_runtime_workspace() {
  local status=$?
  trap - EXIT

  # A rootless container can leave its module caches with read-only ownership.
  # Try the ordinary, exact workspace removal first; only then let the same
  # pinned engine make the two known caches writable and remove them.
  if ! rm -rf -- "$work"; then
    if [ ! -d "$work" ] || [ -L "$work" ]; then
      printf 'warning: unable to cleanup runtime workspace: %s\n' "$work" >&2
    elif ! "$engine" run --rm --platform linux/amd64 --pull=never --network none -v "$work:/cleanup" "$GO_IMAGE" \
      sh -ec '
        for cache in /cleanup/gomod /cleanup/gocache; do
          [ -e "$cache" ] || continue
          [ -d "$cache" ] && [ ! -L "$cache" ] || exit 1
          chmod -R -- u+rwX "$cache"
          rm -rf -- "$cache"
        done
      '; then
      printf 'warning: unable to cleanup runtime workspace: %s\n' "$work" >&2
    elif ! rm -rf -- "$work"; then
      printf 'warning: unable to cleanup runtime workspace: %s\n' "$work" >&2
    fi
  fi
  return "$status"
}
trap cleanup_runtime_workspace EXIT
git clone --no-checkout "$UPSTREAM_REPOSITORY" "$work/src"
git -C "$work/src" checkout --detach "$UPSTREAM_COMMIT"
[ "$(git -C "$work/src" rev-parse HEAD)" = "$UPSTREAM_COMMIT" ] || { echo 'upstream source identity mismatch' >&2; exit 2; }
git -C "$work/src" apply --check "$patch"
git -C "$work/src" apply "$patch"
mkdir -p "$repo/dist"
out="$work/juicefs"
mkdir -p "$work/gomod" "$work/gocache"
# Resolve the immutable go.sum graph once, then compile offline. A missing sum
# or a transitive fetch during the build is a hard failure rather than drift.
"$engine" run --rm --platform linux/amd64 -v "$work/src:/src:ro" -v "$work/gomod:/go/pkg/mod" -v "$work/gocache:/root/.cache/go-build" -w /src \
  -e GOFLAGS=-mod=readonly -e GOMAXPROCS=2 "$GO_IMAGE" go mod download
"$engine" run --rm --platform linux/amd64 --network none -v "$work/src:/src:ro" -v "$work:/out" -v "$work/gomod:/go/pkg/mod" -v "$work/gocache:/root/.cache/go-build" -w /src \
  -e GOOS=linux -e GOARCH=amd64 -e GOFLAGS=-mod=readonly -e GOMAXPROCS=2 "$GO_IMAGE" \
  go build -trimpath -buildvcs=false -ldflags='-s -w' -o /out/juicefs .
[ -s "$out" ] && file "$out" | grep -q 'ELF 64-bit.*x86-64' || { echo 'invalid runtime output' >&2; exit 2; }
"$engine" run --rm --platform linux/amd64 --network none -v "$work:/out:ro" "$GO_IMAGE" \
  /out/juicefs platinum-control --capabilities | grep -Fq "\"runtimeAbi\":\"$RUNTIME_ABI\"" \
  || { echo 'runtime ABI self-check failed' >&2; exit 2; }
install -m 0755 "$out" "$repo/dist/juicefs"
(cd "$repo/dist" && sha256sum juicefs > juicefs.sha256)
