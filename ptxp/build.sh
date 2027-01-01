#!/usr/bin/env bash
# ptxp builds into ptxp/dist/:
#   ptxp-<host triple>                  native release (cargo, this machine)
#   ptxp-x86_64-unknown-linux-musl      static, built in Docker
#   ptxp-aarch64-unknown-linux-musl     static, built in Docker
# and a .sha256 next to each. The linux binaries are what box setup puts at
# /usr/local/bin/ptxp (PTXP_LINUX_BIN_DIR=ptxp/dist); each must stay < 16 MiB.
#
#   ./build.sh                 native + both linux
#   ./build.sh native          only this machine
#   ./build.sh linux           both linux targets
#   ./build.sh x86_64|aarch64  one linux target
#
# Docker runs the official rust:alpine image for the target's platform (the
# other arch runs emulated: slower, same bytes). The repo is mounted read-only
# (the skill is include_str!'d from skills/), the registry is a named volume
# and each target keeps its own target dir, so rebuilds are incremental.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/.." && pwd)"
dist="$here/dist"
image="${PTXP_RUST_IMAGE:-rust:1.95-alpine}"
max_bytes=$((16 * 1024 * 1024))

mkdir -p "$dist"

# Which build this is (crates/ptxp-api/build.rs): a container has no git.
export PTXP_BUILD_SHA="${PTXP_BUILD_SHA:-$(git -C "$here" rev-parse HEAD 2>/dev/null || true)}"
export PTXP_BUILD_NUMBER="${PTXP_BUILD_NUMBER:-$(git -C "$here" rev-list --count HEAD 2>/dev/null || true)}"

sha() { (cd "$dist" && shasum -a 256 "$1" > "$1.sha256"); }

check_size() {
  local f="$dist/$1" n
  n=$(wc -c < "$f" | tr -d ' ')
  if [ "$n" -ge "$max_bytes" ]; then
    echo "✗ $1 is $n bytes: box setup sends it through the files API, which takes < 16 MiB" >&2
    exit 1
  fi
  printf '✓ %-38s %s KiB\n' "$1" "$((n / 1024))"
}

native() {
  local triple
  triple="$(rustc -vV | sed -n 's/^host: //p')"
  (cd "$here" && cargo build --release --locked -p ptxp)
  cp "$here/target/release/ptxp" "$dist/ptxp-$triple"
  sha "ptxp-$triple"
  check_size "ptxp-$triple"
}

# On an arm64 host, x86_64 under emulation takes ~14 min; a native arm64
# container with a musl cross toolchain builds the same target in ~2.
cross_image="${PTXP_X86_CROSS_IMAGE:-messense/rust-musl-cross:x86_64-musl}"

linux_cross_x86() {
  local triple=x86_64-unknown-linux-musl
  docker run --rm --platform linux/arm64 \
    -v "$repo:/src:ro" \
    -v "ptxp-cargo-registry-cross:/root/.cargo/registry" \
    -v "$here/target/docker-cross-x86_64:/target" \
    -e CARGO_TARGET_DIR=/target -e PTXP_BUILD_SHA -e PTXP_BUILD_NUMBER \
    -w /src/ptxp \
    "$cross_image" \
    cargo build --release --locked -p ptxp --target $triple
  cp "$here/target/docker-cross-x86_64/$triple/release/ptxp" "$dist/ptxp-$triple"
  sha "ptxp-$triple"
  check_size "ptxp-$triple"
}

linux() {
  local arch="$1" platform triple
  if [ "$arch" = x86_64 ] && [ "$(uname -m)" = arm64 ] && [ -z "${PTXP_NO_CROSS:-}" ]; then
    linux_cross_x86
    return
  fi
  case "$arch" in
    x86_64) platform=linux/amd64 ;;
    aarch64) platform=linux/arm64 ;;
    *) echo "unknown arch $arch (x86_64 or aarch64)" >&2; exit 2 ;;
  esac
  triple="$arch-unknown-linux-musl"
  command -v docker >/dev/null || { echo "docker is needed for the linux builds" >&2; exit 1; }
  docker run --rm --platform "$platform" \
    -v "$repo:/src:ro" \
    -v "ptxp-cargo-registry-$arch:/usr/local/cargo/registry" \
    -v "$here/target/docker-$arch:/target" \
    -e CARGO_TARGET_DIR=/target -e PTXP_BUILD_SHA -e PTXP_BUILD_NUMBER \
    -w /src/ptxp \
    "$image" \
    sh -ec "apk add --no-cache musl-dev gcc >/dev/null && cargo build --release --locked -p ptxp --target $triple"
  cp "$here/target/docker-$arch/$triple/release/ptxp" "$dist/ptxp-$triple"
  sha "ptxp-$triple"
  check_size "ptxp-$triple"
}

case "${1:-all}" in
  all) native; linux x86_64; linux aarch64 ;;
  native) native ;;
  linux) linux x86_64; linux aarch64 ;;
  x86_64 | aarch64) linux "$1" ;;
  *) echo "usage: $0 [all|native|linux|x86_64|aarch64]" >&2; exit 2 ;;
esac
