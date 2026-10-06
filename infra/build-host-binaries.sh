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
  -e CGO_ENABLED=0 -e GOOS=linux -e GOARCH=amd64 \
  golang:1.22 bash -euo pipefail -c '
    git config --global --add safe.directory /src || true
    cd hosts/host-agent && go build -buildvcs=false -ldflags="-s -w -X main.agentVersion=${VERSION}" -o /out/host-agent ./cmd/host-agent
    cd /src/hosts/host-agent && go build -buildvcs=false -ldflags="-s -w -X main.agentVersion=${VERSION}" -o /out/cache-agent ./cmd/cache-agent
    cd /src/hosts/invm-agent && go build -buildvcs=false -ldflags="-s -w" -o /out/invm-agent ./cmd/invm-agent
    cd /src/hosts/pt-ka && go build -buildvcs=false -ldflags="-s -w" -o /out/pt-ka .
  '

# pt-volfs: the volume helper (userspace ext4 through libext2fs), C, linked
# statically so hosts need no e2fsprogs dev package. A host without it
# advertises volV=0 and never receives a volume mount or gateway role.
docker run --rm --platform linux/amd64 \
  "${network[@]}" \
  -v "$REPO_ROOT/hosts/host-agent/cmd/pt-volfs":/src:ro \
  -v "$BUILD_OUT":/out \
  debian:trixie-slim sh -ec '
    apt-get update -qq >/dev/null
    apt-get install -y -qq --no-install-recommends gcc make libc6-dev libext2fs-dev >/dev/null
    cp /src/main.c /src/Makefile /tmp/ && cd /tmp && make -s OUT=/out/pt-volfs
  '

for binary in host-agent cache-agent invm-agent pt-ka pt-volfs; do
  test -s "$BUILD_OUT/$binary"
  mv "$BUILD_OUT/$binary" "dist/$binary"
done

# Cloud Hypervisor is not built here: every host runs the one binary pinned in
# infra/ch/ch.pin, fetched and checked against its SHA-256. A copy already in
# dist/ (or PT_CH_BINARY, a local file) is used when it matches, so an operator
# can roll without network access to the release.
# shellcheck disable=SC1091
. infra/ch/ch.pin
sha256_of() { { sha256sum "$1" 2>/dev/null || shasum -a 256 "$1"; } | cut -d' ' -f1; }
ch_out="dist/cloud-hypervisor"
if [ -n "${PT_CH_BINARY:-}" ]; then
  cp "$PT_CH_BINARY" "$BUILD_OUT/cloud-hypervisor"
elif [ -s "$ch_out" ] && [ "$(sha256_of "$ch_out")" = "$CH_SHA256" ]; then
  cp "$ch_out" "$BUILD_OUT/cloud-hypervisor"
else
  # The release lives in a private repository; gh carries the credentials
  # (GH_TOKEN in CI, the operator's login on a laptop).
  command -v gh >/dev/null 2>&1 || { echo "cloud-hypervisor: no dist copy, no PT_CH_BINARY, and no gh to fetch $CH_URL"; exit 2; }
  tag="${CH_URL%/*}"; tag="${tag##*/}"
  gh release download "$tag" --repo kortix-ai/platinum --pattern cloud-hypervisor --dir "$BUILD_OUT" --clobber
fi
got="$(sha256_of "$BUILD_OUT/cloud-hypervisor")"
[ "$got" = "$CH_SHA256" ] || { echo "cloud-hypervisor sha256 $got does not match infra/ch/ch.pin ($CH_SHA256)"; exit 2; }
chmod 0755 "$BUILD_OUT/cloud-hypervisor"
mv "$BUILD_OUT/cloud-hypervisor" "$ch_out"

sz() { stat -f%z "$1" 2>/dev/null || stat -c%s "$1"; }
echo "✓ host-agent ($(sz dist/host-agent) bytes), cache-agent ($(sz dist/cache-agent) bytes), invm-agent ($(sz dist/invm-agent) bytes), pt-ka ($(sz dist/pt-ka) bytes), pt-volfs ($(sz dist/pt-volfs) bytes), cloud-hypervisor build $CH_BUILD (${CH_SHA256:0:12})"
