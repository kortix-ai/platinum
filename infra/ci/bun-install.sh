#!/usr/bin/env bash
# `bun install "$@"` for the jobs of tests.yml and quality.yml. A package that did
# not arrive whole ends the install, and says nothing about the change under test:
# only then the install runs once more, a few seconds later and with an empty cache.
# Any other failure ends the step at once, with bun's own exit code.
set -uo pipefail

out="$(mktemp)"
trap 'rm -f "$out"' EXIT

bun install "$@" 2>&1 | tee "$out"
rc=${PIPESTATUS[0]}
broken="$(grep -oE '[A-Za-z]+ (extracting|downloading) tarball .*' "$out" | sort -u | paste -sd';' -)"
if [ "$rc" -eq 0 ] || [ -z "$broken" ]; then exit "$rc"; fi

echo "::warning::bun install: $broken. Once more in 5 seconds, with an empty cache."
sleep 5
bun pm cache rm
# bun 1.3.14 unpacks a big package while it arrives, and calls a sound one broken
# when its first piece is tiny. The flag makes it wait for the whole package.
BUN_FEATURE_FLAG_DISABLE_STREAMING_INSTALL=1 bun install "$@"
