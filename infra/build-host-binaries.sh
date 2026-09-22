#!/usr/bin/env bash
# Build the host binaries (host-agent, cache-agent, storage-agent, invm-agent, pt-ka) for linux/amd64 via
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
docker run --rm \
  -v "$REPO_ROOT":/src -w /src \
  -v "$BUILD_OUT":/out \
  -e GOCACHE=/tmp/gocache -e GOPATH=/tmp/go \
  -e VERSION="$VERSION" \
  -e CGO_ENABLED=0 -e GOOS=linux -e GOARCH=amd64 \
  golang:1.22 bash -euo pipefail -c '
    git config --global --add safe.directory /src || true
    cd hosts/host-agent && go build -buildvcs=false -ldflags="-s -w -X main.agentVersion=${VERSION}" -o /out/host-agent ./cmd/host-agent
    cd /src/hosts/host-agent && go build -buildvcs=false -ldflags="-s -w -X main.agentVersion=${VERSION}" -o /out/cache-agent ./cmd/cache-agent
    cd /src/hosts/host-agent && go build -buildvcs=false -ldflags="-s -w -X main.agentVersion=${VERSION}" -o /out/storage-agent ./cmd/storage-agent
    cd /src/hosts/invm-agent && go build -buildvcs=false -ldflags="-s -w" -o /out/invm-agent ./cmd/invm-agent
    cd /src/hosts/pt-ka && go build -buildvcs=false -ldflags="-s -w" -o /out/pt-ka .
  '

for binary in host-agent cache-agent storage-agent invm-agent pt-ka; do
  test -s "$BUILD_OUT/$binary"
  mv "$BUILD_OUT/$binary" "dist/$binary"
done

sz() { stat -f%z "$1" 2>/dev/null || stat -c%s "$1"; }
echo "✓ host-agent ($(sz dist/host-agent) bytes), cache-agent ($(sz dist/cache-agent) bytes), storage-agent ($(sz dist/storage-agent) bytes), invm-agent ($(sz dist/invm-agent) bytes), pt-ka ($(sz dist/pt-ka) bytes)"
