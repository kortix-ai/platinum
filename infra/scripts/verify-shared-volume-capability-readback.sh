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

# WHICH host states this gate accepts.
#
# It used to demand `ready` and nothing else, which made every roll of a fleet
# containing a deliberately parked host go red even when the roll fully
# succeeded. On the dev fleet 2026-08-30..09-02 that was every single run: each
# host reported "GATE PASS … CH proc(s) intact" and "rolled and gated healthy",
# and the workflow then failed on
#
#   shared-volume-readback: accepted host receipt disagrees with this rollout:
#     state    expected ready    got quarantined
#
# for 51.159.221.6 — a host an operator had quarantined on purpose.
#
# The inconsistency was internal to the same workflow. verify-fleet-list.sh
# already meets this exact case and treats it as ADVISORY by design:
#
#   ::warning:: target $h is not live+ready per the control plane
#               (lost, draining, or newly provisioned)
#
# with a comment saying the check "must never be the reason an emergency roll
# cannot run". So one step says a parked target is fine and rolls it, and a
# later step fails the fleet because it is parked. `quarantined` and `draining`
# are operator-set and STICKY (api/hosts.ts: only 'lost' auto-reverts), so the
# roll cannot clear them and must not require them cleared.
#
# What this gate is actually for is in its own header: "verifies the
# transactional row that scheduler admission will actually read" — the agent
# version and the capability fingerprints. A parked host's receipt still has to
# be exact, and it still is: every other field is compared unchanged below. Its
# state is simply not this gate's business, and a red run that means "an
# operator parked a host" is a red run nobody reads.
#
# Everything else still fails. `lost` in particular cannot reach here at all —
# the query only matches rows that heartbeated since the roll began, so a host
# the roll actually broke yields zero rows and takes the row-count path.
ACCEPTED_STATES="${PT_SHARED_VOLUME_READBACK_ACCEPTED_STATES:-ready draining quarantined}"
state_accepted() {
  local s="$1" a
  for a in $ACCEPTED_STATES; do [ "$s" = "$a" ] && return 0; done
  return 1
}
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
remote_query="psql \"\$(sudo grep -oP '(?<=^DATABASE_URL=).*' /etc/platinum.env | tr -d '\"')\" -At -F '|' -v ON_ERROR_STOP=1 -c \"SELECT agent_version, state, EXTRACT(EPOCH FROM last_heartbeat)::bigint, shared_volume_v, COALESCE(shared_volume_config_fingerprint, ''), shared_volume_write_gateway_v, COALESCE(shared_volume_write_gateway_fingerprint, '') FROM hosts WHERE public_ip = '$HOST_TARGET' AND last_heartbeat >= to_timestamp($ROLLOUT_STARTED_AT)\""
last_seen=''
last_rows=0
for attempt in $(seq 1 "$ATTEMPTS"); do
  rows="$($SSH_BIN -o BatchMode=yes -o ConnectTimeout=15 "$CP_TARGET" "$remote_query" 2>/dev/null || true)"
  row_count="$(printf '%s\n' "$rows" | sed '/^$/d' | wc -l | tr -d ' ')"
  last_rows="$row_count"
  if [ "$row_count" = 1 ]; then
    IFS='|' read -r agent state heartbeat version fingerprint gateway gateway_fp <<< "$rows"
    last_seen="$rows"
    if [ "$agent" = "$EXPECTED_AGENT_VERSION" ] && state_accepted "$state" \
      && [ "${heartbeat:-0}" -ge "$ROLLOUT_STARTED_AT" ]; then
      if [ "$READBACK_MODE" = observe ]; then
        echo "shared-volume-readback: ready (core receipt exact; optional capability storage-v=${version:-0} gateway-v=${gateway:-0})"
        exit 0
      fi
      if [ "$version" = "$EXPECTED_SHARED_VOLUME_V" ] \
        && [ "$fingerprint" = "$EXPECTED_FINGERPRINT" ] && [ "$gateway" = "$EXPECTED_GATEWAY_V" ] \
        && [ "$gateway_fp" = "$EXPECTED_GATEWAY_FINGERPRINT" ]; then
        echo "shared-volume-readback: ready"
        exit 0
      fi
    fi
  fi
  [ "$attempt" -lt "$ATTEMPTS" ] && sleep "$SLEEP_SECONDS"
done

if [ "$last_rows" != 1 ]; then
  echo "shared-volume-readback: the control plane returned $last_rows fresh rows for $HOST_TARGET (expected exactly 1)" >&2
elif [ -n "$last_seen" ]; then
  IFS='|' read -r agent state heartbeat version fingerprint gateway gateway_fp <<< "$last_seen"
  echo "shared-volume-readback: accepted host receipt disagrees with this rollout:" >&2
  mismatch() { printf '  %-28s expected %-46s got %s\n' "$1" "${2:-<empty>}" "${3:-<empty>}" >&2; }
  [ "$agent" = "$EXPECTED_AGENT_VERSION" ] || mismatch agent_version "$EXPECTED_AGENT_VERSION" "$agent"
  state_accepted "$state" || mismatch state "one of: $ACCEPTED_STATES" "$state"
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
