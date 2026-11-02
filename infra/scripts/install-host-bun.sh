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

# The archive is checked against a pinned sha256 before anything is unpacked or
# installed: this runs as root on every host and control plane, and the binary
# it installs serves the edge (:80) and the API. A swapped or tampered release
# asset used to go straight to /usr/local/bin. Digests are the release's own
# SHASUMS256.txt (github.com/oven-sh/bun, tag bun-v<version>). Cross-checked
# 2026-10-22: every Dev host, every Prod host (EU + US) and the Prod EU/US
# control planes run the bun these 1.4.2 archives unpack to
# (sha256 a83d263767d8…; in 1.4.2 both archives carry the same binary).
# A version without a pin here needs PT_HOST_BUN_SHA256 (that archive's line in
# its release's SHASUMS256.txt); without one the install refuses.
pinned_archive_sha256() {
  case "$1 $2" in
    "1.4.2 bun-linux-x64")          echo 36368faef7527875d5ffa52e53cd48021741f2a83eb6208a8dd64068d422a913 ;;
    "1.4.2 bun-linux-x64-baseline") echo c678040f14fe0440eb839d37cbd0ce4c051a32da72806ac97de6a6aab6bf728f ;;
  esac
}
want_sha="${PT_HOST_BUN_SHA256:-$(pinned_archive_sha256 "$BUN_VERSION" "$package")}"
if [ -z "$want_sha" ]; then
  echo "no pinned sha256 for ${package} ${BUN_VERSION}: add it to install-host-bun.sh or set PT_HOST_BUN_SHA256 from that release's SHASUMS256.txt" >&2
  exit 2
fi

tmp_dir="$(mktemp -d)"
trap 'rm -rf "$tmp_dir"' EXIT

url="https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}/${package}.zip"
curl -fsSL "$url" -o "$tmp_dir/bun.zip"
got_sha="$(sha256sum "$tmp_dir/bun.zip" | cut -c1-64)"
if [ "$got_sha" != "$want_sha" ]; then
  echo "bun archive sha256 mismatch for $url: got $got_sha, pinned $want_sha — not installing" >&2
  exit 1
fi
unzip -q "$tmp_dir/bun.zip" -d "$tmp_dir"
install -d -m 0755 "$(dirname "$BUN_BIN")"
install -m 0755 "$tmp_dir/${package}/bun" "$BUN_BIN"
install -d -m 0755 "$(dirname "$BUN_MARKER")"
printf '%s\n' "$want_marker" > "$BUN_MARKER"

"$BUN_BIN" --version
