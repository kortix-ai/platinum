#!/usr/bin/env bash
# Build the host binaries (host-agent, cache-agent, invm-agent, pt-ka, pt-volfs) for linux/amd64 via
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
# The in-VM agent's version orders builds, so a host never puts an older agent
# into a guest than the one it runs (guest_agent_update.go): the commit time
# and sha of the last change to hosts/invm-agent, "<unix>-<sha12>". Tied to the
# agent's own source, not HEAD, so a commit that does not touch it builds the
# same bytes and moves no guest. Unstamped builds report "dev".
AGENT_TS=$(git log -1 --format=%ct -- hosts/invm-agent 2>/dev/null || true)
AGENT_SHA=$(git log -1 --format=%h --abbrev=12 -- hosts/invm-agent 2>/dev/null || true)
AGENT_VERSION="${AGENT_VERSION:-${AGENT_TS:-0}-${AGENT_SHA:-unknown}}"

echo "▶ building host binaries (linux/amd64, static) @ $VERSION"
mkdir -p dist
BUILD_OUT="$(mktemp -d "$REPO_ROOT/dist/.host-build.XXXXXX")"
trap 'rm -rf "$BUILD_OUT"' EXIT
# Platinum CI has no Docker bridge inside the guest. Other builders keep their
# existing default unless they explicitly select a network.
network=()
if [ -n "${PT_BUILD_DOCKER_NETWORK:-}" ]; then network=(--network "$PT_BUILD_DOCKER_NETWORK"); fi
docker run --rm \
  "${network[@]}" \
  -v "$REPO_ROOT":/src -w /src \
  -v "$BUILD_OUT":/out \
  -e GOCACHE=/tmp/gocache -e GOPATH=/tmp/go \
  -e VERSION="$VERSION" \
  -e AGENT_VERSION="$AGENT_VERSION" \
  -e CGO_ENABLED=0 -e GOOS=linux -e GOARCH=amd64 \
  public.ecr.aws/docker/library/golang:1.26.10 bash -euo pipefail -c '
    git config --global --add safe.directory /src || true
    cd hosts/host-agent && go build -buildvcs=false -ldflags="-s -w -X main.agentVersion=${VERSION}" -o /out/host-agent ./cmd/host-agent
    cd /src/hosts/host-agent && go build -buildvcs=false -ldflags="-s -w -X main.agentVersion=${VERSION}" -o /out/cache-agent ./cmd/cache-agent
    cd /src/hosts/invm-agent && go build -buildvcs=false -ldflags="-s -w -X main.agentVersion=${AGENT_VERSION}" -o /out/invm-agent ./cmd/invm-agent
    cd /src/hosts/pt-ka && go build -buildvcs=false -ldflags="-s -w" -o /out/pt-ka .
  '

# pt-volfs: the volume helper (userspace ext4 through libext2fs), C, linked
# statically so hosts need no e2fsprogs dev package. A host without it
# advertises volV=0 and never receives a volume mount or gateway role.
docker run --rm --platform linux/amd64 \
  "${network[@]}" \
  -v "$REPO_ROOT/hosts/host-agent/cmd/pt-volfs":/src:ro \
  -v "$BUILD_OUT":/out \
  public.ecr.aws/docker/library/debian:trixie-slim sh -ec '
    apt-get update -qq >/dev/null
    apt-get install -y -qq --no-install-recommends gcc make libc6-dev libext2fs-dev >/dev/null
    cp /src/main.c /src/Makefile /tmp/ && cd /tmp && make -s OUT=/out/pt-volfs
  '

for binary in host-agent cache-agent invm-agent pt-ka pt-volfs; do
  test -s "$BUILD_OUT/$binary"
  mv "$BUILD_OUT/$binary" "dist/$binary"
done

sz() { stat -f%z "$1" 2>/dev/null || stat -c%s "$1"; }
echo "✓ host-agent ($(sz dist/host-agent) bytes), cache-agent ($(sz dist/cache-agent) bytes), invm-agent ($(sz dist/invm-agent) bytes), pt-ka ($(sz dist/pt-ka) bytes), pt-volfs ($(sz dist/pt-volfs) bytes)"
