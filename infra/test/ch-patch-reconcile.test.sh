#!/usr/bin/env bash
# Guard: build-patched-ch.sh must not silently skip a patch it cannot apply.
#
# Its reconcile loop used `git apply --check` as the presence test and printed
# "already on CH_REF — skip" whenever that FAILED. --check fails for two
# unrelated reasons — the change is already in the tree, or the patch does not
# apply at all — and the loop could not tell them apart. So a patch whose
# context had drifted was dropped, the build finished, `--version` printed, and
# the binary shipped without it. The only hard gate was one grep for the net.rs
# RX-stall fix; patches 0002-0004 had nothing.
#
# 2026-08-14 is why this matters now: patch 0004 was merged and never reached
# any prod host, and nothing anywhere disagreed. A build that silently drops a
# patch produces the identical outcome by a different route.
#
# `--reverse --check` is the honest already-applied test. This exercises all
# three outcomes against real git repos: absent (apply), present (skip), and
# divergent (FATAL, exit non-zero).
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
f="$root/infra/ch/build-patched-ch.sh"
[ -f "$f" ] || { echo "FAIL: $f not found"; exit 1; }
bash -n "$f" || { echo "FAIL: build-patched-ch.sh is not valid bash"; exit 1; }

# The loop is what is under test; run it in isolation rather than the whole
# script (which clones a CH fork and spends ten minutes in cargo). Extract it
# verbatim from the file so it cannot drift from what actually ships.
start="$(grep -n '^for p in "\$PATCH_DIR"/\*\.patch; do' "$f" | head -1 | cut -d: -f1)"
[ -n "$start" ] || { echo "FAIL: could not find the reconcile loop — did it change shape? Update this guard."; exit 1; }
end="$(awk -v s="$start" 'NR>=s && /^done$/ { print NR; exit }' "$f")"
[ -n "$end" ] || { echo "FAIL: unterminated reconcile loop at line $start"; exit 1; }

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
sed -n "${start},${end}p" "$f" > "$tmp/loop.sh"

# One-line source file, one patch that changes it.
mk_repo() { # $1=dir  $2=content
  mkdir -p "$1"; git -C "$1" init -q
  printf '%s\n' "$2" > "$1/src.txt"
  git -C "$1" add -A
  git -C "$1" -c user.email=t@t -c user.name=t commit -qm base
}
mk_repo "$tmp/gen" "OLD"
printf '%s\n' "NEW" > "$tmp/gen/src.txt"
mkdir -p "$tmp/patches"
git -C "$tmp/gen" diff > "$tmp/patches/0001-x.patch"

run_loop() { # $1=WORK dir → prints output, then a final rc=<exit code> line
  ( set +e
    bash -c '
      set -euo pipefail
      WORK="$1"; PATCH_DIR="$2"; CH_REF="test-ref"
      source "$3"
    ' _ "$1" "$tmp/patches" "$tmp/loop.sh" 2>&1
    echo "rc=$?" )
}

fail=0

# 1. ABSENT → the patch is applied and the tree actually changes.
mk_repo "$tmp/absent" "OLD"
out="$(run_loop "$tmp/absent")"
if ! grep -q 'rc=0' <<<"$out" || ! grep -q '^NEW$' "$tmp/absent/src.txt"; then
  echo "FAIL: a patch that applies cleanly was not applied."; echo "$out"; fail=1
fi

# 2. ALREADY PRESENT → skipped, exit 0. This is the case the old code got right
#    by accident, and it must stay right.
mk_repo "$tmp/present" "NEW"
out="$(run_loop "$tmp/present")"
if ! grep -q 'rc=0' <<<"$out" || ! grep -qi 'skip' <<<"$out"; then
  echo "FAIL: an already-applied patch was not recognised as such."; echo "$out"; fail=1
fi

# 3. DIVERGENT → neither applies nor is present. THE REGRESSION. The old loop
#    printed "already on CH_REF — skip" here and exited 0, and the binary went
#    out without the patch.
mk_repo "$tmp/divergent" "SOMETHING ELSE ENTIRELY"
out="$(run_loop "$tmp/divergent")"
if grep -q 'rc=0' <<<"$out"; then
  echo "FAIL: a patch that NEITHER applies NOR is already present was accepted."
  echo "      That is a silently unpatched cloud-hypervisor with a green build."
  echo "$out"; fail=1
elif ! grep -q 'FATAL' <<<"$out"; then
  echo "FAIL: divergent patch was refused, but without saying why."; echo "$out"; fail=1
fi

[ "$fail" -eq 0 ] || exit 1
echo "ch patch reconcile guard: clean (absent → applied, present → skipped, divergent → FATAL)"
