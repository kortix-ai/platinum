#!/usr/bin/env bash
# Runs the pinned browser image locally (docker, linux/amd64) with Platinum's own supervisor
# (BROWSER_SUPERVISOR from apps/api/src/browsers/image.ts: same Chromium flags, same CDP proxy on
# :3000), sized like a browser sandbox, then points bench.ts at its CDP proxy and removes it.
#   verify/stealth/run-image.sh [bench.ts args...]
# Not a micro-VM: kernel, egress IP and clock come from the docker host. A rig browser is
# still the real thing (bench.ts --cdp <cdp_url>).
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/../.." && pwd)
port=${PT_STEALTH_PORT:-39300}
name=pt-stealth-image-$$
image=$(grep -o "docker.io/onkernel/chromium-headless@sha256:[0-9a-f]*" "$repo/apps/api/src/browsers/image.ts")
sup=$(mktemp -t pt-stealth-sup)
trap 'docker rm -f "$name" >/dev/null 2>&1 || true; rm -f "$sup"' EXIT
(cd "$repo" && bun -e "import {BROWSER_SUPERVISOR} from './apps/api/src/browsers/image.ts'; process.stdout.write(BROWSER_SUPERVISOR)") >"$sup"
docker run -d --rm --name "$name" --platform linux/amd64 --user root --cpus 2 --memory 2g --shm-size 1g \
  -p "127.0.0.1:$port:3000" -v "$sup:/pt-supervisor.sh:ro" --entrypoint sh "$image" /pt-supervisor.sh >/dev/null
# Ready when the in-guest probe Platinum itself uses would pass: a CDP answer through :3000.
for _ in $(seq 1 120); do
  docker exec "$name" sh -c "echo '{\"id\":1,\"method\":\"Browser.getVersion\"}' | timeout 3 websocat -1 -t ws://127.0.0.1:3000/ 2>/dev/null" | grep -q '"product"' && break
  sleep 1
done
docker exec "$name" sh -c "/usr/bin/chromium --version" || true
node "$here/bench.ts" --cdp "ws://127.0.0.1:$port/" --label image-local "$@"
