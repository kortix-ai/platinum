#!/usr/bin/env bash
# Print the fleet profile as host.env lines (KEY=value): the values every fleet
# host runs with. host-install.sh's fleet_default is the one list (the roll's
# fleet-profile gate in deploy-hosts.sh reads the same function), so the served
# /install.sh writes exactly what a provider install and the gate expect.
# The installer's environment wins over the profile, an explicit 0 included.
# PT_FLEET_PROFILE=0 prints nothing.
set -euo pipefail
src="${1:-$(dirname "$0")/host-install.sh}"
[ "${PT_FLEET_PROFILE:-1}" = 0 ] && exit 0
fn=$(awk '/^fleet_default\(\) \{/{p=1} p{print} p&&/^}/{exit}' "$src")
[ -n "$fn" ] || { echo "fleet-profile-env: no fleet_default in $src" >&2; exit 1; }
eval "$fn"
for k in $(printf '%s\n' "$fn" | sed -n 's/^[[:space:]]*\(PT_[A-Z0-9_]*\)) .*/\1/p'); do
  v=$(printenv "$k" || true)
  [ -n "$v" ] || v=$(fleet_default "$k")
  v=$(printf %s "$v" | tr -d '\r\n')
  [ -n "$v" ] && printf '%s=%s\n' "$k" "$v"
done
exit 0
