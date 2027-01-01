#!/usr/bin/env bash
# Roll this worktree's control plane onto midday (same datacenter as the
# hosts), apply both migration lanes there, and restart it. The Mac reaches it
# through `ssh -L 3092:127.0.0.1:3092 ubuntu@100.110.106.21`, so the dashboard
# and harness keep using http://localhost:3092.
#   usage: ./deploy-cp-midday.sh
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../.." && pwd)"
m=ubuntu@100.110.106.21

rsync -a --delete --exclude node_modules "$root/apps/api/" "$m:/opt/pt-rig/apps/api/"
for p in sdk-ts mcp cli; do
  rsync -a --delete --exclude node_modules --exclude dist "$root/packages/$p/" "$m:/opt/pt-rig/packages/$p/"
done
ssh "$m" 'set -e
  cd /opt/pt-rig/apps/api
  ~/.bun/bin/bun install --frozen-lockfile >/dev/null
  set -a; . /opt/pt-rig/midday.env; set +a
  ~/.bun/bin/bun run db:migrate 2>&1 | tail -1
  for f in migrations/*.sql; do
    case "$f" in *bauth_cutover.sql) continue ;; esac
    psql "$DATABASE_URL" -q -v ON_ERROR_STOP=0 -f "$f" >/dev/null 2>&1 || true
  done
  sudo systemctl restart pt-rig-cp
  for i in $(seq 1 30); do curl -sf localhost:3092/health >/dev/null && break; sleep 1; done
  echo "cp: $(systemctl is-active pt-rig-cp) health=$(curl -s -o /dev/null -w %{http_code} localhost:3092/health)"'
if ! curl -sf localhost:3092/health >/dev/null 2>&1; then
  ssh -f -N -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -L 3092:127.0.0.1:3092 "$m"
fi
echo "tunnel: $(curl -s -o /dev/null -w %{http_code} localhost:3092/health)"
