#!/usr/bin/env bash
# Build the host binaries (host-agent, cache-agent, invm-agent, pt-ka, pt-sharedfs, pt-volfs) for linux/amd64 via
# docker, statically linked (CGO disabled), with the host-agent stamped with the
# git version so `hosts.agent_version` reports a real sha (not "dev") and CP↔host
# drift is visible. Output → dist/.
#
# Shared by infra/deploy-bundle.sh AND .github/workflows/deploy-hosts.yml so the
# build is byte-for-byte identical regardless of who triggers it (no drift).
#
# VERSION is taken from the environment if set (deploy-bundle.sh passes its own),
# else computed from git here.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO_ROOT"

SHA=$(git rev-parse --short=12 HEAD 2>/dev/null || echo "unknown")
DIRTY=""
if [ -n "$(git status --porcelain 2>/dev/null | head -1)" ]; then DIRTY="-dirty"; fi
VERSION="${VERSION:-git:${SHA}${DIRTY}}"

echo "▶ building host binaries (linux/amd64, static) @ $VERSION"
mkdir -p dist
BUILD_OUT="$(mktemp -d "$REPO_ROOT/dist/.host-build.XXXXXX")"
trap 'rm -rf "$BUILD_OUT"' EXIT
# Platinum CI has no Docker bridge inside the guest. Other builders keep their
# existing default unless they explicitly select a network.
network=()
if [ -n "${PT_BUILD_DOCKER_NETWORK:-}" ]; then network=(--network "$PT_BUILD_DOCKER_NETWORK"); fi
# Pull each image before running it, three tries. A cold runner pulls both, and
# one transient registry error failed a whole staging deploy (deploy-cp
# 43703880553, 2026-11-15: "docker: failed to copy: local error: tls: bad record
# MAC" pulling golang). `docker run` does not retry its own pull.
pull() {
  local i
  for i in 1 2 3; do
    docker pull -q "$@" >/dev/null && return 0
    echo "docker pull $* failed (try $i of 3)" >&2
    [ "$i" = 3 ] || sleep $((i * 10))
  done
  return 1
}
GO_IMAGE=mirror.gcr.io/library/golang:1.26.10 # go.mod toolchains match it (infra/test/go-toolchain-pin.test.sh)
VOLFS_IMAGE=mirror.gcr.io/library/debian:trixie-slim
pull "$GO_IMAGE"
pull --platform linux/amd64 "$VOLFS_IMAGE"
docker run --rm \
  "${network[@]}" \
  -v "$REPO_ROOT":/src -w /src \
  -v "$BUILD_OUT":/out \
  -e GOCACHE=/tmp/gocache -e GOPATH=/tmp/go \
  -e VERSION="$VERSION" \
  -e CGO_ENABLED=0 -e GOOS=linux -e GOARCH=amd64 \
  "$GO_IMAGE" bash -euo pipefail -c '
    git config --global --add safe.directory /src || true
    cd hosts/host-agent && go build -buildvcs=false -ldflags="-s -w -X main.agentVersion=${VERSION}" -o /out/host-agent ./cmd/host-agent
    cd /src/hosts/host-agent && go build -buildvcs=false -ldflags="-s -w -X main.agentVersion=${VERSION}" -o /out/cache-agent ./cmd/cache-agent
    cd /src/hosts/invm-agent && go build -buildvcs=false -ldflags="-s -w" -o /out/invm-agent ./cmd/invm-agent
    cd /src/hosts/pt-ka && go build -buildvcs=false -ldflags="-s -w" -o /out/pt-ka .
    # pt-sharedfs: the shared-volume client (host-agent supervises one per volume,
    # PT_SHAREDFS_BIN) and the metadata service (pt-sharedfs metad).
    cd /src/hosts/sharedfs && go build -buildvcs=false -ldflags="-s -w -X main.version=${VERSION}" -o /out/pt-sharedfs ./cmd/sharedfs
  '

# pt-volfs: the volume helper (userspace ext4 through libext2fs), C, linked
# statically so hosts need no e2fsprogs dev package. A host without it
# advertises volV=0 and never receives a volume mount or gateway role.
docker run --rm --platform linux/amd64 \
  "${network[@]}" \
  -v "$REPO_ROOT/hosts/host-agent/cmd/pt-volfs":/src:ro \
  -v "$BUILD_OUT":/out \
  "$VOLFS_IMAGE" sh -ec '
    apt-get update -qq >/dev/null
    apt-get install -y -qq --no-install-recommends gcc make libc6-dev libext2fs-dev >/dev/null
    cp /src/main.c /src/Makefile /tmp/ && cd /tmp && make -s OUT=/out/pt-volfs
  '

for binary in host-agent cache-agent invm-agent pt-ka pt-sharedfs pt-volfs; do
  test -s "$BUILD_OUT/$binary"
  mv "$BUILD_OUT/$binary" "dist/$binary"
done

# pt-sharedfs-fdb: pt-sharedfs with the FoundationDB store, for the metad
# boxes only (CGO, libfdb_c pinned in infra/fdb/versions.env). Off unless
# asked for: hosts never run it, and the build above stays CGO-free.
if [ "${PT_BUILD_SHAREDFS_FDB:-0}" = 1 ]; then
  VERSION="$VERSION" bash "$REPO_ROOT/infra/fdb/build-sharedfs-fdb.sh"
fi

sz() { stat -f%z "$1" 2>/dev/null || stat -c%s "$1"; }
echo "✓ host-agent ($(sz dist/host-agent) bytes), cache-agent ($(sz dist/cache-agent) bytes), invm-agent ($(sz dist/invm-agent) bytes), pt-ka ($(sz dist/pt-ka) bytes), pt-sharedfs ($(sz dist/pt-sharedfs) bytes), pt-volfs ($(sz dist/pt-volfs) bytes)"
