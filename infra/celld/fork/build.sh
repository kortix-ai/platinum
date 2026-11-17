#!/usr/bin/env bash
# Build Platinum's celld: an upstream release tag plus the patches in this
# directory, with upstream's own toolchain and release flags.
#
#   infra/celld/fork/build.sh [OUT_DIR]
#
# Writes OUT_DIR/celld-x86_64-unknown-linux-gnu.gz and prints the sha256 of the
# extracted binary (what pt-celld.spec.json pins) and of the .gz (what the
# release asset digest shows). Needs git, rustup and ~10 GB of disk for the
# target dir (CARGO_TARGET_DIR, default under OUT_DIR).
set -euo pipefail

UPSTREAM=https://github.com/denoland/celld
TAG=v0.6.3
# Upstream's .github/workflows/release.yml RUST_VERSION at $TAG. A different
# compiler builds a different binary; keep the two in step on every rebase.
RUST=1.98.1
VERSION_SUFFIX=pt.11

HERE=$(cd "$(dirname "$0")" && pwd)
OUT=$(mkdir -p "${1:-$PWD/celld-fork-out}" && cd "${1:-$PWD/celld-fork-out}" && pwd)
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

git clone -q --depth 1 -b "$TAG" "$UPSTREAM" "$WORK/celld"
# Fixed identity: `git am` needs one, and the patches carry their own author.
git -C "$WORK/celld" -c user.name=platinum -c user.email=platinum@invalid am -q "$HERE"/0*.patch

rustup toolchain install "$RUST" --profile minimal >/dev/null
( cd "$WORK/celld" && CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$OUT/target}" cargo "+$RUST" build --release --locked -p celld )
BIN="${CARGO_TARGET_DIR:-$OUT/target}/release/celld"
"$BIN" --version | grep -qx "celld ${TAG#v}" || { echo "unexpected version: $("$BIN" --version)" >&2; exit 1; }

gzip -9 -n -c "$BIN" > "$OUT/celld-x86_64-unknown-linux-gnu.gz"
echo "celld $TAG-$VERSION_SUFFIX ($(git -C "$WORK/celld" rev-parse --short HEAD) = $TAG + $(ls "$HERE"/0*.patch | wc -l) patch(es))"
echo "binary sha256  $(sha256sum < "$BIN" | cut -d' ' -f1)   <- pt-celld.spec.json SHA"
echo "gz     sha256  $(sha256sum < "$OUT/celld-x86_64-unknown-linux-gnu.gz" | cut -d' ' -f1)   <- release asset digest"
