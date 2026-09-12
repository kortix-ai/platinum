#!/usr/bin/env bash

set -euo pipefail

BUN_VERSION="${PT_HOST_BUN_VERSION:-1.3.14}"
BUN_BIN="${PT_HOST_BUN_BIN:-/usr/local/bin/bun}"
BUN_MARKER="${PT_HOST_BUN_MARKER:-/usr/local/share/platinum/bun-${BUN_VERSION}-baseline}"
HOST_ARCH="${PT_HOST_ARCH:-$(uname -m)}"

if [ -f "$BUN_MARKER" ] \
  && [ -x "$BUN_BIN" ] \
  && [ "$($BUN_BIN --version 2>/dev/null || true)" = "$BUN_VERSION" ]; then
  echo "host Bun ${BUN_VERSION} baseline is already installed"
  exit 0
fi

case "$HOST_ARCH" in
  x86_64|amd64) archive="bun-linux-x64-baseline.zip" ;;
  *) echo "unsupported host architecture: $HOST_ARCH" >&2; exit 2 ;;
esac

tmp_dir="$(mktemp -d)"
trap 'rm -rf "$tmp_dir"' EXIT

url="https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}/${archive}"
curl -fsSL "$url" -o "$tmp_dir/bun.zip"
unzip -q "$tmp_dir/bun.zip" -d "$tmp_dir"
install -m 0755 "$tmp_dir/bun-linux-x64-baseline/bun" "$BUN_BIN"
install -d -m 0755 "$(dirname "$BUN_MARKER")"
printf '%s\n' "$BUN_VERSION" > "$BUN_MARKER"

"$BUN_BIN" --version
