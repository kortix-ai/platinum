#!/usr/bin/env bash
# `bun install`, retried — because the failure it papers over is not ours.
#
# On 2026-09-21 three separate production releases were blocked inside one hour
# by the same thing, in three different jobs:
#
#   error: Fail extracting tarball for "next"
#   error: Fail extracting tarball from next
#   error: Fail extracting tarball for "mermaid"
#
# A truncated or corrupt download from the registry/CDN. It is transient, it is
# indistinguishable from a real break until you open the log, and it lands in
# the BLOCKING suite that gates deploy-cp. So the operator's only move is to hit
# rerun -- and a gate whose normal response is "rerun it" is how a genuine
# regression eventually gets waved through. That is the actual cost here, not
# the ten minutes.
#
# Retries only help if the corrupt artifact is not reused, so the cache is
# cleared between attempts: bun keeps the bad tarball otherwise and every retry
# fails identically. Learned the expensive way -- a naive retry loop around
# `bun install` reproduces the same error three times and looks like a real
# dependency problem.
#
# Exits non-zero after the last attempt, so a REAL install failure (a bad
# lockfile, a package that genuinely does not exist) still reds the job on the
# same timeline it always did, just with N attempts of evidence in the log.
set -uo pipefail

ATTEMPTS="${CI_BUN_INSTALL_ATTEMPTS:-3}"
rc=0

for i in $(seq 1 "$ATTEMPTS"); do
  # Captured from bun directly, never after the `if`: the exit status of a
  # compound statement is not the status of its condition, and reporting 0 for a
  # failed attempt is worse than reporting nothing.
  bun install "$@"
  rc=$?
  if [ "$rc" -eq 0 ]; then
    [ "$i" -gt 1 ] && echo "::notice::bun install succeeded on attempt $i of $ATTEMPTS"
    exit 0
  fi
  if [ "$i" -lt "$ATTEMPTS" ]; then
    # Name it in the log. A silent retry turns a recurring infrastructure fault
    # into an invisible one, and nobody ever fixes what they cannot see.
    echo "::warning::bun install failed (attempt $i/$ATTEMPTS, exit $rc) — clearing the cache and retrying"
    rm -rf "$(bun pm cache dir 2>/dev/null || echo "${HOME}/.bun/install/cache")" 2>/dev/null || true
    sleep $(( i * 5 ))
  fi
done

echo "::error::bun install failed $ATTEMPTS times — treating as a real failure"
exit "$rc"
