#!/usr/bin/env bash
# `bun install "$@"` for the jobs of tests.yml and quality.yml. A package whose
# download arrives broken ends the install, and says nothing about the change
# under test: only then bun's cache is emptied and the install runs once more.
# Any other failure ends the step at once, with bun's own exit code.
set -uo pipefail

BROKEN='Fail extracting tarball'
out="$(mktemp)"
trap 'rm -f "$out"' EXIT

bun install "$@" 2>&1 | tee "$out"
rc=${PIPESTATUS[0]}
if [ "$rc" -eq 0 ] || ! grep -q "$BROKEN" "$out"; then exit "$rc"; fi

echo "::warning::bun install: $(grep -om1 "$BROKEN.*" "$out"). Emptying bun's cache and installing once more."
bun pm cache rm
bun install "$@"
