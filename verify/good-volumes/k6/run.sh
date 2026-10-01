#!/usr/bin/env bash
# Run one k6 script against the rig with credentials from .rig.env and the
# host-pinned templates from .state/hosts.json.
#
#   k6/run.sh api-mix|commit-storm|mount-storm [extra k6 args]
#
# From the load box, copy this directory there and export GV_CP, GV_API_KEY and
# GV_TEMPLATES instead; the scripts read nothing else.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
gv="$(cd "$here/.." && pwd)"
name="${1:?usage: k6/run.sh api-mix|commit-storm|mount-storm [k6 args]}"; shift
get() { sed -n "s/^$1=//p" "$gv/.rig.env" | tail -1; }

export GV_CP="${GV_CP:-http://localhost:$(get PORT)}"
export GV_API_KEY="${GV_API_KEY:-$(get GV_API_KEY)}"
if [ -z "${GV_TEMPLATES:-}" ] && [ -s "$gv/.state/hosts.json" ]; then
  GV_TEMPLATES="$(jq -r '[.[].template] | join(",")' "$gv/.state/hosts.json")"
fi
export GV_TEMPLATES="${GV_TEMPLATES:-gv-base}"
mkdir -p "$gv/.state/k6"
out="$gv/.state/k6/$name-$(date -u +%Y%m%dT%H%M%SZ).json"
echo "k6 $name -> $GV_CP (templates: $GV_TEMPLATES); summary $out"
exec k6 run --summary-export "$out" "$@" "$here/$name.js"
