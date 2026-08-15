#!/usr/bin/env bash

set -euo pipefail

BUN_VERSION="${PT_HOST_BUN_VERSION:-1.3.14}"
BUN_1_3_14_SHA256="a063908ae08b7852ca10939bbdc6ceed3ddabce8fb9402dce83d65d73b36e6c7"
if [ "$BUN_VERSION" = "1.3.14" ]; then
  BUN_SHA256="${PT_HOST_BUN_SHA256:-$BUN_1_3_14_SHA256}"
else
  : "${PT_HOST_BUN_SHA256:?set PT_HOST_BUN_SHA256 when overriding PT_HOST_BUN_VERSION}"
  BUN_SHA256="$PT_HOST_BUN_SHA256"
fi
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
printf '%s  %s\n' "$BUN_SHA256" "$tmp_dir/bun.zip" | sha256sum --check --status || {
  echo "Bun archive checksum mismatch for ${url}" >&2
  exit 3
}
unzip -q "$tmp_dir/bun.zip" -d "$tmp_dir"
install -m 0755 "$tmp_dir/bun-linux-x64-baseline/bun" "$BUN_BIN"
install -d -m 0755 "$(dirname "$BUN_MARKER")"
printf '%s\n' "$BUN_VERSION" > "$BUN_MARKER"

"$BUN_BIN" --version
