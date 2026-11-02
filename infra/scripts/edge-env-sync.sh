#!/usr/bin/env bash
# Re-render /etc/platinum/edge-proxy.env once the host-agent has adopted its
# per-host control-plane key, and restart the edge if the bearer changed.
# Runs from platinum-edge-env-sync.service on every boot, and again whenever the
# agent adopts a new key (it starts the unit itself); idempotent, never
# fails the boot: a host that never bootstrap-registered (ADMIN_TOKEN fleets)
# simply keeps host.env's bearer, which render-edge-env.sh already handles.
set -euo pipefail
KEY="${HOST_API_KEY_FILE:-/var/lib/platinum/host-api-key}"
HOST_ENV="${1:-/etc/platinum/host.env}"
EDGE_ENV="${2:-/etc/platinum/edge-proxy.env}"
RENDER="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/render-edge-env.sh"
WAIT_S="${PT_EDGE_ENV_SYNC_WAIT_S:-300}"
# The agent writes this after this boot's /register. Until then a key on disk may
# be one the register is about to replace (a host re-enrolled to another control
# plane keeps the old plane's key until it registers), so waiting only for the
# key to exist would hand the edge a key the control plane refuses.
REGISTERED="${PT_HOST_REGISTERED_FILE:-/run/platinum/host-registered}"

[ -f "$EDGE_ENV" ] || { echo "edge-env-sync: no $EDGE_ENV — nothing to sync"; exit 0; }
waited=0
while [ ! -e "$REGISTERED" ] && [ "$waited" -lt "$WAIT_S" ]; do sleep 2; waited=$((waited + 2)); done
[ -e "$REGISTERED" ] || echo "edge-env-sync: the host agent did not register within ${WAIT_S}s — using the key on disk, if any"
if [ ! -s "$KEY" ]; then
  echo "edge-env-sync: $KEY did not appear within ${WAIT_S}s — edge keeps host.env's bearer"
  exit 0
fi
before=$(sha256sum "$EDGE_ENV" | cut -d' ' -f1)
bash "$RENDER" "$HOST_ENV" "$EDGE_ENV" "$KEY"
after=$(sha256sum "$EDGE_ENV" | cut -d' ' -f1)
if [ "$before" = "$after" ]; then echo "edge-env-sync: edge bearer already current"; exit 0; fi
systemctl restart platinum-edge-proxy
echo "edge-env-sync: edge bearer re-rendered from $KEY — edge-proxy restarted"
