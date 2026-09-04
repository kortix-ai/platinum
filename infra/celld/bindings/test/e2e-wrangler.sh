#!/usr/bin/env bash
# THE WHOLE PROMISE, END TO END.
#
# A stock Cloudflare project — the wrangler.jsonc a developer already has, with
# comments and trailing commas, declaring kv_namespaces, r2_buckets and queues —
# is built, deployed to a real celld node, and every binding is exercised in a
# real V8 isolate against real S3.
#
# The claims below are the promise itself. If they hold, "the same file deploys
# on Platinum" is true; if any fails, it is marketing.
set -uo pipefail
cd "$(dirname "$0")/.."

PASS=0; FAIL=0
pass() { printf '  \033[32mPASS\033[0m %s\n' "$1"; PASS=$((PASS+1)); }
fail() { printf '  \033[31mFAIL\033[0m %s\n' "$1"; FAIL=$((FAIL+1)); }
NODE_PORT=18081
CELL=$(docker ps --filter name=pt-cell --format '{{.Names}}' | head -1)

cleanup() { docker rm -f pt-shop-node >/dev/null 2>&1 || true; }
trap cleanup EXIT

if [ -z "$CELL" ]; then echo "  SKIP: no celld node running (start one with ../agent/celldctl.mjs up)"; exit 0; fi
SECRET="${AWS_SECRET_ACCESS_KEY:-$(python3 -c "import json;print(json.load(open('../agent/agent.config.json'))['targets']['local']['credentials']['secret_key'])")}"
IMG=$(docker inspect "$CELL" --format '{{.Config.Image}}')

echo "== 1. a stock Cloudflare config builds =="
rm -rf test/fixture-app/.platinum-build
BUILD=$(node build.mjs test/fixture-app 2>&1)
echo "$BUILD" | grep -q "1 KV, 1 R2" \
  && pass "the build found the bindings the config declared" \
  || fail "build reported: ${BUILD}"

# The keys celld REFUSES must be gone, and the ones it needs must be present.
python3 - <<'PY' && pass "the generated config drops what celld refuses and adds what it needs" || fail "generated config is wrong"
import json, sys
c = json.load(open("test/fixture-app/.platinum-build/wrangler.json"))
assert not any(k in c for k in ("kv_namespaces", "r2_buckets", "queues")), "refused keys survived"
assert c["durable_objects"]["bindings"][0]["class_name"] == "PlatinumStore"
assert any(m.get("new_sqlite_classes") == ["PlatinumStore"] for m in c["migrations"])
assert c["services"][0]["binding"] == "__PT_SELF"
assert c["vars"]["SHOP_NAME"] == "platinum-shop", "the user's own vars must survive"
assert "__PLATINUM_BINDINGS" in c["vars"]
PY

echo "== 2. celld itself accepts it =="
docker exec "$CELL" rm -rf /shop 2>/dev/null
docker cp test/fixture-app "$CELL":/shop >/dev/null 2>&1
DRY=$(docker exec "$CELL" sh -c 'cd /shop/.platinum-build && celld deploy --bucket s3://cells/shop --endpoint http://host.docker.internal:19000 --region us-east-1 --dry-run' 2>&1)
echo "$DRY" | grep -q "Current Version ID" \
  && pass "celld bundles the generated project without complaint" \
  || fail "celld refused: $(echo "$DRY" | tail -3 | tr '\n' ' ')"

echo "== 3. it runs on a real node =="
docker exec "$CELL" sh -c 'cd /shop/.platinum-build && celld deploy --bucket s3://cells/shop --endpoint http://host.docker.internal:19000 --region us-east-1' >/dev/null 2>&1
docker rm -f pt-shop-node >/dev/null 2>&1
docker run -d --name pt-shop-node --platform linux/amd64 --memory 512m \
  -e AWS_ACCESS_KEY_ID=celldev -e AWS_SECRET_ACCESS_KEY="$SECRET" -e AWS_REGION=us-east-1 \
  -e CELLD_NODE=shop-node-0 \
  -e CELLD_VAR_PT_S3_ENDPOINT=http://host.docker.internal:19000 \
  -e CELLD_VAR_PT_S3_ACCESS_KEY_ID=celldev \
  -e CELLD_VAR_PT_S3_SECRET_ACCESS_KEY="$SECRET" \
  -e CELLD_VAR_PT_S3_REGION=us-east-1 \
  -p ${NODE_PORT}:8080 --add-host=host.docker.internal:host-gateway \
  "$IMG" celld --bucket s3://cells/shop --endpoint http://host.docker.internal:19000 --region us-east-1 \
  --listen 0.0.0.0:8080 --internal-listen 0.0.0.0:8090 --advertise 127.0.0.1:8090 >/dev/null 2>&1
for _ in $(seq 1 100); do [ "$(curl -s -o /dev/null -w '%{http_code}' -m 2 http://127.0.0.1:${NODE_PORT}/)" = "200" ] && break; sleep 0.25; done
get() { curl -s -m 10 "http://127.0.0.1:${NODE_PORT}$1"; }

# TWO CLAIMS, NOT ONE. This was a single check whose failure said only
# "root returned: ...", so a Worker that did not serve and a Worker that served
# with its vars deleted produced the same message — and the mutation that
# deletes them could not be told from a broken node.
ROOT=$(get /)
echo "$ROOT" | grep -q '{' \
  && pass "the Worker serves from a real isolate on a real node" \
  || fail "the Worker did not serve; root returned: ${ROOT:-nothing}"
echo "$ROOT" | grep -q '"shop":"platinum-shop"' \
  && pass "and its own vars survived the translation" \
  || fail "the Worker's vars did not survive the translation; root returned: ${ROOT:-nothing}"

echo "== 4. KV, in a real isolate =="
S=$(get /session)
echo "$S" | grep -q '"cart":3' && echo "$S" | grep -q '"region":"eu"' \
  && pass "env.SESSIONS round-trips a JSON value AND its metadata" \
  || fail "/session returned: ${S}"

echo "== 5. R2, against real S3 =="
M=$(get /media)
echo "$M" | grep -q 'PLATINUM-LOGO' && echo "$M" | grep -q '"size":13' \
  && pass "env.MEDIA stores and reads an object through SigV4" \
  || fail "/media returned: ${M}"
echo "$M" | grep -q '"missing":null' \
  && pass "and a missing object is null, not a thrown 404" \
  || fail "the null contract broke: ${M}"

echo "== 6. Queues, produced by a fetch and consumed by queue() =="
BEFORE=$(get /processed | python3 -c 'import json,sys;print(len(json.load(sys.stdin)["processed"]))' 2>/dev/null || echo 0)
get /order >/dev/null
DELIVERED=0
for _ in $(seq 1 40); do
  AFTER=$(get /processed | python3 -c 'import json,sys;print(len(json.load(sys.stdin)["processed"]))' 2>/dev/null || echo 0)
  [ "$AFTER" -gt "$BEFORE" ] && { DELIVERED=1; break; }
  sleep 0.5
done
[ "$DELIVERED" = "1" ] \
  && pass "a message sent from fetch() reached queue() — via an alarm and a service binding" \
  || fail "the message was never delivered (${BEFORE} -> ${AFTER:-?})"
get /processed | grep -q '"attempts":1' \
  && pass "and arrived with attempts=1 and its queue name, as Cloudflare delivers it" \
  || fail "batch shape wrong: $(get /processed)"

echo "== 7. the Cache API, which celld does not have at all =="
# A key this run has never used: the cell's SQLite outlives the test, so a
# fixed key would hit an entry an earlier run left behind — the cache working
# and the claim being wrong.
V=$(date +%s)-$$
C1=$(curl -s -m 10 -D- -o/dev/null "http://127.0.0.1:${NODE_PORT}/cached?v=${V}" | tr -d '\r' | grep -i '^x-cache' | awk '{print $2}')
C2=$(curl -s -m 10 -D- -o/dev/null "http://127.0.0.1:${NODE_PORT}/cached?v=${V}" | tr -d '\r' | grep -i '^x-cache' | awk '{print $2}')
[ "$C1" = "MISS" ] && [ "$C2" = "HIT" ] \
  && pass "caches.default missed then hit — a global that is undefined in celld" \
  || fail "cache went ${C1:-none} then ${C2:-none}"

echo "== 8. HTMLRewriter, which celld does not have either =="
R=$(get /rewrite)
echo "$R" | grep -q "<h1>New</h1>" && echo "$R" | grep -q 'rel="noopener"' \
  && pass "a global HTMLRewriter rewrote the page in a real isolate" \
  || fail "/rewrite returned: ${R}"

echo

# A COUNT, NOT A CLOSING SENTENCE. These already tally PASS and print it; what
# was missing is anything comparing that tally to what the suite is supposed to
# run. A run that aborts after three claims prints "3 claims" in a sentence that
# reads exactly like success.
EXPECTED_PASSES=12
if [ "$FAIL" -eq 0 ] && [ "$PASS" -ne "$EXPECTED_PASSES" ]; then
  printf '  \033[31mINCOMPLETE\033[0m %s claims ran, expected %s\n' "$PASS" "$EXPECTED_PASSES"; exit 1
fi
[ "$FAIL" -eq 0 ] \
  && echo "  a stock Cloudflare Worker runs on Platinum: ${PASS} claims" \
  || echo "  ${FAIL} of $((PASS+FAIL)) claims failed"
exit "$FAIL"
