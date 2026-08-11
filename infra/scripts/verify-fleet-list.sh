#!/usr/bin/env bash
# Refuse to roll a host fleet from a list that disagrees with reality.
#
# A HOST LIST IN A GITHUB VARIABLE ROTS. On 2026-08-11 Production.HOSTS was
# "51.158.248.121 51.158.248.119": one live host, one the control plane had
# marked LOST long before, and it silently omitted .124 and .125 — two live,
# ready, scheduling hosts.
#
# Two failure modes, and the second is the dangerous one:
#   the corpse   → ssh fails, the roll aborts, NO host is updated (loud)
#   the omission → the roll SUCCEEDS having touched 1 of 3 hosts, and prints
#                  "all hosts rolled and passed the health gate"      (silent)
#
# The silent one is the same shape as the stale-dist bug (#582): a green signal
# that isn't true. It leaves the fleet on mixed agent versions, which is how the
# 2026-08-10 backup freeze could survive two rounds of fixes — on hosts nobody
# realised were never rolled.
#
# usage: verify-fleet-list.sh <targets> <live>
#   targets  space/newline-separated IPs the roll will touch
#   live     space/newline-separated IPs the control plane reports ready
#
# exit 0 = every live host is covered   exit 1 = a live host would be skipped
#
# Targets that are NOT live are only warned about: a host can legitimately be
# draining, freshly provisioned, or deliberately rolled while lost. Missing a
# LIVE host is the error, because that is the case that silently under-rolls.
set -u

targets=$(printf '%s\n' ${1:-} | tr -d '\r' | grep -E '^[0-9.]+$' | sort -u)
live=$(printf '%s\n' ${2:-} | tr -d '\r' | grep -E '^[0-9.]+$' | sort -u)

if [ -z "$live" ]; then
  # Advisory by design: this check must never be the reason an emergency roll
  # cannot run. It fails on a definite disagreement, never on "could not ask".
  echo "verify-fleet-list: no live fleet supplied — nothing to verify"
  exit 0
fi

rc=0
missing=$(comm -23 <(printf '%s\n' $live) <(printf '%s\n' $targets))
extra=$(comm -13 <(printf '%s\n' $live) <(printf '%s\n' $targets))

for h in $missing; do
  echo "::error::live host $h is NOT in the roll target list — it would silently keep the old agent"
  rc=1
done
for h in $extra; do
  echo "::warning::target $h is not live+ready per the control plane (lost, draining, or newly provisioned)"
done

if [ "$rc" -eq 0 ]; then
  echo "verify-fleet-list: target list covers all $(printf '%s\n' $live | wc -l | tr -d ' ') live host(s)"
fi
exit "$rc"
