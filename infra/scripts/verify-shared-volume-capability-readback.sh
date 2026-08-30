#!/usr/bin/env bash
# Read the control plane's authoritative accepted host capability after ONE
# host roll.  The host-side journal says a request was accepted; this verifies
# the transactional row that scheduler admission will actually read.
set -euo pipefail

CP_TARGET="${CP_TARGET:?CP_TARGET is required}"
HOST_TARGET="${HOST_TARGET:?HOST_TARGET is required}"
EXPECTED_AGENT_VERSION="${EXPECTED_AGENT_VERSION:?EXPECTED_AGENT_VERSION is required}"
EXPECTED_FINGERPRINT="${EXPECTED_FINGERPRINT:-}"
EXPECTED_SHARED_VOLUME_V="${EXPECTED_SHARED_VOLUME_V:-1}"
EXPECTED_GATEWAY_V="${EXPECTED_GATEWAY_V:-0}"
EXPECTED_GATEWAY_FINGERPRINT="${EXPECTED_GATEWAY_FINGERPRINT:-}"
ROLLOUT_STARTED_AT="${ROLLOUT_STARTED_AT:?ROLLOUT_STARTED_AT is required}"
SSH_BIN="${SSH_BIN:-ssh}"
ATTEMPTS="${PT_SHARED_VOLUME_READBACK_ATTEMPTS:-30}"
SLEEP_SECONDS="${PT_SHARED_VOLUME_READBACK_SLEEP_SECONDS:-2}"
READBACK_MODE="${PT_SHARED_VOLUME_READBACK_MODE:-enforce}"

unavailable() { echo "shared-volume-readback: unavailable:$1" >&2; exit "${2:-1}"; }
[[ "$HOST_TARGET" =~ ^[0-9A-Fa-f:.]+$ ]] || unavailable invalid-host-target 64
[[ "$EXPECTED_AGENT_VERSION" =~ ^git:[0-9a-f]{12}$ ]] || unavailable invalid-candidate-version 64
[[ "$READBACK_MODE" = observe || "$READBACK_MODE" = enforce ]] || unavailable invalid-readback-mode 64
if [ "$READBACK_MODE" = enforce ]; then
  [[ "$EXPECTED_SHARED_VOLUME_V" = 0 || "$EXPECTED_SHARED_VOLUME_V" = 1 ]] || unavailable invalid-shared-volume-version 64
  if [ "$EXPECTED_SHARED_VOLUME_V" = 0 ]; then
    [ -z "$EXPECTED_FINGERPRINT" ] || unavailable unexpected-storage-fingerprint 64
  else
    [[ "$EXPECTED_FINGERPRINT" =~ ^[0-9a-f]{64}$ ]] || unavailable invalid-storage-fingerprint 64
  fi
  [[ "$EXPECTED_GATEWAY_V" = 0 || "$EXPECTED_GATEWAY_V" = 1 ]] || unavailable invalid-gateway-version 64
fi
[[ "$ROLLOUT_STARTED_AT" =~ ^[0-9]{10,}$ ]] || unavailable invalid-rollout-epoch 64
[[ "$ATTEMPTS" =~ ^[1-9][0-9]*$ && "$SLEEP_SECONDS" =~ ^[0-9]+$ ]] || unavailable invalid-retry-policy 64
if [ "$READBACK_MODE" = enforce ] && [ "$EXPECTED_GATEWAY_V" = 0 ]; then
  [ -z "$EXPECTED_GATEWAY_FINGERPRINT" ] || unavailable unexpected-gateway-fingerprint 64
elif [ "$READBACK_MODE" = enforce ]; then
  [[ "$EXPECTED_GATEWAY_FINGERPRINT" =~ ^[0-9a-f]{64}$ ]] || unavailable invalid-gateway-fingerprint 64
fi

# HOST_TARGET is constrained above before interpolation.  DATABASE_URL remains
# root-only on the CP and is expanded only by the remote shell, never echoed.
#
# Scoped to rows that heartbeated since this roll began.  `hosts` has no unique
# constraint on public_ip and no soft delete, so a reinstall — or any
# re-registration under a fresh host id — leaves the old row behind forever.
# Matching on the address alone then returns two rows, the "exactly one row"
# check below can never be satisfied, and a host that is ready and correct on
# every field aborts the whole fleet roll.  A stale row cannot have beaten the
# rollout clock, so this selects the registration that is live for THIS roll
# while still refusing a genuinely ambiguous address (two fresh rows).
remote_query="psql \"\$(sudo grep -oP '(?<=^DATABASE_URL=).*' /etc/platinum.env | tr -d '\"')\" -At -F '|' -v ON_ERROR_STOP=1 -c \"SELECT agent_version, state, state_owner, EXTRACT(EPOCH FROM last_heartbeat)::bigint, shared_volume_v, COALESCE(shared_volume_config_fingerprint, ''), shared_volume_write_gateway_v, COALESCE(shared_volume_write_gateway_fingerprint, '') FROM hosts WHERE public_ip = '$HOST_TARGET' AND last_heartbeat >= to_timestamp($ROLLOUT_STARTED_AT)\""
last_seen=''
last_rows=0
for attempt in $(seq 1 "$ATTEMPTS"); do
  rows="$($SSH_BIN -o BatchMode=yes -o ConnectTimeout=15 "$CP_TARGET" "$remote_query" 2>/dev/null || true)"
  row_count="$(printf '%s\n' "$rows" | sed '/^$/d' | wc -l | tr -d ' ')"
  last_rows="$row_count"
  if [ "$row_count" = 1 ]; then
    IFS='|' read -r agent state state_owner heartbeat version fingerprint gateway gateway_fp <<< "$rows"
    last_seen="$rows"
    state_accepted=false
    if [ "$state" = ready ] || { [ "$state_owner" = operator ] && [[ "$state" =~ ^(draining|quarantined)$ ]]; }; then
      state_accepted=true
    fi
    if [ "$agent" = "$EXPECTED_AGENT_VERSION" ] && [ "$state_accepted" = true ] \
      && [ "${heartbeat:-0}" -ge "$ROLLOUT_STARTED_AT" ]; then
      if [ "$READBACK_MODE" = observe ]; then
        echo "shared-volume-readback: ready (core receipt exact; scheduling state=${state} owner=${state_owner}; optional capability storage-v=${version:-0} gateway-v=${gateway:-0})"
        exit 0
      fi
      if [ "$version" = "$EXPECTED_SHARED_VOLUME_V" ] \
        && [ "$fingerprint" = "$EXPECTED_FINGERPRINT" ] && [ "$gateway" = "$EXPECTED_GATEWAY_V" ] \
        && [ "$gateway_fp" = "$EXPECTED_GATEWAY_FINGERPRINT" ]; then
        echo "shared-volume-readback: ready (scheduling state=${state} owner=${state_owner})"
        exit 0
      fi
    fi
  fi
  [ "$attempt" -lt "$ATTEMPTS" ] && sleep "$SLEEP_SECONDS"
done

if [ "$last_rows" != 1 ]; then
  echo "shared-volume-readback: the control plane returned $last_rows fresh rows for $HOST_TARGET (expected exactly 1)" >&2
elif [ -n "$last_seen" ]; then
  IFS='|' read -r agent state state_owner heartbeat version fingerprint gateway gateway_fp <<< "$last_seen"
  echo "shared-volume-readback: accepted host receipt disagrees with this rollout:" >&2
  mismatch() { printf '  %-28s expected %-46s got %s\n' "$1" "${2:-<empty>}" "${3:-<empty>}" >&2; }
  [ "$agent" = "$EXPECTED_AGENT_VERSION" ] || mismatch agent_version "$EXPECTED_AGENT_VERSION" "$agent"
  if [ "$state" != ready ] && ! { [ "$state_owner" = operator ] && [[ "$state" =~ ^(draining|quarantined)$ ]]; }; then
    mismatch scheduling_state 'ready or operator-owned draining/quarantined' "${state} (owner=${state_owner:-<empty>})"
  fi
  [ "${heartbeat:-0}" -ge "$ROLLOUT_STARTED_AT" ] || mismatch last_heartbeat ">= $ROLLOUT_STARTED_AT" "${heartbeat:-0}"
  if [ "$READBACK_MODE" = enforce ]; then
    [ "$version" = "$EXPECTED_SHARED_VOLUME_V" ] || mismatch shared_volume_v "$EXPECTED_SHARED_VOLUME_V" "$version"
    [ "$fingerprint" = "$EXPECTED_FINGERPRINT" ] || mismatch storage_fingerprint \
      "$([ -n "$EXPECTED_FINGERPRINT" ] && echo '<set>' || echo '<empty>')" \
      "$([ -n "$fingerprint" ] && echo '<set>' || echo '<empty>')"
    [ "$gateway" = "$EXPECTED_GATEWAY_V" ] || mismatch write_gateway_v "$EXPECTED_GATEWAY_V" "$gateway"
    [ "$gateway_fp" = "$EXPECTED_GATEWAY_FINGERPRINT" ] || mismatch write_gateway_fingerprint \
      "$([ -n "$EXPECTED_GATEWAY_FINGERPRINT" ] && echo '<set>' || echo '<empty>')" \
      "$([ -n "$gateway_fp" ] && echo '<set>' || echo '<empty>')"
  fi
fi
unavailable candidate-ready-fresh-exact-capability-not-accepted
