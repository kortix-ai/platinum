#!/usr/bin/env bash
# Tear down ONLY this rig's own project. Never a global prune: other work may
# share this Docker daemon.
set -euo pipefail
cd "$(dirname "$0")"
PROJECT=ptom-shadow
KEEP_DATA="${PT_OM_KEEP_DATA:-0}"
if [ "$KEEP_DATA" = "1" ]; then
  docker compose -p "$PROJECT" down
else
  docker compose -p "$PROJECT" down -v
fi
