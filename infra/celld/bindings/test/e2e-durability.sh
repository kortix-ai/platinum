#!/usr/bin/env bash
# DO THE BINDINGS SURVIVE THEIR DURABLE OBJECT BEING EVICTED?
#
# e2e-wrangler.sh writes and reads back immediately, so every binding claim in it
# holds even if the store loses everything the moment it leaves memory. And an
# idle store leaving memory is not an edge case — measured on celld 0.3.0, that
# is the normal way an idle cell exists.
#
# The two failures this is looking for are the ones a customer would notice
# last and trust least: a KV namespace that forgets, and a queue that silently
# drops a message it accepted.
set -uo pipefail
cd "$(dirname "$0")/.."

PASS=0; FAIL=0
pass() { printf '  \033[32mPASS\033[0m %s\n' "$1"; PASS=$((PASS+1)); }
fail() { printf '  \033[31mFAIL\033[0m %s\n' "$1"; FAIL=$((FAIL+1)); }
PORT=18082
cleanup() { docker rm -f pt-dur-node pt-cap-node >/dev/null 2>&1 || true; }
trap cleanup EXIT

docker version >/dev/null 2>&1 || { echo "  SKIP: no docker"; exit 0; }
. "$(dirname "$0")/env.sh"
docker image inspect "$CELLD_IMAGE" >/dev/null 2>&1 || { echo "  SKIP: celld image $CELLD_IMAGE not built (see ../pt-celld.spec.json)"; exit 0; }
IMG="$CELLD_IMAGE"

rm -rf test/fixture-app/.platinum-build
node build.mjs test/fixture-app >/dev/null 2>&1 || { echo "  SKIP: build failed"; exit 0; }
# celld deploy runs in a throwaway container of the same image, with the fixture
# mounted — the pi agent's node used to be borrowed for this and is gone.
docker run --rm --platform linux/amd64 --add-host=host.docker.internal:host-gateway \
  -v "$(pwd)/test/fixture-app:/dur" -e AWS_ACCESS_KEY_ID="$MINIO_ACCESS" -e AWS_SECRET_ACCESS_KEY="$SECRET" -e AWS_REGION=us-east-1 \
  --entrypoint sh "$IMG" -c "cd /dur/.platinum-build && celld deploy --bucket s3://cells/dur --endpoint http://host.docker.internal:19000 --region us-east-1" >/dev/null 2>&1

# WHY 2 AND NOT 1.
#
# `route failed: CapacityExhausted` was observed once at cap=1 and looked like a
# hard rule — "the cap must exceed the stores one request touches". It is not:
# a route that reads a KV namespace AND sends to a queue succeeds at cap=1,
# because celld evicts one to make room for the other and the request touches
# them in sequence. The claim was written, failed to reproduce, and was removed
# rather than kept as a coin toss.
#
# 2 is used because it evicts hard while leaving room for the fixture to work
# without thrashing on every single access.
RESIDENT_CAP=2

# START FROM AN EMPTY STORE, or the durability claims prove nothing.
#
# A cell's SQLite is replicated to the bucket and survives the container. So
# `u1` written by yesterday's run is still there today, and "the value is still
# there after the store was pushed out of memory" is satisfied by THAT — with no
# write from this run at all.
#
# Measured: with the KV put disabled entirely, both KV claims passed against a
# bucket holding 2,555 objects from earlier runs, and the only failure was an
# unrelated queue claim. With cells/dur/cells cleared first, the same mutation
# fails them immediately:
#
#   FAIL /session after eviction: {"value":null,"metadata":null}
#
# The deployment is left alone; only the cells are removed. The node loads the
# deployment at startup and would have nothing to serve without it.
docker run --rm --network host --entrypoint sh quay.io/minio/mc -c \
  "mc alias set m http://127.0.0.1:${MINIO_PORT:-19000} celldev ${SECRET} >/dev/null 2>&1
   mc rm --recursive --force m/cells/dur/cells >/dev/null 2>&1; true" >/dev/null 2>&1

docker rm -f pt-dur-node >/dev/null 2>&1
docker run -d --name pt-dur-node --platform linux/amd64 --memory 512m \
  -e AWS_ACCESS_KEY_ID=celldev -e AWS_SECRET_ACCESS_KEY="$SECRET" -e AWS_REGION=us-east-1 \
  -e CELLD_NODE=dur-node-0 -e CELLD_MAX_RESIDENT_CELLS=${RESIDENT_CAP} \
  -e CELLD_VAR_PT_S3_ENDPOINT=http://host.docker.internal:19000 \
  -e CELLD_VAR_PT_S3_ACCESS_KEY_ID=celldev \
  -e CELLD_VAR_PT_S3_SECRET_ACCESS_KEY="$SECRET" -e CELLD_VAR_PT_S3_REGION=us-east-1 \
  -p ${PORT}:8080 --add-host=host.docker.internal:host-gateway \
  "$IMG" celld --bucket s3://cells/dur --endpoint http://host.docker.internal:19000 --region us-east-1 \
  --listen 0.0.0.0:8080 --internal-listen 0.0.0.0:8090 --advertise 127.0.0.1:8090 >/dev/null 2>&1
# A NODE THAT DOES NOT COME UP IS A FAILURE, NOT A SKIP.
#
# Everything this suite depends on has already been checked above: docker runs,
# the image exists, the fixture built, the deploy landed in the bucket. So a
# node that never serves is the thing under test breaking, and the old
# `exit 0` reported that as an absent dependency — five eviction claims
# vanished with one indented line no summary showed. Measured in sweep 2026-09-07:
# `durability INCOMPLETE: 0 of 5 claims ran`, and the whole reason lived in
# /tmp/binding-durability.log as "SKIP: node never served". The claims that went
# missing are exactly the ones nothing else covers — that a KV value, a queued
# message and a cache survive their cell being evicted.
#
# The budget is 90 s rather than 30 s because this node boots THIRD, after
# boot-supervise and e2e-wrangler, on a machine that has been pulling an amd64
# image through emulation for several minutes; 30 s was comfortable standalone
# and a coin flip inside the sweep, which is the worst place to be flaky.
for _ in $(seq 1 360); do [ "$(curl -s -o /dev/null -w '%{http_code}' -m 2 http://127.0.0.1:${PORT}/)" = "200" ] && break; sleep 0.25; done
get() { curl -s -m 20 "http://127.0.0.1:${PORT}$1"; }
if [ "$(curl -s -o /dev/null -w '%{http_code}' -m 5 http://127.0.0.1:${PORT}/)" != "200" ]; then
  echo "  FAIL the node never served on :${PORT} — docker, the image and the deploy were all fine"
  echo "  ---- pt-dur-node logs ----"; docker logs --tail 30 pt-dur-node 2>&1 | sed 's/^/  /'
  exit 1
fi

evicted_since() {   # $1 = scope hash, prints the fresh= values seen for it
  docker logs pt-dur-node 2>&1 | grep "$1" | grep -oE 'fresh=(true|false)' | tr '\n' ' '
}

echo "== 1. a KV namespace outlives its Durable Object =="
# WRITE in one request, READ in another, with the eviction in between. Using
# /session for both would write and read inside a single request, and that claim
# passes even when the store keeps nothing at all — verified by mutation: with
# KV held in memory instead of SQLite it still went green.
get /session >/dev/null
KVH=$(docker logs pt-dur-node 2>&1 | grep -oE "scope=PlatinumStore:[a-f0-9]{64}" | head -1 | cut -d: -f2)
get "/evict?n=25&tag=kv" >/dev/null
S=$(get /session-read)
echo "$S" | grep -q '"cart":3' \
  && pass "the value is still there after the store was pushed out of memory" \
  || fail "/session after eviction: ${S}"
echo "$S" | grep -q '"region":"eu"' \
  && pass "and so is its metadata, which is stored beside it rather than in it" \
  || fail "metadata lost: ${S}"
EV=$(evicted_since "$KVH")
case "$EV" in
  *"fresh=false"*) pass "the KV store really was evicted and rebuilt (${EV})" ;;
  *) fail "THE STORE WAS NEVER EVICTED — the two claims above prove nothing (${EV})" ;;
esac

echo "== 2. a queued message is not lost to an eviction =="
# The worst thing a queue can do is accept a message and silently drop it. The
# message is sent, the store is evicted before delivery, and the consumer must
# still receive it.
BEFORE=$(get /processed | python3 -c 'import json,sys;print(len(json.load(sys.stdin)["processed"]))' 2>/dev/null || echo 0)
get /order >/dev/null
get "/evict?n=25&tag=q" >/dev/null
# ONE read after a fixed wait, not a polling loop. Polling /processed touches
# the KV store on every pass, which at this cap evicts the queue again each
# time — the test was starving the thing it was waiting for.
# Bounded poll, matched to what was measured: delivery after an eviction lands
# in about 5 seconds, with one outlier past 12. Polling does not starve it —
# tested with total silence for 20s and with traffic every 2s, both delivered.
AFTER=$BEFORE
for _ in $(seq 1 8); do
  sleep 5
  AFTER=$(get /processed | python3 -c 'import json,sys;print(len(json.load(sys.stdin)["processed"]))' 2>/dev/null || echo "$BEFORE")
  [ "${AFTER:-0}" -gt "${BEFORE:-0}" ] && break
done
[ "${AFTER:-0}" -gt "${BEFORE:-0}" ] \
  && pass "a message sent before the eviction is still delivered (${BEFORE} -> ${AFTER}) — celld wakes an evicted cell for its alarm" \
  || fail "THE QUEUE DROPPED A MESSAGE IT ACCEPTED (${BEFORE} -> ${AFTER:-?})"

echo "== 3. the cache is allowed to forget, and says so =="
# A cache losing an entry is CORRECT — it is a cache. The claim is only that a
# miss is a miss and not an error, because the alternative is a Worker that
# throws when its cache is cold.
V=$(date +%s)-$$
C1=$(curl -s -m 20 -D- -o/dev/null "http://127.0.0.1:${PORT}/cached?v=${V}" | tr -d '\r' | grep -i '^x-cache' | awk '{print $2}')
get "/evict?n=25&tag=c" >/dev/null
C2=$(curl -s -m 20 -D- -o/dev/null "http://127.0.0.1:${PORT}/cached?v=${V}" | tr -d '\r' | grep -i '^x-cache' | awk '{print $2}')
[ "$C1" = "MISS" ] && [ -n "$C2" ] \
  && pass "the cache answers after eviction, hit or miss, without erroring (${C1} then ${C2})" \
  || fail "the cache broke across eviction: ${C1} then ${C2:-none}"

echo

# A COUNT, NOT A CLOSING SENTENCE. These already tally PASS and print it; what
# was missing is anything comparing that tally to what the suite is supposed to
# run. A run that aborts after three claims prints "3 claims" in a sentence that
# reads exactly like success.
EXPECTED_PASSES=5
if [ "$FAIL" -eq 0 ] && [ "$PASS" -ne "$EXPECTED_PASSES" ]; then
  printf '  \033[31mINCOMPLETE\033[0m %s claims ran, expected %s\n' "$PASS" "$EXPECTED_PASSES"; exit 1
fi
[ "$FAIL" -eq 0 ] \
  && echo "  the bindings survive eviction: ${PASS} claims" \
  || echo "  ${FAIL} of $((PASS+FAIL)) claims failed"
exit "$FAIL"
