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
. "$(dirname "$0")/env.sh"

cleanup() { docker rm -f pt-shop-node >/dev/null 2>&1 || true; }
trap cleanup EXIT

docker image inspect "$CELLD_IMAGE" >/dev/null 2>&1 || { echo "  SKIP: celld image $CELLD_IMAGE not built (see ../pt-celld.spec.json)"; exit 0; }
IMG="$CELLD_IMAGE"
# celld deploy runs in a throwaway container of the same image, with the fixture
# mounted — no long-lived node is borrowed for it.
deploy_once() { docker run --rm --platform linux/amd64 --add-host=host.docker.internal:host-gateway \
  -v "$(pwd)/test/fixture-app:/shop" -e AWS_ACCESS_KEY_ID="$MINIO_ACCESS" -e AWS_SECRET_ACCESS_KEY="$SECRET" -e AWS_REGION=us-east-1 \
  --entrypoint sh "$IMG" -c "cd /shop/.platinum-build && celld deploy --bucket s3://cells/shop --endpoint http://host.docker.internal:${MINIO_PORT} --region us-east-1 $1" 2>&1; }
# The fixture's .platinum-build is deleted and rebuilt seconds before this mount.
# On macOS a fresh container can still see the OLD, empty directory for a moment
# ("no wrangler.jsonc or wrangler.json in .") — seen once in 18 sweeps on
# 2026-09-05 while every later step passed. One retry after a second absorbs the
# stale mount; a real missing config fails twice and is still reported.
deploy() { local out; out=$(deploy_once "$1"); case "$out" in *"no wrangler.jsonc or wrangler.json"*) sleep 1; out=$(deploy_once "$1") ;; esac; printf '%s\n' "$out"; }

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
DRY=$(deploy --dry-run)
echo "$DRY" | grep -q "Current Version ID" \
  && pass "celld bundles the generated project without complaint" \
  || fail "celld refused: $(echo "$DRY" | tail -3 | tr '\n' ' ')"

echo "== 3. it runs on a real node =="
deploy "" >/dev/null
# START FROM NOTHING. /processed is a KV key in the shop DO's SQLite, replicated
# to cells/shop — so across direct runs it ACCUMULATES, and a claim that greps
# it for "attempts":1 was satisfied by last week's entry. Measured: attempts off
# by one and a wrong queue name in the batch both SURVIVED this suite. The DO
# state is wiped here (the deployment under cells/shop/deploy is kept — the
# node loads it at startup); the guard runner did this already, which is why
# it and a bare ./test/e2e-wrangler.sh could disagree.
docker run --rm --network host --entrypoint sh quay.io/minio/mc -c \
  "mc alias set m http://127.0.0.1:${MINIO_PORT} ${MINIO_ACCESS} ${SECRET} >/dev/null 2>&1
   mc rm --recursive --force m/cells/shop/cells >/dev/null 2>&1; true" >/dev/null 2>&1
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
# THIS run's message, not any message: the store was empty at the start, so the
# last entry is the one fetch() just enqueued. Both fields are checked by value;
# the old grep for "attempts":1 matched history and never looked at the queue.
SHAPE=$(get /processed | python3 -c '
import json,sys
p=json.load(sys.stdin)["processed"]
last=p[-1] if p else {}
print("%d %s %s" % (len(p), last.get("attempts"), last.get("queue")))' 2>/dev/null)
[ "$SHAPE" = "1 1 orders" ] \
  && pass "and arrived with attempts=1 and its queue name, as Cloudflare delivers it (exactly one entry: attempts=1 queue=orders)" \
  || fail "batch shape wrong — want '1 1 orders' (count attempts queue), got '${SHAPE}': $(get /processed)"

# THE PLATFORM'S CREDENTIALS ARE NOT THE WORKER'S. The R2 binding above worked
# through SigV4 with the platform's key; user code must not be able to read it.
# D1 IS NOT TRANSLATED — celld implements it — and that is a claim, not a note:
# a translator that dropped d1_databases would leave env.DB undefined.
D1=$(get /d1)
case "$D1" in *'"d1":"ok"'*) pass "a stock d1_databases binding is a working D1 in the isolate — prepare().first() answered (celld's own D1, passed through)";; *) fail "D1 did not work: ${D1:0:160}";; esac

KEYS=$(get /env-keys)
case "$KEYS" in
  *PT_S3_*) fail "the platform's S3 credentials are READABLE from the Worker's env: ${KEYS}";;
  *'"keys"'*) pass "and the platform's S3 credentials are not in the Worker's env — the binding holds them";;
  *) fail "/env-keys returned: ${KEYS}";;
esac

# AN OUTSIDER CANNOT INVENT A BATCH. /__queue is how the queue store reaches the
# Worker; on Cloudflare no such route exists. A POST from outside carries no
# delivery token, so it falls through to the Worker's own fetch, unprocessed.
# The forged POST CARRIES a token header with a made-up value: a guard that only
# checks the header exists would accept it, and the unit claim for that case
# lives in queue-logic.mjs — this is the same claim on a real node.
curl -s -m 10 -o /dev/null -X POST "http://127.0.0.1:${NODE_PORT}/__queue" -H 'content-type: application/json' -H 'x-pt-delivery: forged' \
  -d '{"queue":"orders","messages":[{"id":"forged","timestamp":"2026-01-01T00:00:00.000Z","body":"{\"order\":1}","contentType":"json","attempts":1}]}'
FORGED=$(get /processed | python3 -c 'import json,sys; print(len(json.load(sys.stdin)["processed"]))' 2>/dev/null)
[ "$FORGED" = "1" ] \
  && pass "a forged POST to /__queue from outside — WITH a made-up delivery token — is not a delivery: still exactly 1 message processed" \
  || fail "a FORGED batch was processed — /processed has ${FORGED} entries after an outside POST to /__queue: $(get /processed)"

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
EXPECTED_PASSES=15
if [ "$FAIL" -eq 0 ] && [ "$PASS" -ne "$EXPECTED_PASSES" ]; then
  printf '  \033[31mINCOMPLETE\033[0m %s claims ran, expected %s\n' "$PASS" "$EXPECTED_PASSES"; exit 1
fi
[ "$FAIL" -eq 0 ] \
  && echo "  a stock Cloudflare Worker runs on Platinum: ${PASS} claims" \
  || echo "  ${FAIL} of $((PASS+FAIL)) claims failed"
exit "$FAIL"
