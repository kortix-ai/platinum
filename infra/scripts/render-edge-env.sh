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
# EDGE_HMAC_SECRET), and stamps PT_PRODUCTION=1 once that secret is known to be
# real. Idempotent: run it on install and on every deploy.
#
#   render-edge-env.sh [host.env] [edge-proxy.env]
set -euo pipefail
HOST_ENV="${1:-/etc/platinum/host.env}"
EDGE_ENV="${2:-/etc/platinum/edge-proxy.env}"
# THE HOST'S REAL BEARER. In secure mode host.env's ADMIN_TOKEN is the SINGLE-USE
# bootstrap token, consumed by /register; the control plane then mints a per-host
# key which the agent adopts and persists here (HOST_API_KEY_FILE in the agent).
# An edge given the consumed token 401s on every wake and the request ends 404
# after the 30 s poll — measured on dev 2026-09-05 after the first render.
HOST_KEY_FILE="${3:-${HOST_API_KEY_FILE:-/var/lib/platinum/host-api-key}}"
[ -r "$HOST_ENV" ] || { echo "render-edge-env: $HOST_ENV is not readable" >&2; exit 2; }
val() { sed -n "s/^$1=//p" "$HOST_ENV" | tail -1; }
CP=$(val CONTROL_PLANE_URL); TOK=$(val ADMIN_TOKEN); SRC="host.env ADMIN_TOKEN"
if [ -s "$HOST_KEY_FILE" ]; then TOK=$(tr -d '[:space:]' < "$HOST_KEY_FILE"); SRC="the adopted per-host key ($HOST_KEY_FILE)"; fi
[ -n "$CP" ] || { echo "render-edge-env: host.env has no CONTROL_PLANE_URL — the edge could not wake anything" >&2; exit 3; }
[ -n "$TOK" ] || { echo "render-edge-env: host.env has no ADMIN_TOKEN — the edge could not authenticate a wake" >&2; exit 3; }
# The edge's direct tcp bindings poll (directTcp.ts) goes out as `self` with the
# per-host key, which names its host. Only a legacy host on the shared admin
# token needs the id spelled out, resolved as the agent resolves it (main.go:
# HOST_ID env, then the persisted file).
HOST_ID_FILE="${HOST_ID_FILE:-/var/lib/platinum/host-id}"
HID=""
if [ "$SRC" = "host.env ADMIN_TOKEN" ]; then
  HID=$(val HOST_ID)
  if [ -z "$HID" ] && [ -s "$HOST_ID_FILE" ]; then HID=$(tr -d '[:space:]' < "$HOST_ID_FILE"); fi
fi
# THE HOST THIS EDGE SERVES, whatever the bearer. A route the edge reads from
# its own database must name a sandbox placed on this host: guest addresses
# repeat across hosts, so dialling another host's sandbox here reaches nobody,
# or another tenant (apps/edge/src/hostBinding.ts). Resolved exactly as the
# agent registers: host.env HOST_ID, then host.env's HOST_ID_FILE (EU prod
# names /etc/platinum/host-id, a directory the edge's user cannot read), then
# the default file. Unresolved (a host not registered yet) writes nothing and
# the edge says at start that the check is off; edge-env-sync re-renders once
# the agent has registered.
EHID=$(val HOST_ID)
HIDF=$(val HOST_ID_FILE); HIDF=${HIDF:-$HOST_ID_FILE}
# Never fails the render: the id only arms a check, the rest of the env is what serves.
for f in "$HIDF" "$HOST_ID_FILE"; do
  if [ -z "$EHID" ] && [ -r "$f" ] && [ -s "$f" ]; then EHID=$(tr -d '[:space:]' < "$f" || true); fi
done
if [ -n "$EHID" ] && ! printf '%s' "$EHID" | grep -qE '^[A-Za-z0-9_-]+$'; then
  echo "render-edge-env: ignoring a host id that is not an id ($(printf '%s' "$EHID" | wc -c | tr -d ' ') bytes)" >&2; EHID=""
fi
# THE PREVIEW-TOKEN SECRET MUST BE REAL BEFORE THIS EDGE IS TOLD IT IS PRODUCTION.
# The edge verifies every private preview token with EDGE_HMAC_SECRET. Unset,
# it used to fall back to the dev default published in the source, so anyone
# could mint a token for any sandbox port; its PT_PRODUCTION guard never fired
# because no writer of this file set PT_PRODUCTION. It does now (below), and
# under PT_PRODUCTION=1 the edge refuses to START without a real secret
# (apps/edge/src/previewToken.ts resolveEdgePreviewSecret). So check here
# first: refusing to render leaves the file untouched and fails the roll at
# this step, while the edge that is running keeps serving. Values are compared,
# never printed.
PUBLISHED_DEV_SECRET='dev-hmac-secret-change-in-production-please'
HMAC=""
[ -f "$EDGE_ENV" ] && HMAC=$(sed -n 's/^EDGE_HMAC_SECRET=//p' "$EDGE_ENV" | tail -1)
HMAC="${HMAC#"${HMAC%%[![:space:]]*}"}"; HMAC="${HMAC%"${HMAC##*[![:space:]]}"}"   # as systemd reads it: trimmed,
HMAC=${HMAC#\"}; HMAC=${HMAC%\"}; HMAC=${HMAC#\'}; HMAC=${HMAC%\'}                     # one pair of quotes stripped
if [ -z "$HMAC" ] || [ "$HMAC" = "$PUBLISHED_DEV_SECRET" ]; then
  echo "render-edge-env: $EDGE_ENV has no real EDGE_HMAC_SECRET (missing, empty, or the published dev default) — refusing to render; set the CP's secret there first (it MUST equal the control plane's EDGE_HMAC_SECRET)" >&2
  exit 4
fi
HMAC=""
# The listen port: EDGE_PORT from the environment, else the one the installer
# wrote (PT_EDGE_PORT on the control plane, not 80 when :80 is taken on this
# machine), else 80. A value that is not a port is 80.
EPORT=${EDGE_PORT:-}
[ -n "$EPORT" ] || { [ -f "$EDGE_ENV" ] && EPORT=$(sed -n 's/^EDGE_PORT=//p' "$EDGE_ENV" | tail -1); } || true
case "$EPORT" in ''|*[!0-9]*) EPORT=80 ;; *) [ "$EPORT" -ge 1 ] && [ "$EPORT" -le 65535 ] || EPORT=80 ;; esac
TMP="$EDGE_ENV.new"
{ [ -f "$EDGE_ENV" ] && grep -vE '^(CONTROL_PLANE_URL|ADMIN_TOKEN|EDGE_PORT|HOST_ID|EDGE_HOST_ID|PT_PRODUCTION)=' "$EDGE_ENV" || true
  echo "EDGE_PORT=$EPORT"
  echo "CONTROL_PLANE_URL=$CP"
  echo "ADMIN_TOKEN=$TOK"
  # Every edge this script renders serves a real lane (Dev, Staging, Prod, the
  # bench/load lanes): never the dev fallbacks. The check above is what makes
  # this safe to write.
  echo "PT_PRODUCTION=1"
  if [ -n "$HID" ]; then echo "HOST_ID=$HID"; fi
  if [ -n "$EHID" ]; then echo "EDGE_HOST_ID=$EHID"; fi; } > "$TMP"
chmod 0600 "$TMP" && mv "$TMP" "$EDGE_ENV"
echo "render-edge-env: $EDGE_ENV → control plane $CP, bearer from $SRC, $(grep -cE '^[A-Z_]+=' "$EDGE_ENV") keys"
