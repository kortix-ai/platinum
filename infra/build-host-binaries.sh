#!/usr/bin/env bash
# Build the host binaries (host-agent, cache-agent, invm-agent, pt-ka) for linux/amd64 via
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

# Pull the toolchain image with retries before building.
#
# A fleet roll otherwise depends on Docker Hub answering on the first try. On
# 2026-09-07 a production host roll died here — "received unexpected HTTP status:
# 500 Internal Server Error" pulling golang:1.22 — before a single host was
# touched. That is survivable when the roll is routine and unacceptable when the
# roll IS the fix for something urgent: the registry's bad minute becomes our
# outage. Three tries, backing off; if the image is already local this is a
# no-op.
GO_IMAGE="${GO_IMAGE:-golang:1.22}"
if ! docker image inspect "$GO_IMAGE" >/dev/null 2>&1; then
  for attempt in 1 2 3; do
    if docker pull "$GO_IMAGE"; then break; fi
    if [ "$attempt" = 3 ]; then
      echo "✗ could not pull $GO_IMAGE after 3 attempts — the registry is down, not this repo." >&2
      echo "  Nothing has been built and no host has been touched; retry the roll." >&2
      exit 1
    fi
    echo "▶ docker pull $GO_IMAGE failed (attempt ${attempt}/3) — retrying in $((attempt * 5))s" >&2
    sleep $((attempt * 5))
  done
fi
BUILD_OUT="$(mktemp -d "$REPO_ROOT/dist/.host-build.XXXXXX")"
trap 'rm -rf "$BUILD_OUT"' EXIT
docker run --rm \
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
  '

for binary in host-agent cache-agent invm-agent pt-ka; do
  test -s "$BUILD_OUT/$binary"
  mv "$BUILD_OUT/$binary" "dist/$binary"
done

sz() { stat -f%z "$1" 2>/dev/null || stat -c%s "$1"; }
echo "✓ host-agent ($(sz dist/host-agent) bytes), cache-agent ($(sz dist/cache-agent) bytes), invm-agent ($(sz dist/invm-agent) bytes), pt-ka ($(sz dist/pt-ka) bytes)"
