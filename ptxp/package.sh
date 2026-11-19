#!/bin/sh
# ptxp release archives (DESIGN.md "Releases"), for ptxp-release.yml and the
# installer test:
#
#   package.sh <out-dir> <target> <binary>   <out>/ptxp-<target>.tar.gz and .sha256
#   package.sh --sums <out-dir>              <out>/SHA256SUMS over every archive
#
# An archive holds one file, `ptxp` (0755), at its root.
set -eu

sha() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$@"; else shasum -a 256 "$@"; fi; }

if [ "${1:-}" = --sums ]; then
  cd "$2"
  # shellcheck disable=SC2035
  sha *.tar.gz > SHA256SUMS
  cat SHA256SUMS
  exit 0
fi

[ $# -eq 3 ] || { echo "usage: $0 <out-dir> <target> <binary> | --sums <out-dir>" >&2; exit 2; }
out="$1" target="$2" bin="$3"
mkdir -p "$out"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
cp "$bin" "$work/ptxp"
chmod 755 "$work/ptxp"
# COPYFILE_DISABLE: macOS tar would add ._ptxp (extended attributes) beside it.
COPYFILE_DISABLE=1 tar -czf "$out/ptxp-$target.tar.gz" -C "$work" ptxp
(cd "$out" && sha "ptxp-$target.tar.gz" > "ptxp-$target.tar.gz.sha256")
echo "ptxp-$target.tar.gz $(wc -c < "$out/ptxp-$target.tar.gz" | tr -d ' ') bytes"
