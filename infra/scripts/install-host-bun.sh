#!/usr/bin/env bash

set -euo pipefail

# PT_HOST_BUN_BUILD picks the x64 archive:
#   baseline (default) - no AVX2 required. Host CPUs are not uniformly
#                        AVX2-capable, and the edge proxy must not SIGILL after
#                        an otherwise healthy roll.
#   auto               - the regular (AVX2) build when /proc/cpuinfo lists avx2,
#                        else baseline. The CP deploy uses this: its hot path
#                        should not give up the AVX2 build it always had.
#   x64                - the regular build, unconditionally.
BUN_VERSION="${PT_HOST_BUN_VERSION:-1.4.2}"
BUN_BIN="${PT_HOST_BUN_BIN:-/usr/local/bin/bun}"
BUN_BUILD="${PT_HOST_BUN_BUILD:-baseline}"
CPUINFO="${PT_HOST_CPUINFO:-/proc/cpuinfo}"
HOST_ARCH="${PT_HOST_ARCH:-$(uname -m)}"

case "$HOST_ARCH" in
  x86_64|amd64) ;;
  *) echo "unsupported host architecture: $HOST_ARCH" >&2; exit 2 ;;
esac

case "$BUN_BUILD" in
  baseline|x64) ;;
  auto)
    if grep -qw avx2 "$CPUINFO" 2>/dev/null; then BUN_BUILD=x64; else BUN_BUILD=baseline; fi ;;
  *) echo "unsupported PT_HOST_BUN_BUILD: $BUN_BUILD (baseline|auto|x64)" >&2; exit 2 ;;
esac

case "$BUN_BUILD" in
  x64) package="bun-linux-x64" ;;
  baseline) package="bun-linux-x64-baseline" ;;
esac

BUN_MARKER="${PT_HOST_BUN_MARKER:-/usr/local/share/platinum/bun-${BUN_VERSION}-baseline}"
# The marker records "<version> <build>". A marker holding only the version was
# written by the baseline-only installer.
want_marker="${BUN_VERSION} ${BUN_BUILD}"
have_marker="$(cat "$BUN_MARKER" 2>/dev/null || true)"
[ "$have_marker" = "$BUN_VERSION" ] && have_marker="${BUN_VERSION} baseline"

if [ "$have_marker" = "$want_marker" ] \
  && [ -x "$BUN_BIN" ] \
  && [ "$($BUN_BIN --version 2>/dev/null || true)" = "$BUN_VERSION" ]; then
  echo "host Bun ${BUN_VERSION} ${BUN_BUILD} is already installed"
  exit 0
fi

tmp_dir="$(mktemp -d)"
trap 'rm -rf "$tmp_dir"' EXIT

url="https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}/${package}.zip"
curl -fsSL "$url" -o "$tmp_dir/bun.zip"
unzip -q "$tmp_dir/bun.zip" -d "$tmp_dir"
install -d -m 0755 "$(dirname "$BUN_BIN")"
install -m 0755 "$tmp_dir/${package}/bun" "$BUN_BIN"
install -d -m 0755 "$(dirname "$BUN_MARKER")"
printf '%s\n' "$want_marker" > "$BUN_MARKER"

"$BUN_BIN" --version
