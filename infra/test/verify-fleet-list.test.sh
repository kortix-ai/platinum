#!/usr/bin/env bash
# The case that matters is the SILENT one: a roll that succeeds having skipped
# live hosts. Anchored on the real 2026-08-11 Production drift.
set -uo pipefail
S="$(cd "$(dirname "$0")/../scripts" && pwd)/verify-fleet-list.sh"
fails=0
ok()   { printf '  ok   %s\n' "$1"; }
bad()  { printf '  FAIL %s\n' "$1"; fails=$((fails+1)); }

# $1 name  $2 expected-exit  $3 targets  $4 live  [$5 substring the output must contain]
check() {
  out=$("$S" "$3" "$4" 2>&1); got=$?
  if [ "$got" -ne "$2" ]; then bad "$1 (exit $got, wanted $2)"; echo "$out" | sed 's/^/       /'; return; fi
  if [ -n "${5:-}" ] && ! printf '%s' "$out" | grep -q -- "$5"; then
    bad "$1 (output missing '$5')"; echo "$out" | sed 's/^/       /'; return
  fi
  ok "$1"
}

echo "verify-fleet-list:"

# THE REAL DRIFT. Production.HOSTS listed .121 and the long-dead .119; the live
# fleet was .121 .124 .125. Before this guard the roll reported total success.
check "the 2026-08-11 Production drift is caught" 1 \
  "51.158.248.121 51.158.248.119" \
  "51.158.248.121 51.158.248.124 51.158.248.125" \
  "51.158.248.124 is NOT in the roll target list"

check "the corrected list passes" 0 \
  "51.158.248.121 51.158.248.124 51.158.248.125" \
  "51.158.248.121 51.158.248.124 51.158.248.125" \
  "covers all 3 live host(s)"

# A single skipped host is the whole bug — it must not need a majority to fire.
check "ONE missing live host fails the roll" 1 \
  "10.0.0.1 10.0.0.2" "10.0.0.1 10.0.0.2 10.0.0.3" "10.0.0.3 is NOT"

# A dead/draining target is not an error: rolling a lost host is legitimate
# (that is how a recovered host gets current again).
check "a target that is not live only warns" 0 \
  "10.0.0.1 10.0.0.9" "10.0.0.1" "::warning::target 10.0.0.9"

# Order and duplicates are formatting, not meaning.
check "order does not matter" 0 "10.0.0.2 10.0.0.1" "10.0.0.1 10.0.0.2"
check "duplicates do not matter" 0 "10.0.0.1 10.0.0.1 10.0.0.2" "10.0.0.2 10.0.0.1"
check "newline separation works" 0 "$(printf '10.0.0.1\n10.0.0.2')" "$(printf '10.0.0.2\n10.0.0.1')"

# ADVISORY WHEN BLIND. If the control plane cannot be reached, this must not be
# the reason an emergency roll is impossible — fail on disagreement, never on
# absence of information.
check "an unreachable control plane does not block a roll" 0 "10.0.0.1 10.0.0.2" "" "nothing to verify"

# Superset is fine; strict equality would fail every roll of a fleet with a
# host that is briefly not heartbeating.
check "extra live-covered targets are fine" 0 "10.0.0.1 10.0.0.2 10.0.0.3" "10.0.0.1"

# Junk in the target variable must not be read as a host, and must not mask a
# real omission by making the lists 'match'.
check "non-IP junk in targets is ignored, not treated as a host" 1 \
  "10.0.0.1 not-an-ip #comment" "10.0.0.1 10.0.0.2" "10.0.0.2 is NOT"

# JUNK IN THE LIVE LIST IS THE DANGEROUS DIRECTION. It comes from psql, so a
# stray notice, a "(3 rows)" trailer or a blank line would otherwise become a
# phantom live host that is missing from every target list — and this guard
# would block EVERY roll, including an emergency one, over a line of noise.
# (An earlier version of this suite could not tell: its only junk case had a
# genuine omission alongside, so the assertion fired either way. Mutation
# testing caught it — removing the IP filter entirely still passed.)
check "junk in the live list does not invent a missing host" 0 \
  "10.0.0.1 10.0.0.2" "$(printf '10.0.0.1\n10.0.0.2\n(2 rows)\n\npsql: NOTICE')" \
  "covers all 2 live host(s)"

[ "$fails" -eq 0 ] && { echo "verify-fleet-list: all passed"; exit 0; }
echo "verify-fleet-list: $fails failed"; exit 1
