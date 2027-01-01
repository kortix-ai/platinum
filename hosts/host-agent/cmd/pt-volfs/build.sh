#!/usr/bin/env bash
# Build a static linux/amd64 pt-volfs in a container, from any machine.
# Usage: cmd/pt-volfs/build.sh [out-path]   (default: ./pt-volfs-linux-amd64)
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
out="${1:-$PWD/pt-volfs-linux-amd64}"
# Empty positional arguments are safe with Bash 3.2 nounset; empty arrays are not.
set --
if [ -n "${PT_BUILD_DOCKER_NETWORK:-}" ]; then set -- --network "$PT_BUILD_DOCKER_NETWORK"; fi
image=mirror.gcr.io/library/debian:trixie-slim
docker image inspect "$image" >/dev/null 2>&1 || bash "$here/../../../../infra/scripts/pull-public-image.sh" --platform linux/amd64 "$image"
docker run --rm "$@" --platform linux/amd64 -v "$here":/src:ro -v "$(dirname "$out")":/out "$image" sh -ec '
  apt-get update -qq >/dev/null
  apt-get install -y -qq --no-install-recommends gcc make libc6-dev libext2fs-dev >/dev/null
  cp /src/main.c /src/Makefile /tmp/ && cd /tmp && make -s OUT=/out/'"$(basename "$out")"'
'
echo "built $out"
