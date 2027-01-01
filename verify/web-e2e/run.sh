#!/usr/bin/env bash
# The dashboard's browser control UI, end to end (dashboard-browsers.mjs; its header lists the settings).
# DASH_E2E_SCRIPT=<file> runs another script here instead (home-phone-nav.mjs: the phone navigation).
#
#   verify/web-e2e/run.sh                                        # this checkout's web app, against Dev
#   DASH_E2E_WEB_DIR=/path/to/worktree/apps/web verify/web-e2e/run.sh   # another branch's web app
#   DASH_E2E_VARIANTS=headful DASH_E2E_OUT=/tmp/run1 verify/web-e2e/run.sh
#
# Installs Playwright once into $DASH_E2E_DEPS (default ~/.cache/pt-dash-e2e), outside the repo, and
# the web app's packages when its node_modules is missing. Exit 0 = every step passed and no browser
# is left; 1 = a step failed or a browser is left; 2 = the run could not start.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
pw=1.65.1
deps=${DASH_E2E_DEPS:-$HOME/.cache/pt-dash-e2e}
web=${DASH_E2E_WEB_DIR:-$here/../../apps/web}

have=$(node -e "try { console.log(require('$deps/node_modules/playwright/package.json').version) } catch { console.log('') }")
if [ "$have" != "$pw" ]; then
  mkdir -p "$deps"
  [ -f "$deps/package.json" ] || echo '{ "private": true }' > "$deps/package.json"
  npm i --prefix "$deps" --no-save --no-audit --no-fund "playwright@$pw" >&2
fi
# Chromium for this Playwright: fetched only when it is not there yet.
if ! node -e "const fs = require('fs'); const { chromium } = require('$deps/node_modules/playwright'); process.exit(fs.existsSync(chromium.executablePath()) ? 0 : 1)"; then
  (cd "$deps" && npx --no-install playwright install chromium >&2)
fi

if [ -z "${DASH_E2E_WEB_URL:-}" ] && [ ! -d "$web/node_modules" ]; then
  (cd "$web" && bun install --frozen-lockfile >&2)
fi

export DASH_E2E_DEPS=$deps
export DASH_E2E_WEB_DIR=$(cd "$web" && pwd)
exec node "$here/${DASH_E2E_SCRIPT:-dashboard-browsers.mjs}" "$@"
