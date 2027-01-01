#!/usr/bin/env bash
# collect.sh — the configuration one machine actually runs, as names, never secrets.
#
# Run as root on a control plane or host: `{ echo "SALT=<hex> KNOBS='A B'"; cat collect.sh; } | ssh m 'sudo bash -s'`.
# For every Platinum unit present it reads the unit's EnvironmentFile= files and Environment= lines and prints
#
#   <role>:<NAME>#<hash>          every variable: hash = sha256(SALT + value), 12 hex — equal values compare
#                                 equal inside one run, and the value itself never leaves the machine
#   <role>:<NAME>=<value>         additionally, for names listed in KNOBS: non-secret switches whose value matters
#
# Roles, not unit names, so a prod machine and a lane machine compare: cp (platinum-control-plane@blue|green on
# prod, platinum-lane-cp on the load lane), edge (platinum-edge-proxy), agent (platinum-host-agent).
set -u
: "${SALT:?collect.sh: SALT is not set}"
KNOBS=" ${KNOBS:-} "
secretish='(KEY|SECRET|TOKEN|PASSWORD|PASSWD|DSN|_URL|CREDENTIAL|PRIVATE|CERT|_CA_|PUBKEY|SSH)'
emit() { # role name value
  local h; h=$(printf '%s%s' "$SALT" "$3" | sha256sum | cut -c1-12)
  printf '%s:%s#%s\n' "$1" "$2" "$h"
  if [[ "$KNOBS" == *" $2 "* ]] && ! [[ "$2" =~ $secretish ]]; then printf '%s:%s=%s\n' "$1" "$2" "$3"; fi
}
unit_env() { # role unit
  local role=$1 unit=$2 f line name value
  for f in $(systemctl cat "$unit" 2>/dev/null | sed -n 's/^EnvironmentFile=-\{0,1\}//p'); do
    [ -r "$f" ] || continue
    while IFS= read -r line || [ -n "$line" ]; do
      line=${line#export }
      [[ "$line" =~ ^([A-Za-z_][A-Za-z0-9_]*)=(.*)$ ]] || continue
      name=${BASH_REMATCH[1]}; value=${BASH_REMATCH[2]}
      value=${value%\"}; value=${value#\"}; value=${value%\'}; value=${value#\'}
      emit "$role" "$name" "$value"
    done < "$f"
  done
  systemctl cat "$unit" 2>/dev/null | sed -n 's/^Environment=//p' | tr ' ' '\n' | tr -d '"' | while IFS= read -r line; do
    [[ "$line" =~ ^([A-Za-z_][A-Za-z0-9_]*)=(.*)$ ]] && emit "$role" "${BASH_REMATCH[1]}" "${BASH_REMATCH[2]}"
  done
}
for u in platinum-control-plane@blue platinum-control-plane@green platinum-lane-cp; do
  systemctl cat "$u" >/dev/null 2>&1 && { unit_env cp "$u"; break; }
done
for pair in edge:platinum-edge-proxy agent:platinum-host-agent; do
  systemctl cat "${pair#*:}" >/dev/null 2>&1 && unit_env "${pair%%:*}" "${pair#*:}"
done | sort -u
