#!/usr/bin/env bash
# Find a host's regional control plane before mutation. Multiple HA listeners
# may read the same host row; a match in different regions is an error.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
host="${1:?host public IP required}"
[[ "$host" =~ ^[0-9A-Fa-f:.]+$ ]] || { echo 'resolve-host-cp: invalid host IP' >&2; exit 2; }
pairs=$(CP_ALIAS= python3 "$ROOT/infra/scripts/select-cp-targets.py")
selected=''
selected_region=''
selected_origin=''
for pair in $pairs; do
  target="${pair#*=}"
  region=$(printf "SELECT region FROM hosts WHERE public_ip = '%s' AND last_heartbeat > now() - interval '5 minutes';\n" "$host" \
    | bash "$ROOT/infra/scripts/read-cp-runtime.sh" "$target" query)
  [ -n "$region" ] || continue
  [[ "$region" != *$'\n'* ]] || { echo 'resolve-host-cp: ambiguous fresh host rows' >&2; exit 1; }
  metadata=$(bash "$ROOT/infra/scripts/read-cp-runtime.sh" "$target" metadata)
  origin=$(printf '%s' "$metadata" | jq -er '.origin | select(length > 0)')
  # A host's region may be a legacy datacenter name and an unscoped CP may
  # manage several of those. Ownership comes from its fresh regional DB row;
  # the host's configured origin is separately checked before deploy-hosts mutates.
  if [ -n "$selected" ] && { [ "$selected_region" != "$region" ] || [ "$selected_origin" != "$origin" ]; }; then
    echo 'resolve-host-cp: host address is present in different regions/origins' >&2; exit 1
  fi
  selected="${selected:-$target}"
  selected_region="$region"
  selected_origin="$origin"
done
[ -n "$selected" ] || { echo 'resolve-host-cp: no fresh regional owner for host' >&2; exit 1; }
jq -n --arg target "$selected" --arg origin "$selected_origin" --arg region "$selected_region" \
  '{target: $target, origin: $origin, region: $region}'
