#!/usr/bin/env bash
# Bring up the Platinum shadow-metering evaluation rig.
#
# The project name is fixed here rather than inherited from the directory so the
# rig can never adopt, restart, or tear down containers belonging to another
# agent or another stack on a shared box.
set -euo pipefail
cd "$(dirname "$0")"

PROJECT=ptom-shadow
BUDGET_GIB="${PT_OM_DISK_BUDGET_GIB:-20}"

avail=$(df -BG --output=avail / | tail -1 | tr -dc '0-9')
if [ "$avail" -lt "$BUDGET_GIB" ]; then
  echo "refusing to start: ${avail}GiB free is under the ${BUDGET_GIB}GiB budget" >&2
  exit 1
fi

docker compose -p "$PROJECT" up -d --wait --wait-timeout 300
echo "--- rig up (project=$PROJECT) ---"
docker compose -p "$PROJECT" ps --format 'table {{.Service}}\t{{.Status}}'
echo "api: http://127.0.0.1:49888  (loopback only; tunnel, do not expose)"
