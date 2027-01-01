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
( cd "$SCRATCH" && npm init -y >/dev/null 2>&1 && npm install --silent e2b@2.35.0 @daytona/sdk@0.199.0 \
    @browserbasehq/sdk@2.30.0 steel-sdk@0.24.0 playwright-core@1.65.1 \
    @onkernel/sdk@0.159.0 browser-use-sdk@3.12.1 @hyperbrowser/sdk@1.6.0 anchorbrowser@1.0.0 >/dev/null 2>&1 )
# NODE_PATH is IGNORED by Node's ESM resolver, and both drivers are .mjs. A bare
# `import "@daytona/sdk"` therefore resolved against verify/compat/ — where there
# is no node_modules — and died with ERR_MODULE_NOT_FOUND before a single
# assertion ran. Copy the drivers next to the install instead; ESM walks up from
# the IMPORTING file, so this is the one placement that works.
export NODE_PATH="$SCRATCH/node_modules"
cp "$HERE"/*.mjs "$SCRATCH"/ 2>/dev/null || true

rc=0

echo; echo "== Daytona (real @daytona/sdk) =="
DAYTONA_API_KEY="$PT_TOKEN" DAYTONA_API_URL="${PT_API_URL%/}/api/daytona" \
  node "$SCRATCH/daytona_ts.mjs" || rc=1

echo; echo "== e2b (real e2b SDK) =="
if [ -n "${E2B_DOMAIN:-}" ]; then
  E2B_API_KEY="$PT_TOKEN" E2B_DOMAIN="$E2B_DOMAIN" \
    node "$SCRATCH/e2b_ts.mjs" || rc=1
else
  echo "skipped — set E2B_DOMAIN (e.g. e2b.127.0.0.1.nip.io) to run the e2b driver"
fi

echo; echo "== Browserbase + Steel (real @browserbasehq/sdk, steel-sdk, Playwright) =="
# Needs flags.compat_browserbase_enabled / flags.compat_steel_enabled and Browsers on for the org.
# PT_PROXY_COUNTRY=US runs every session on the managed residential proxy.
PT_TOKEN="$PT_TOKEN" PT_API_URL="$PT_API_URL" node "$SCRATCH/browsers_ts.mjs" || rc=1

echo; echo "== Kernel + Browser Use + Hyperbrowser + Anchor (real SDKs, Playwright) =="
# Needs flags.compat_{kernel,browser_use,hyperbrowser,anchor}_enabled and Browsers on for the org.
PT_TOKEN="$PT_TOKEN" PT_API_URL="$PT_API_URL" node "$SCRATCH/browsers_more_ts.mjs" || rc=1

echo; echo "== matrix source: packages/compat-matrix.json =="
echo "done (rc=$rc)"
exit $rc
