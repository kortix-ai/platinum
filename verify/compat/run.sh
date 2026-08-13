#!/usr/bin/env bash
# Vendor-compatibility conformance orchestrator. Installs the REAL vendor SDKs
# and drives them against a live Platinum control plane. See README.md.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
: "${PT_TOKEN:?set PT_TOKEN=pt_live_…}"
: "${PT_API_URL:=http://127.0.0.1:3000}"

echo "== preflight: control plane reachable? =="
if ! curl -fsS "${PT_API_URL}/health" >/dev/null; then
  echo "control plane not reachable at ${PT_API_URL} — start it first" >&2
  exit 2
fi

SCRATCH="$(mktemp -d)"
trap 'rm -rf "$SCRATCH"' EXIT
echo "== installing real vendor SDKs into $SCRATCH =="
( cd "$SCRATCH" && npm init -y >/dev/null 2>&1 && npm install --silent e2b@2.35.0 @daytona/sdk@0.199.0 >/dev/null 2>&1 )
# Node's ESM resolver deliberately ignores NODE_PATH. Run temporary copies of
# the drivers beside the freshly installed packages so the real ESM SDKs are
# resolved from this isolated install instead of a checkout-global dependency.
cp "$HERE/daytona_ts.mjs" "$HERE/e2b_ts.mjs" "$SCRATCH/"

if [ -z "${PT_TEMPLATE:-}" ]; then
  PT_TEMPLATE=$(curl --max-time 15 -fsSL -H "Authorization: Bearer $PT_TOKEN" \
    "${PT_API_URL%/}/v1/templates" \
    | jq -r '[.[] | select(.state == "ready")][0].name // empty')
  [ -n "$PT_TEMPLATE" ] || { echo "no ready template on ${PT_API_URL}" >&2; exit 2; }
fi
export PT_TEMPLATE
echo "== live template: $PT_TEMPLATE =="

rc=0

echo; echo "== Daytona (real @daytona/sdk) =="
# PT_NATIVE_API_URL is the /v1 root. A few checks have to set up fixtures the
# compatibility surface does not expose (volumes, for one), and hanging /v1/... off
# DAYTONA_API_URL would address /api/daytona/v1/... — a path that answers 404 and
# quietly turns those assertions into skips.
DAYTONA_API_KEY="$PT_TOKEN" DAYTONA_API_URL="${PT_API_URL%/}/api/daytona" \
  PT_NATIVE_API_URL="${PT_API_URL%/}" \
  node "$SCRATCH/daytona_ts.mjs" || rc=1

echo; echo "== e2b (real e2b SDK) =="
if [ -n "${E2B_DOMAIN:-}" ]; then
  # e2b 2.35+ validates its hosted-cloud key prefix client-side. Its documented
  # alternative-deployment switch keeps the real SDK/auth header intact while
  # allowing Platinum's native pt_live_* credential format.
  E2B_API_KEY="$PT_TOKEN" E2B_DOMAIN="$E2B_DOMAIN" E2B_VALIDATE_API_KEY=false \
    node "$SCRATCH/e2b_ts.mjs" || rc=1
else
  echo "FAIL  e2b driver did not run — set E2B_DOMAIN (e.g. e2b.127.0.0.1.nip.io)"
  rc=1
fi

echo; echo "== matrix source: packages/compat-matrix.json =="
echo "done (rc=$rc)"
exit $rc
