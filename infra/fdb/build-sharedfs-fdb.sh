#!/usr/bin/env bash
# Build pt-sharedfs with the FoundationDB store (-tags fdb) for linux/amd64:
# dist/pt-sharedfs-fdb. Only the metad boxes run it; hosts keep the static,
# CGO-free dist/pt-sharedfs from infra/build-host-binaries.sh, which calls
# this when PT_BUILD_SHAREDFS_FDB=1.
#
# Reproducible: the Go image is the one build-host-binaries.sh pins (same
# toolchain, same image, already pulled for the host build); libfdb_c and its
# headers come from the foundationdb-clients package pinned in
# infra/fdb/versions.sh (checked by sha256 before use), the package the boxes
# install. The image's glibc is newer than Ubuntu 24.04's (2.39), so
# the build fails unless every glibc symbol the binary needs is <= 2.39.
# The binary links libfdb_c.so dynamically: the box's foundationdb-clients
# package (same version, install-fdb-box.sh) provides it at /usr/lib/libfdb_c.so.
#
#   VERSION=git:abc infra/fdb/build-sharedfs-fdb.sh     # default: git sha
#   PT_FDB_CACHE=dir                                    # downloads (default dist/.fdb-cache)
#   infra/fdb/build-sharedfs-fdb.sh --native            # no docker: this machine's
#       Go and C compiler, linux/amd64 only (CI's Go lane builds it this way)
set -euo pipefail

# Inside the build environment (the container, or this machine with --native):
# $1 = the directory holding the pinned clients package, $2 = the output directory.
build_inner() {
  local assets=$1 out=$2 work newest
  work=$(mktemp -d)
  dpkg-deb -x "$assets/$FDB_CLIENTS_DEB" "$work"
  if [ ! -f "$work/usr/include/foundationdb/fdb_c.h" ] || [ ! -f "$work/usr/lib/libfdb_c.so" ]; then
    echo "$FDB_CLIENTS_DEB has no fdb_c.h or libfdb_c.so" >&2; return 1
  fi
  CGO_ENABLED=1 GOOS=linux GOARCH=amd64 CGO_CFLAGS="-I$work/usr/include" CGO_LDFLAGS="-L$work/usr/lib" \
    go build -buildvcs=false -trimpath -tags fdb \
      -ldflags="-s -w -X main.version=${VERSION}+fdb${FDB_VERSION}" \
      -o "$out/pt-sharedfs-fdb" ./cmd/sharedfs
  rm -rf "$work"
  # It must link libfdb_c (a build without the tag would not), and need no
  # glibc newer than the boxes have.
  readelf -d "$out/pt-sharedfs-fdb" | grep -q 'NEEDED.*\[libfdb_c.so\]' \
    || { echo "pt-sharedfs-fdb does not link libfdb_c.so" >&2; return 1; }
  newest=$(objdump -T "$out/pt-sharedfs-fdb" | grep -o 'GLIBC_[0-9.]*' | sed 's/GLIBC_//' | sort -uV | tail -1)
  if [ "$(printf '%s\n%s\n' "$newest" "$MAX_GLIBC" | sort -V | tail -1)" != "$MAX_GLIBC" ]; then
    echo "pt-sharedfs-fdb needs GLIBC_$newest, newer than the boxes have ($MAX_GLIBC)" >&2; return 1
  fi
  echo "pt-sharedfs-fdb links libfdb_c.so; newest glibc symbol GLIBC_$newest"
}

if [ "${1:-}" = --inner ]; then
  cd /src/hosts/sharedfs
  build_inner /fdb /out
  exit 0
fi

REPO_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$REPO_ROOT"
FDB_LOG_TAG=build-sharedfs-fdb
# shellcheck source=infra/fdb/lib.sh
. "$REPO_ROOT/infra/fdb/lib.sh"

SHA=$(git rev-parse --short=12 HEAD 2>/dev/null || echo unknown)
DIRTY=""
if [ -n "$(git status --porcelain 2>/dev/null | head -1)" ]; then DIRTY="-dirty"; fi
VERSION="${VERSION:-git:${SHA}${DIRTY}}"

GO_IMAGE=$(sed -n 's#^GO_IMAGE=\([^ ]*golang:[0-9][0-9.]*\).*#\1#p' "$REPO_ROOT/infra/build-host-binaries.sh")
[ -n "$GO_IMAGE" ] || fdb_die "could not read GO_IMAGE from infra/build-host-binaries.sh"
# Ubuntu 24.04's glibc: the newest symbol version the binary may need.
MAX_GLIBC=2.39
export VERSION FDB_VERSION MAX_GLIBC FDB_CLIENTS_DEB

CACHE="${PT_FDB_CACHE:-$REPO_ROOT/dist/.fdb-cache}/$FDB_VERSION"
fdb_fetch "$FDB_CLIENTS_DEB" "$FDB_CLIENTS_DEB_SHA256" "$CACHE"

mkdir -p dist
OUT="$(mktemp -d "$REPO_ROOT/dist/.sfs-fdb.XXXXXX")"
trap 'rm -rf "$OUT"' EXIT

if [ "${1:-}" = --native ]; then
  [ "$(uname -s)/$(uname -m)" = Linux/x86_64 ] || fdb_die "--native builds on linux/amd64 only (this is $(uname -s)/$(uname -m))"
  fdb_log "building pt-sharedfs -tags fdb (FDB $FDB_VERSION, $(go version | awk '{print $3}'), native) @ $VERSION"
  (cd hosts/sharedfs && build_inner "$CACHE" "$OUT")
else
  network=()
  if [ -n "${PT_BUILD_DOCKER_NETWORK:-}" ]; then network=(--network "$PT_BUILD_DOCKER_NETWORK"); fi
  fdb_log "building pt-sharedfs -tags fdb (FDB $FDB_VERSION, $GO_IMAGE) @ $VERSION"
  # The host build pulls the same image just before this; pull only when it is missing.
  if ! docker image inspect --format '{{.Architecture}}' "$GO_IMAGE" 2>/dev/null | grep -qx amd64; then
    for i in 1 2 3; do
      docker pull -q --platform linux/amd64 "$GO_IMAGE" >/dev/null && break
      [ "$i" = 3 ] && fdb_die "docker pull $GO_IMAGE failed 3 times"
      sleep $((i * 10))
    done
  fi
  docker run --rm --platform linux/amd64 \
    "${network[@]}" \
    -v "$REPO_ROOT":/src:ro \
    -v "$CACHE":/fdb:ro \
    -v "$OUT":/out \
    -e GOCACHE=/tmp/gocache -e GOPATH=/tmp/go -e GOFLAGS=-mod=readonly \
    -e VERSION -e FDB_VERSION -e MAX_GLIBC -e FDB_CLIENTS_DEB \
    "$GO_IMAGE" bash -euo pipefail /src/infra/fdb/build-sharedfs-fdb.sh --inner
fi
test -s "$OUT/pt-sharedfs-fdb"
mv -f "$OUT/pt-sharedfs-fdb" dist/pt-sharedfs-fdb
fdb_log "dist/pt-sharedfs-fdb ($(fdb_sha256 dist/pt-sharedfs-fdb)) built"
