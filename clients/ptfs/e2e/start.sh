#!/usr/bin/env bash
# Start the local ptfs e2e stack (server.ts) in the background.
#   DB=postgres://localhost:5432/<migrated db> clients/ptfs/e2e/start.sh <state dir>
# For multipart uploads, also PT_S3_ENDPOINT/PT_S3_BUCKET/PT_S3_ACCESS_KEY/
# PT_S3_SECRET_KEY of a local S3 server (e.g. `moto_server -p 9101`).
# Writes <state dir>/{server.json,server.log,server.pid,token,rotoken} (tokens 0600).
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
state=${1:?state dir}
mkdir -p "$state"
umask 077
# keys in the API's own shape: pt_live_<prefix>_<secret>
key() { echo "pt_live_$(openssl rand -hex 6)_$(openssl rand -hex 16)"; }
grep -q '^pt_live_' "$state/token" 2>/dev/null || key > "$state/token"
grep -q '^pt_live_' "$state/rotoken" 2>/dev/null || key > "$state/rotoken"
rm -f "$state/server.log" "$state/server.json"
cd "$here/../../../apps/api"
PTFS_E2E_TOKEN=$(cat "$state/token") PTFS_E2E_RO_TOKEN=$(cat "$state/rotoken") DATABASE_URL=${DB:?set DB} \
  nohup bun "$here/server.ts" > "$state/server.log" 2>&1 &
echo $! > "$state/server.pid"
for _ in $(seq 1 120); do
  if grep '^{"url".*}$' "$state/server.log" > "$state/server.json" 2>/dev/null && [ -s "$state/server.json" ]; then cat "$state/server.json"; exit 0; fi
  kill -0 "$(cat "$state/server.pid")" 2>/dev/null || { cat "$state/server.log"; exit 1; }
  sleep 0.5
done
echo "the stack did not start" >&2; exit 1
