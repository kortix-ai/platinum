#!/usr/bin/env bash
# The Go that builds what hosts and guests run is one pinned, supported release.
#
#   infra/build-host-binaries.sh  builds every prod host binary (and the in-VM
#                                 agent) in a golang:<tag> image. It said
#                                 golang:1.22 until 2026-10-30: go1.22.12, a year
#                                 past end of life, with 103 known vulnerabilities
#                                 in the shipped binary (govulncheck, symbol scan).
#   hosts/*/go.mod                `toolchain` is what CI's setup-go and a host's
#                                 own `go build` (GOTOOLCHAIN=auto) resolve to.
#
# The image tag and every module's toolchain line must name the same release, so
# bumping one without the other fails here, not silently in prod.
set -eu
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
FAILED=0
pass() { echo "  ok   $1"; }
fail() { echo "  FAIL $1"; echo "     $2"; FAILED=1; }

# The image may come through a registry mirror (public.ecr.aws/docker/library/,
# #2602): the tag is what is pinned, wherever it is pulled from.
img=$(sed -n 's#^[[:space:]]*\([^[:space:]]*/\)\{0,1\}golang:\([0-9][0-9.]*\)[[:space:]].*#\2#p' "$REPO/infra/build-host-binaries.sh")
case "$img" in
  *.*.*) pass "build-host-binaries.sh pins a patch release (golang:$img)" ;;
  *) fail "build-host-binaries.sh pins a patch release" "got golang:'$img' (a floating minor tag rebuilds with whatever Docker Hub holds that day)" ;;
esac

for mod in host-agent invm-agent pt-ka; do
  f="$REPO/hosts/$mod/go.mod"
  tc=$(sed -n 's/^toolchain go//p' "$f")
  if [ "$tc" = "$img" ]; then pass "$mod go.mod toolchain go$tc matches the build image"
  else fail "$mod go.mod toolchain matches the build image" "toolchain go'$tc' vs golang:$img"; fi
done

[ "$FAILED" = 0 ] && echo "go-toolchain-pin: all checks passed"
exit "$FAILED"
