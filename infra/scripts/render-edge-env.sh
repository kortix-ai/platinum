#!/usr/bin/env bash
# THE EDGE PROXY'S ENVIRONMENT, DERIVED FROM THE HOST'S.
#
# apps/edge reads CONTROL_PLANE_URL and ADMIN_TOKEN to wake a stopped sandbox
# when a request arrives for its preview URL (auto-resume). The installer wrote
# an edge-proxy.env with neither, so on every host the wake POST went to the
# default http://127.0.0.1:3000 with a placeholder token and every auto-resume
# died after a 30 s poll as a 404 (measured on dev 2026-09-05). This renders
# them from host.env — the same control plane and the same host key the agent
# uses — keeping whatever else edge-proxy.env already holds (DATABASE_URL,
# EDGE_HMAC_SECRET). Idempotent: run it on install and on every deploy.
#
#   render-edge-env.sh [host.env] [edge-proxy.env]
set -euo pipefail
HOST_ENV="${1:-/etc/platinum/host.env}"
EDGE_ENV="${2:-/etc/platinum/edge-proxy.env}"
[ -r "$HOST_ENV" ] || { echo "render-edge-env: $HOST_ENV is not readable" >&2; exit 2; }
val() { sed -n "s/^$1=//p" "$HOST_ENV" | tail -1; }
CP=$(val CONTROL_PLANE_URL); TOK=$(val ADMIN_TOKEN)
[ -n "$CP" ] || { echo "render-edge-env: host.env has no CONTROL_PLANE_URL — the edge could not wake anything" >&2; exit 3; }
[ -n "$TOK" ] || { echo "render-edge-env: host.env has no ADMIN_TOKEN — the edge could not authenticate a wake" >&2; exit 3; }
TMP="$EDGE_ENV.new"
{ [ -f "$EDGE_ENV" ] && grep -vE '^(CONTROL_PLANE_URL|ADMIN_TOKEN|EDGE_PORT)=' "$EDGE_ENV" || true
  echo "EDGE_PORT=${EDGE_PORT:-80}"
  echo "CONTROL_PLANE_URL=$CP"
  echo "ADMIN_TOKEN=$TOK"; } > "$TMP"
chmod 0600 "$TMP" && mv "$TMP" "$EDGE_ENV"
echo "render-edge-env: $EDGE_ENV → control plane $CP, $(grep -cE '^[A-Z_]+=' "$EDGE_ENV") keys"
