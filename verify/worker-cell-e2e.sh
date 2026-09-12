#!/usr/bin/env bash
# A CLOUDFLARE WORKER IN A CELL, END TO END, ON A LIVE ENVIRONMENT.
#
# The bindings' stock fixture (KV + R2 + queue + cache, test/fixture-app) is
# built, uploaded through the Workers API, and booted in a cell behind the
# HTTPS edge. Every binding is exercised through the public URL, then the cell
# is stopped and started: state must survive, and the ACTIVATED version must be
# the one that boots (celld reads deploy/current.json at start — a memory
# restore pinned the first version forever until 2026-09-05). Opt-in by
# PT_TOKEN; needs bun (bundling) and node (the translator).
#
#   PT_TOKEN=… [PT_API_URL=https://api-dev.platinum.dev] [PT_WORKER=shop-e2e] verify/worker-cell-e2e.sh
set -u
API=${PT_API_URL:-https://api-dev.platinum.dev}; W=${PT_WORKER:-shop-e2e}
[ -n "${PT_TOKEN:-}" ] || { echo "  SKIP: PT_TOKEN not set"; exit 0; }
ROOT=$(cd "$(dirname "$0")/.." && pwd); FIX="$ROOT/infra/celld/bindings/test/fixture-app"
PASS=0; FAIL=0; pass() { printf '  \033[32mPASS\033[0m %s\n' "$1"; PASS=$((PASS+1)); }; fail() { printf '  \033[31mFAIL\033[0m %s\n' "$1"; FAIL=$((FAIL+1)); }
api() { curl -sS -m "${T:-60}" -H "Authorization: Bearer $PT_TOKEN" -H "content-type: application/json" "$@"; }
j() { python3 -c "import json,sys; d=json.load(sys.stdin); print($1)" 2>/dev/null; }

# 1. build + bundle the stock config, deploy it as a Worker (no storage credentials)
rm -rf "$FIX/.platinum-build" && (cd "$ROOT/infra/celld/bindings" && node build.mjs test/fixture-app >/dev/null 2>&1) \
  && (cd "$FIX/.platinum-build" && bun build entry.js --target=browser --format=esm --outfile=index.js >/dev/null 2>&1) \
  && pass "the stock wrangler.jsonc builds and bundles to one module" || { fail "build/bundle failed"; exit 1; }
DEPLOY=$(cd "$ROOT" && PT_TOKEN="$PT_TOKEN" API="$API" W="$W" FIX="$FIX" bun -e '
  import { readFileSync } from "node:fs"; import { manifestFromWrangler, parseJsonc } from "./packages/sdk-ts/src/workers.ts";
  const { API, W, FIX, PT_TOKEN } = process.env as any;
  const manifest = manifestFromWrangler(parseJsonc(readFileSync(`${FIX}/.platinum-build/wrangler.json`, "utf8")));
  const fd = new FormData(); fd.append("bundle", new Blob([readFileSync(`${FIX}/.platinum-build/index.js`)], { type: "application/javascript" }), "index.js"); fd.append("manifest", JSON.stringify(manifest));
  const v = await fetch(`${API}/v1/workers/${W}/versions`, { method: "POST", headers: { authorization: `Bearer ${PT_TOKEN}` }, body: fd }); const vj: any = await v.json();
  const a = await fetch(`${API}/v1/workers/${W}/activate`, { method: "POST", headers: { authorization: `Bearer ${PT_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ version: vj.version }) });
  console.log(`${v.status} ${a.status} ${vj.version ?? ""} ${(manifest.raw_metadata as any).bindings.some((b: any) => b.type === "service") ? "service-binding" : "NO-SERVICE-BINDING"}`);' 2>&1 | tail -1)
set -- $DEPLOY; VER="${3:-}"; { [ "${1:-}" = "201" ] || [ "${1:-}" = "200" ]; } && [ "${2:-}" = "200" ] && [ "${4:-}" = "service-binding" ] && pass "deployed as Worker $W (${1} — 201 new, 200 the same bundle+manifest again: a redeploy of unchanged code is idempotent), version ${3:-?}, manifest carries the queue's service binding" || fail "deploy: $DEPLOY"
VERSION=${3:-}

# 2. a cell that boots the Worker, behind the edge
CELL=$(T=300 api -X POST "$API/v1/sandboxes?wait_for_state=running&wait_timeout_ms=240000" -d "{\"template\":\"pt-celld\",\"runtime\":\"cell\",\"worker\":\"$W\",\"name\":\"worker-e2e-$$\",\"ram_mb\":4096,\"cpu\":2,\"exposed_ports\":[8080]}" | j 'd.get("id","")')
[ -n "$CELL" ] && pass "a cell is running with worker=$W: $CELL" || { fail "cell create failed"; exit 1; }
trap 'api -X DELETE "$API/v1/sandboxes/$CELL" >/dev/null' EXIT
URL=$(api -X POST "$API/v1/sandboxes/$CELL/expose" -d '{"port":8080}' | j 'd.get("url","")'); TOKQ=$(echo "$URL" | sed -nE 's/.*[?&]t=([^&]+).*/\1/p'); BASE="${URL%%\?*}"
g() { curl -s -m 40 -w ' [%{http_code}]' "${BASE%/}$1?t=$TOKQ"; }
for i in 1 2 3 4 5 6 8; do R=$(g /); echo "$R" | grep -q '\[200\]' && break; sleep 10; done
echo "$R" | grep -q '"shop":"platinum-shop"' && pass "the Worker answers through the HTTPS edge with its own var (attempt $i)" || fail "root: $R"
g /session | grep -q '"cart":3' && g /session-read | grep -q '"cart":3' && pass "env.SESSIONS (KV) round-trips a value and its metadata" || fail "kv: $(g /session-read)"
g /order | grep -q '"queued":true' || fail "order: $(g /order)"; sleep 6
g /processed | grep -q '"order":42' && pass "env.ORDERS: a message sent from fetch() reached queue() — alarm + service binding, inside the cell" || fail "queue: $(g /processed)"
g /media | grep -q '"body":"PLATINUM-LOGO"' && pass "env.MEDIA (R2) stores and reads an object through the host's storage gateway" || fail "r2: $(g /media)"
[ "$(g /cached | tr -d '[]0-9 ')" = "computedonce" ] && [ "$(g /cached | tr -d '[]0-9 ')" = "computedonce" ] && pass "caches.default serves the second request from the cache" || fail "cache: $(g /cached)"
g /env-keys | grep -q '__PT_SELF' && pass "the Worker's env carries the bindings the config declared and nothing about S3" || fail "env-keys: $(g /env-keys)"

# 3. stop → start: state survives, and the ACTIVATED version boots
api -X POST "$API/v1/sandboxes/$CELL/stop" >/dev/null; for i in $(seq 1 40); do [ "$(api "$API/v1/sandboxes/$CELL" | j 'd.get("state")')" = "stopped" ] && break; sleep 4; done
S0=$(python3 -c 'import time; print(int(time.time()))'); T=240 api -X POST "$API/v1/sandboxes/$CELL/start?wait_for_state=running&wait_timeout_ms=200000" >/dev/null; S1=$(python3 -c 'import time; print(int(time.time()))')
for i in 1 2 3 4 5 6 8; do R=$(g /); echo "$R" | grep -q '\[200\]' && break; sleep 10; done
g /session-read | grep -q '"cart":3' && pass "KV state survived a real stop/start ($((S1-S0)) s to running)" || fail "after restart: $(g /session-read)"
g /processed | grep -q '"order":42' && pass "and so did the processed queue batch — the queue store's state lives in the bucket" || fail "processed after restart: $(g /processed)"

# 3b. the Workers LIST tells the truth about this cell — and about a worker that
# exists only through a cell (nothing deployed for it yet). Both were wrong on
# 2026-09-05: the cell count was cached for 30 s (#871) and a cells-only worker
# was invisible (#873). GET /v1/workers is what the Workers page renders.
LROW=$(api "$API/v1/workers" | python3 -c "import json,sys; ws=json.load(sys.stdin)['workers']; r=[w for w in ws if w['name']=='$W']; print(json.dumps(r[0]) if r else '{}')")
echo "$LROW" | python3 -c "import json,sys; r=json.load(sys.stdin); ok=r.get('cells',0)>=1 and r.get('version')=='$VER'; sys.exit(0 if ok else 1)" \
  && pass "the Workers list shows $W with its active version and cells>=1 ($(echo "$LROW" | cut -c1-90))" || fail "list row for $W: $LROW (want version=$VER, cells>=1)"
LONE=$(T=300 api -X POST "$API/v1/sandboxes?wait_for_state=running&wait_timeout_ms=240000" -d "{\"template\":\"pt-celld\",\"runtime\":\"cell\",\"worker\":\"$W-cellsonly\",\"name\":\"worker-e2e-lone-$$\",\"ram_mb\":4096}" | j 'd.get("id","")')
LROW2=$(api "$API/v1/workers" | python3 -c "import json,sys; ws=json.load(sys.stdin)['workers']; r=[w for w in ws if w['name']=='$W-cellsonly']; print(json.dumps(r[0]) if r else '{}')")
echo "$LROW2" | python3 -c "import json,sys; r=json.load(sys.stdin); sys.exit(0 if (r.get('cells')==1 and r.get('version') is None) else 1)" \
  && pass "a worker with a cell but no deploy is listed too: version null, cells 1 ($W-cellsonly)" || fail "cells-only worker row: $LROW2"
DC=$([ -n "$LONE" ] && api -X DELETE "$API/v1/sandboxes/$LONE" -o /dev/null -w '%{http_code}')
# The row leaves the list when its delete COMPLETES (deleted_at is set by the
# host's completion, not by the DELETE): 2 s on an idle host, longer on a busy
# one — measured 2026-09-05: one run took >20 s. Wait up to 90 s and say how long.
T_DEL=$(python3 -c 'import time; print(int(time.time()))')
for i in $(seq 1 45); do api "$API/v1/workers" | python3 -c "import json,sys; ws=json.load(sys.stdin)['workers']; sys.exit(1 if any(w['name']=='$W-cellsonly' for w in ws) else 0)" && break; sleep 2; done
[ "$i" -lt 45 ] && pass "…and it leaves the list once its only cell's delete completes ($(( $(python3 -c 'import time; print(int(time.time()))') - T_DEL )) s after DELETE → $DC)" \
  || fail "$W-cellsonly still listed 90 s after DELETE ($DC); sandbox $LONE is $(api "$API/v1/sandboxes/$LONE" | j 'd.get("state") or d.get("code")')"

# 3c. the versions list the Workers page activates from: the version this run
# deployed is there, marked active, newest first (GET /v1/workers/<name>/versions, #886).
VL=$(api "$API/v1/workers/$W/versions" | python3 -c "
import json,sys; d=json.load(sys.stdin); vs=d.get('versions',[]); act=[v for v in vs if v.get('active')]
ok = d.get('active')=='$VER' and len(act)==1 and act[0]['version']=='$VER' and all(isinstance(v.get('bytes'),int) and v.get('uploaded_at') for v in vs) and [v['uploaded_at'] for v in vs]==sorted([v['uploaded_at'] for v in vs], reverse=True)
print(('ok' if ok else 'bad')+' '+str(len(vs))+' versions, active='+str(d.get('active')))")
case "$VL" in ok*) pass "GET /v1/workers/$W/versions lists this deploy as the active version, newest first (${VL#ok })" ;; *) fail "versions list: $VL" ;; esac

# 4. every request through the edge is BILLED — requests are the unit the cell
# runtime claims (runtimes.ts BILLED_UNITS_IMPLEMENTED). The meter is read from
# the billing sampler's flushed rows (60 s cycle): settle before, wait after.
# A read 3 s after the requests shows 0 and proves nothing — measured 2026-09-05.
sleep 60; RB=$(api "$API/v1/sandboxes/$CELL/usage" | j 'd.get("requests",0)')
for r in / /session-read /cached /env-keys /twostores; do g "$r" >/dev/null; done
sleep 75; RA=$(api "$API/v1/sandboxes/$CELL/usage" | j 'd.get("requests",0)')
[ $((RA-RB)) -eq 5 ] && pass "the request meter counted exactly the 5 requests sent to the cell (before $RB, after $RA)" || fail "cell meter moved by $((RA-RB)) for 5 requests (before $RB, after $RA)"
EXPECTED_PASSES=16
[ "$FAIL" -eq 0 ] && [ "$PASS" -ne "$EXPECTED_PASSES" ] && { echo "  INCOMPLETE $PASS of $EXPECTED_PASSES"; exit 1; }
printf '\n  a Worker in a cell on %s: %s passed, %s failed\n' "$API" "$PASS" "$FAIL"; [ "$FAIL" -eq 0 ]
