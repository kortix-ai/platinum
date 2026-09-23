#!/usr/bin/env bash
# Read the control plane's authoritative host row after ONE host roll. The
# host-side journal says a heartbeat was accepted; this verifies the row that
# scheduler admission actually reads: the rolled agent version, an accepted
# state, and a heartbeat newer than the roll.
set -euo pipefail

CP_TARGET="${CP_TARGET:?CP_TARGET is required}"
HOST_TARGET="${HOST_TARGET:?HOST_TARGET is required}"
EXPECTED_AGENT_VERSION="${EXPECTED_AGENT_VERSION:?EXPECTED_AGENT_VERSION is required}"
ROLLOUT_STARTED_AT="${ROLLOUT_STARTED_AT:?ROLLOUT_STARTED_AT is required}"
SSH_BIN="${SSH_BIN:-ssh}"
ATTEMPTS="${PT_HOST_READBACK_ATTEMPTS:-30}"
SLEEP_SECONDS="${PT_HOST_READBACK_SLEEP_SECONDS:-2}"

unavailable() { echo "host-readback: unavailable:$1" >&2; exit "${2:-1}"; }

# WHICH host states this gate accepts. `quarantined` and `draining` are
# operator-set and STICKY (api/hosts.ts: only 'lost' auto-reverts), so a roll
# cannot clear them and must not require them cleared: a red run that means
# "an operator parked a host" is a red run nobody reads. verify-fleet-list.sh
# treats the same case as advisory. `lost` cannot reach here at all: the query
# only matches rows that heartbeated since the roll began, so a host the roll
# actually broke yields zero rows and takes the row-count path.
ACCEPTED_STATES="${PT_HOST_READBACK_ACCEPTED_STATES:-ready draining quarantined}"
state_accepted() {
  local s="$1" a
  for a in $ACCEPTED_STATES; do [ "$s" = "$a" ] && return 0; done
  return 1
}
[[ "$HOST_TARGET" =~ ^[0-9A-Fa-f:.]+$ ]] || unavailable invalid-host-target 64
[[ "$EXPECTED_AGENT_VERSION" =~ ^git:[0-9a-f]{12}$ ]] || unavailable invalid-candidate-version 64
[[ "$ROLLOUT_STARTED_AT" =~ ^[0-9]{10,}$ ]] || unavailable invalid-rollout-epoch 64
[[ "$ATTEMPTS" =~ ^[1-9][0-9]*$ && "$SLEEP_SECONDS" =~ ^[0-9]+$ ]] || unavailable invalid-retry-policy 64

# HOST_TARGET is constrained above before interpolation. DATABASE_URL remains
# root-only on the CP and is expanded only by the remote shell, never echoed.
#
# Scoped to rows that heartbeated since this roll began. `hosts` has no unique
# constraint on public_ip and no soft delete, so a reinstall leaves the old row
# behind forever. A stale row cannot have beaten the rollout clock, so this
# selects the registration that is live for THIS roll while still refusing a
# genuinely ambiguous address (two fresh rows).
remote_query="psql \"\$(sudo grep -oP '(?<=^DATABASE_URL=).*' /etc/platinum.env | tr -d '\"')\" -At -F '|' -v ON_ERROR_STOP=1 -c \"SELECT agent_version, state, EXTRACT(EPOCH FROM last_heartbeat)::bigint FROM hosts WHERE public_ip = '$HOST_TARGET' AND last_heartbeat >= to_timestamp($ROLLOUT_STARTED_AT)\""
last_seen=''
last_rows=0
for attempt in $(seq 1 "$ATTEMPTS"); do
  rows="$($SSH_BIN -o BatchMode=yes -o ConnectTimeout=15 "$CP_TARGET" "$remote_query" 2>/dev/null || true)"
  row_count="$(printf '%s\n' "$rows" | sed '/^$/d' | wc -l | tr -d ' ')"
  last_rows="$row_count"
  if [ "$row_count" = 1 ]; then
    IFS='|' read -r agent state heartbeat <<< "$rows"
    last_seen="$rows"
    if [ "$agent" = "$EXPECTED_AGENT_VERSION" ] && state_accepted "$state" \
      && [ "${heartbeat:-0}" -ge "$ROLLOUT_STARTED_AT" ]; then
      echo "host-readback: ready"
      exit 0
    fi
  fi
  [ "$attempt" -lt "$ATTEMPTS" ] && sleep "$SLEEP_SECONDS"
done

if [ "$last_rows" != 1 ]; then
  echo "host-readback: the control plane returned $last_rows fresh rows for $HOST_TARGET (expected exactly 1)" >&2
elif [ -n "$last_seen" ]; then
  IFS='|' read -r agent state heartbeat <<< "$last_seen"
  echo "host-readback: accepted host receipt disagrees with this rollout:" >&2
  mismatch() { printf '  %-16s expected %-30s got %s\n' "$1" "${2:-<empty>}" "${3:-<empty>}" >&2; }
  [ "$agent" = "$EXPECTED_AGENT_VERSION" ] || mismatch agent_version "$EXPECTED_AGENT_VERSION" "$agent"
  state_accepted "$state" || mismatch state "one of: $ACCEPTED_STATES" "$state"
  [ "${heartbeat:-0}" -ge "$ROLLOUT_STARTED_AT" ] || mismatch last_heartbeat ">= $ROLLOUT_STARTED_AT" "${heartbeat:-0}"
fi
unavailable candidate-ready-fresh-receipt-not-accepted
