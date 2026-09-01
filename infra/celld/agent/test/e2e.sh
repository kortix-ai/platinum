#!/usr/bin/env bash
# PI-IN-A-CELL, END TO END, ON A REAL CELLD NODE.
#
# Not a mock and not miniflare: the pinned celld 0.3.0 binary from
# infra/celld/pt-celld.spec.json, a real S3 (MinIO), a real deployment through
# `celld deploy`, and a real V8 isolate with real SQLite.
#
# Five claims, in the order they build on each other. Each one FAILS LOUDLY
# rather than warning, because a durability test that degrades to a warning is
# how you end up believing something you never measured:
#
#   1. the agent bundle loads and serves inside a cell
#   2. a prompt drives pi's loop to a tool call, which reaches a real shell
#   3. the transcript is in the cell's own SQLite, in pi's message shape
#   4. replaying a toolCallId does NOT re-execute the command
#   5. SIGKILL the node, start a new process, and the transcript comes back
#
# (5) is the one that matters: it is "a session survives the death of the thing
# running it", which is the entire reason to put an agent in a cell.
set -euo pipefail
cd "$(dirname "$0")/.."

BUCKET=${BUCKET:-cells}
PREFIX=${PREFIX:-orgs/demo}
MINIO_PORT=${MINIO_PORT:-19000}
CELL_PORT=${CELL_PORT:-18080}
DAEMON_PORT=${DAEMON_PORT:-7070}
TOKEN=${TOKEN:-dev-token}
# STABLE, because celld routes a cell to its OWNER by node id. A node that comes
# back with a fresh identity is not the owner, and every request to that cell
# answers `DurableObjectRoutingError: The Durable Object owner is currently
# unreachable` until the old lease expires. Measured the hard way; it is the same
# hazard celld-boot.sh calls "the 36x one".
NODE_ID=${NODE_ID:-agent-node-0}
SESSION=e2e-$$

pass() { printf '  \033[32mPASS\033[0m %s\n' "$1"; }
fail() { printf '  \033[31mFAIL\033[0m %s\n' "$1"; exit 1; }

cleanup() {
  docker rm -f pt-cell >/dev/null 2>&1 || true
  [ -n "${DAEMON_PID:-}" ] && kill "$DAEMON_PID" 2>/dev/null || true
}
trap cleanup EXIT

cell()   { curl -s -m 60 "http://127.0.0.1:${CELL_PORT}$1" "${@:2}"; }
daemon() { curl -s -m 20 "http://127.0.0.1:${DAEMON_PORT}$1" -H "authorization: Bearer ${TOKEN}" "${@:2}"; }
# strict=False: tool output carries raw newlines inside JSON strings, which JS
# accepts and Python's strict parser does not. The data is fine.
pyjson()  { python3 -c "import sys,json;d=json.loads(sys.stdin.read(),strict=False);$1"; }

start_cell() {
  docker rm -f pt-cell >/dev/null 2>&1 || true
  docker run -d --name pt-cell --platform linux/amd64 -p "${CELL_PORT}:8080" \
    -e AWS_ACCESS_KEY_ID=celldev -e AWS_SECRET_ACCESS_KEY=celldev123 -e AWS_REGION=us-east-1 \
    -e "CELLD_NODE=${NODE_ID}" \
    --add-host=host.docker.internal:host-gateway \
    pt-celld:0.3.0 celld --bucket "s3://${BUCKET}/${PREFIX}" \
      --endpoint "http://host.docker.internal:${MINIO_PORT}" --region us-east-1 \
      --listen 0.0.0.0:8080 --internal-listen 0.0.0.0:8090 --advertise 127.0.0.1:8090 >/dev/null
  for _ in $(seq 1 90); do
    [ "$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:${CELL_PORT}/health" 2>/dev/null)" = "200" ] && return 0
    sleep 0.5
  done
  return 1
}

echo "== setup =="
docker inspect pt-minio >/dev/null 2>&1 || {
  docker run -d --name pt-minio -p "${MINIO_PORT}:9000" \
    -e MINIO_ROOT_USER=celldev -e MINIO_ROOT_PASSWORD=celldev123 \
    quay.io/minio/minio server /data >/dev/null
  sleep 3
}
docker start pt-minio >/dev/null 2>&1 || true
docker run --rm --network host --entrypoint sh quay.io/minio/mc -c \
  "mc alias set m http://127.0.0.1:${MINIO_PORT} celldev celldev123 >/dev/null 2>&1 && mc mb -p m/${BUCKET} >/dev/null 2>&1 || true" >/dev/null 2>&1
npm run --silent build >/dev/null
docker run --rm --platform linux/amd64 -v "$PWD:/app" -w /app \
  -e AWS_ACCESS_KEY_ID=celldev -e AWS_SECRET_ACCESS_KEY=celldev123 -e AWS_REGION=us-east-1 \
  --add-host=host.docker.internal:host-gateway \
  pt-celld:0.3.0 celld deploy . --bucket "s3://${BUCKET}/${PREFIX}" \
    --endpoint "http://host.docker.internal:${MINIO_PORT}" --region us-east-1 >/dev/null

rm -rf /tmp/agent-cell-work
# Take the port before binding it. A daemon left over from an earlier run keeps
# answering /health, so the new one crashes on EADDRINUSE and the suite tests a
# STALE daemon with a different work root — which fails as "no shell side
# effect" and sends you looking in entirely the wrong place.
lsof -ti tcp:"$DAEMON_PORT" | xargs kill -9 2>/dev/null || true
TOKEN="$TOKEN" PORT="$DAEMON_PORT" node daemon/server.js >/tmp/daemon.log 2>&1 &
DAEMON_PID=$!
for _ in $(seq 1 40); do daemon /health | grep -q '"ok":true' && break; sleep 0.25; done
daemon /health | grep -q '"ok":true' || fail "the tool daemon never came up (see /tmp/daemon.log)"

echo "== 1. the cell serves the agent bundle =="
start_cell || fail "cell never became healthy"
cell /health | grep -q 'pi-in-a-cell' && pass "agent worker is live inside celld" || fail "wrong worker served"

echo "== 2. a prompt reaches a real shell =="
cell "/prompt?c=${SESSION}" -X POST -H 'content-type: application/json' -d '{"text":"go"}' >/dev/null
PROOF=$(cat "/tmp/agent-cell-work/${SESSION}/proof.txt" 2>/dev/null || echo "")
[ "$PROOF" = "AGENT_RAN_42" ] \
  && pass "the tool ran a real command (proof.txt = $PROOF)" \
  || fail "no shell side effect; got '${PROOF}'"

echo "== 3. the transcript is in the cell's SQLite, in pi's shape =="
ROLES=$(cell "/history?c=${SESSION}" | pyjson "print(','.join(m['role'] for m in d['messages']))")
[ "$ROLES" = "user,assistant,toolResult,assistant" ] \
  && pass "transcript is user,assistant,toolResult,assistant" \
  || fail "unexpected transcript: ${ROLES}"

echo "== 4. replaying a toolCallId does not re-execute =="
RUNS_BEFORE=$(daemon /_ops | pyjson "print(sum(o['runs'] for o in d['ops']))")
cell "/prompt?c=${SESSION}" -X POST -H 'content-type: application/json' -d '{"text":"again"}' >/dev/null
RUNS_AFTER=$(daemon /_ops | pyjson "print(sum(o['runs'] for o in d['ops']))")
REPLAYED=$(cell "/history?c=${SESSION}" | pyjson "print(sum(1 for m in d['messages'] if m['role']=='toolResult' and (m['message'].get('details') or {}).get('replayed')))")
[ "$RUNS_BEFORE" = "$RUNS_AFTER" ] && [ "$REPLAYED" -ge 1 ] \
  && pass "retry served from the ledger (runs stayed ${RUNS_AFTER}, replayed=${REPLAYED})" \
  || fail "the command re-ran: ${RUNS_BEFORE} -> ${RUNS_AFTER}, replayed=${REPLAYED}"

echo "== 5. the session survives SIGKILL of the node =="
BEFORE=$(cell "/history?c=${SESSION}" | pyjson "print(len(d['messages']))")
docker kill pt-cell >/dev/null
start_cell || fail "the replacement node never became healthy"
AFTER=""
for _ in $(seq 1 40); do
  AFTER=$(cell "/history?c=${SESSION}" | pyjson "print(len(d['messages']))" 2>/dev/null || echo "")
  [ -n "$AFTER" ] && break
  sleep 0.5
done
[ -n "$AFTER" ] && [ "$AFTER" = "$BEFORE" ] \
  && pass "a new process read all ${AFTER} messages back from the bucket" \
  || fail "transcript did not survive: ${BEFORE} before, '${AFTER}' after"

echo "== 6. every tool works, not just bash =="
# bash alone passing proves the transport, not the tool set. write creates a
# NESTED path, read takes a slice (offset 1, limit 1) so a whole-file read would
# fail it, and bash then observes what write actually wrote.
TOOLS_SESSION="${SESSION}-tools"
cell "/prompt?c=${TOOLS_SESSION}" -X POST -H 'content-type: application/json' -d '{
 "text":"exercise every tool",
 "script":[
  {"tool":"write","id":"w1","args":{"path":"notes/hello.txt","content":"line-one\nline-two\nline-three"}},
  {"tool":"read","id":"r1","args":{"path":"notes/hello.txt","offset":1,"limit":1}},
  {"tool":"bash","id":"b1","args":{"command":"wc -l < notes/hello.txt"}},
  {"text":"all three tools used"}
 ]}' >/dev/null
RESULTS=$(cell "/history?c=${TOOLS_SESSION}" | pyjson "
import json
out=[]
for m in d['messages']:
    if m['role']=='toolResult':
        c=m['message'].get('content') or [{}]
        out.append((c[0].get('text') or '').strip())
print('|'.join(out))")
case "$RESULTS" in
  "wrote notes/hello.txt|line-two|2"*) pass "write, read (sliced) and bash all worked: ${RESULTS}" ;;
  *) fail "tool results were: ${RESULTS}" ;;
esac
KINDS=$(cell "/ops?c=${TOOLS_SESSION}" | pyjson "print(','.join(sorted(o['kind'] for o in d['ops'])))")
[ "$KINDS" = "bash,read,write" ] \
  && pass "all three are in the op ledger (${KINDS})" \
  || fail "op ledger holds: ${KINDS}"

echo
echo "all six claims hold."
