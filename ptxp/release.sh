#!/usr/bin/env bash
# The ptxp release: every target built on one Linux machine (or a Mac) with
# cargo-zigbuild, then packaged as DESIGN.md "Releases" names them. The
# release workflow runs this on the Platinum CI controller, whose guests are
# Linux (repository Actions are off, so there is no macOS runner): zig links
# the macOS binaries too, ad-hoc signed as Apple silicon requires.
#
#   ./release.sh <out-dir> [target…]     default: the four release targets
#
# Writes <out-dir>/ptxp-<target>.tar.gz (+ .sha256) and SHA256SUMS. Needs
# rustup; installs the pinned toolchain and targets, and the pinned zig and
# cargo-zigbuild (checksummed) into ~/.cache/ptxp-release when missing.
# Each linux binary must stay < 16 MiB (box setup sends it through the files API).
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
out="${1:?usage: $0 <out-dir> [target…]}"
shift
targets=("$@")
[ ${#targets[@]} -gt 0 ] || targets=(aarch64-apple-darwin x86_64-apple-darwin x86_64-unknown-linux-musl aarch64-unknown-linux-musl)

toolchain="${PTXP_TOOLCHAIN:-1.95.0}"
zig_version=0.15.2
zigbuild_version=0.23.4
cache="${XDG_CACHE_HOME:-$HOME/.cache}/ptxp-release"
max_bytes=$((16 * 1024 * 1024))

sha() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$@"; else shasum -a 256 "$@"; fi; }

# fetch <url> <sha256> <file>: download once, refuse a wrong checksum.
fetch() {
  [ -f "$3" ] && [ "$(sha "$3" | cut -d' ' -f1)" = "$2" ] && return 0
  curl -fsSL --retry 3 -o "$3.part" "$1"
  [ "$(sha "$3.part" | cut -d' ' -f1)" = "$2" ] || { echo "✗ checksum mismatch: $1" >&2; exit 1; }
  mv "$3.part" "$3"
}

tools() {
  mkdir -p "$cache"
  case "$(uname -s)-$(uname -m)" in
    Linux-x86_64)
      zig_os=x86_64-linux zig_sha=02aa270f183da276e5b5920b1dac44a63f1a49e55050ebde3aecc9eb82f93239
      zb_triple=x86_64-unknown-linux-gnu zb_sha=6b69963040818ca1ef573d8135a95aa902e17cf7f873c32c6426642dadfe7f59 ;;
    Linux-aarch64)
      zig_os=aarch64-linux zig_sha=958ed7d1e00d0ea76590d27666efbf7a932281b3d7ba0c6b01b0ff26498f667f
      zb_triple=aarch64-unknown-linux-gnu zb_sha=25cf2cdc6cde848b33a761ff2cf46d1efe6ba7e1adfc4b6f3ee2d570cacb5419 ;;
    Darwin-*)
      # A Mac: zig and cargo-zigbuild from Homebrew (brew install zig cargo-zigbuild).
      command -v zig >/dev/null && command -v cargo-zigbuild >/dev/null ||
        { echo "✗ needs zig and cargo-zigbuild (brew install zig cargo-zigbuild)" >&2; exit 1; }
      return 0 ;;
    *) echo "✗ no pinned zig for $(uname -sm)" >&2; exit 1 ;;
  esac
  local zig_dir="$cache/zig-$zig_os-$zig_version" zb_dir="$cache/cargo-zigbuild-$zigbuild_version"
  if [ ! -x "$zig_dir/zig" ]; then
    fetch "https://ziglang.org/download/$zig_version/zig-$zig_os-$zig_version.tar.xz" "$zig_sha" "$cache/zig.tar.xz"
    tar -xJf "$cache/zig.tar.xz" -C "$cache"
  fi
  if [ ! -x "$zb_dir/cargo-zigbuild" ]; then
    fetch "https://github.com/rust-cross/cargo-zigbuild/releases/download/v$zigbuild_version/cargo-zigbuild-$zb_triple.tar.xz" \
      "$zb_sha" "$cache/cargo-zigbuild.tar.xz"
    mkdir -p "$zb_dir"
    tar -xJf "$cache/cargo-zigbuild.tar.xz" -C "$zb_dir" --strip-components=1
  fi
  export PATH="$zig_dir:$zb_dir:$PATH"
}

# Which build this is (crates/ptxp-api/build.rs): the commit and its build
# number, from git unless given. A shallow clone cannot count its commits.
if [ -z "${PTXP_BUILD_SHA:-}" ] || [ -z "${PTXP_BUILD_NUMBER:-}" ]; then
  [ "$(git -C "$here" rev-parse --is-shallow-repository)" = false ] ||
    { echo "✗ a shallow clone: fetch the whole history (the build number counts its commits)" >&2; exit 1; }
  export PTXP_BUILD_SHA="${PTXP_BUILD_SHA:-$(git -C "$here" rev-parse HEAD)}"
  export PTXP_BUILD_NUMBER="${PTXP_BUILD_NUMBER:-$(git -C "$here" rev-list --count HEAD)}"
fi
echo "→ build $PTXP_BUILD_NUMBER of $PTXP_BUILD_SHA"

command -v rustup >/dev/null || { echo "✗ needs rustup (https://rustup.rs)" >&2; exit 1; }
rustup toolchain install "$toolchain" --profile minimal --target "$(IFS=,; echo "${targets[*]}")" >/dev/null
tools
mkdir -p "$out"
rm -f "$out/SHA256SUMS"

for t in "${targets[@]}"; do
  # Each target its own dir: a host build and a zig build never share objects.
  (cd "$here" && CARGO_TARGET_DIR="$here/target/release-$t" \
    cargo +"$toolchain" zigbuild --release --locked -p ptxp --target "$t")
  bin="$here/target/release-$t/$t/release/ptxp"
  n=$(wc -c < "$bin" | tr -d ' ')
  case "$t" in
    *linux*) [ "$n" -lt "$max_bytes" ] || { echo "✗ $t is $n bytes (box setup takes < 16 MiB)" >&2; exit 1; } ;;
  esac
  "$here/package.sh" "$out" "$t" "$bin"
done

"$here/package.sh" --sums "$out"
