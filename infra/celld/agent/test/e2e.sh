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

# Pin the model to the scripted one for the whole run. Without this the suite
# uses whatever agent.config.json points at, so the moment anyone logs in to a
# real provider these claims stop being deterministic and start costing money.
export PT_AGENT_SCRIPTED=1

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
  node celldctl.mjs down >/dev/null 2>&1 || true
  [ -n "${STUB_PID:-}" ] && kill "$STUB_PID" 2>/dev/null || true
  lsof -ti tcp:7098 | xargs kill -9 2>/dev/null || true
}
trap cleanup EXIT

cell()   { curl -s -m 60 "http://127.0.0.1:${CELL_PORT}$1" "${@:2}"; }
daemon() { curl -s -m 20 "http://127.0.0.1:${DAEMON_PORT}$1" -H "authorization: Bearer ${TOKEN}" "${@:2}"; }
# strict=False: tool output carries raw newlines inside JSON strings, which JS
# accepts and Python's strict parser does not. The data is fine.
pyjson()  { python3 -c "import sys,json;d=json.loads(sys.stdin.read(),strict=False);$1"; }

# The container name and every celld flag come from agent.config.json via
# celldctl. This used to duplicate the docker line, which meant the suite ran a
# DIFFERENT node from the one celldctl manages: both wanted port 18080, the
# second lost, and the health check passed against the survivor. The suite then
# tested a deployment it had not made. celldctl catches that now, but the real
# fix is to stop having two launch paths.
CONTAINER=pt-cell-$(python3 -c "import json;print(json.load(open('agent.config.json'))['name'])")
start_cell() { node celldctl.mjs up >/dev/null 2>&1; }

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


# celldctl owns the daemon too (it claims the port first, so a leftover daemon
# with a different work root cannot answer for it).
rm -rf /tmp/agent-cell-work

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
docker kill "$CONTAINER" >/dev/null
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

echo "== 7. concurrent prompts to one cell do not interleave =="
# A session is sequential, but the Durable Object input gate does NOT make it so:
# it is released across an await on anything that is not storage, and a tool call
# is an await on HTTP. Before the queue in worker.js, six concurrent prompts
# produced every user message first and every turn afterwards — not a
# conversation, and each agent had already read a transcript missing the others.
CS="${SESSION}-conc"
for i in 1 2 3 4 5 6; do
  cell "/prompt?c=${CS}" -X POST -H 'content-type: application/json' \
    -d "{\"text\":\"p${i}\",\"script\":[{\"tool\":\"bash\",\"id\":\"z${i}\",\"args\":{\"command\":\"sleep 0.15; echo done${i}\"}},{\"text\":\"ok${i}\"}]}" >/dev/null &
done
wait
PATTERN=$(cell "/history?c=${CS}" | pyjson "
import re
seq=[]
for m in d['messages']:
    c=m['message'].get('content') or []
    kind=m['role']
    for b in c:
        if b.get('type')=='toolCall': kind='call'
    seq.append(kind)
# Collapse to the repeating unit; six clean turns are user,assistant,toolResult,assistant x6
print(','.join(seq))")
EXPECTED="user,call,toolResult,assistant"
OK=1
IFS=',' read -ra P <<< "$PATTERN"
for ((i=0; i<${#P[@]}; i+=4)); do
  GOT="${P[i]},${P[i+1]},${P[i+2]},${P[i+3]}"
  [ "$GOT" = "$EXPECTED" ] || OK=0
done
[ "${#P[@]}" = "24" ] && [ "$OK" = "1" ] \
  && pass "six concurrent prompts produced six clean turns, none interleaved" \
  || fail "interleaved transcript (${#P[@]} messages): ${PATTERN}"

echo "== 8. no secret reaches the bucket =="
# `celld deploy` uploads wrangler.json's vars into the deployment manifest. That
# is how a complete ChatGPT OAuth JWT ended up in three manifests under
# deploy/ptagent/ — in the org's S3 prefix on Platinum, versioned, readable by
# anything with bucket access, surviving every redeploy.
#
# Secrets now ride CELLD_VAR_* at the node instead. This asserts the outcome
# rather than the mechanism: scan every deployed object for anything that looks
# like a credential.
OBJS=$(docker run --rm --network host --entrypoint sh quay.io/minio/mc -c \
  "mc alias set m http://127.0.0.1:${MINIO_PORT} celldev celldev123 >/dev/null 2>&1
   mc find m/${BUCKET}/${PREFIX}/deploy --name '*.json' 2>/dev/null" 2>/dev/null | tr -d '\r')
# Feed path\0body\0 pairs to a real parser. Detection lives in
# test/scan-secrets.py because doing it with shell quoting inside a heredoc is
# how the first two versions of this check were wrong in opposite directions.
# In the `if` CONDITION, not before it: scan-secrets.py exits non-zero on a
# finding, and under `set -e` a plain assignment from it kills the suite before
# this claim can report. That is how the first mutation check "passed" — claim 8
# never ran at all.
if SCAN=$(while read -r obj; do
  [ -z "$obj" ] && continue
  printf '%s\0' "$obj"
  docker run --rm --network host --entrypoint sh quay.io/minio/mc -c \
    "mc alias set m http://127.0.0.1:${MINIO_PORT} celldev celldev123 >/dev/null 2>&1; mc cat '$obj' 2>/dev/null" 2>/dev/null
  printf '\0'
done <<< "$OBJS" | python3 test/scan-secrets.py); then
  pass "no credential value in any deployed object ($(echo "$SCAN" | grep -o 'scanned=[0-9]*'))"
else
  fail "credential values in the bucket: $(echo "$SCAN" | grep -v '^scanned=' | tr '\n' ' ')"
fi

echo "== 9. the PLATINUM tool backend: the platform's own API =="
# The daemon was a parallel exec service next to one the platform already has.
# These claims drive the real routes — /exec, /files, /files/list, /files/grep —
# against test/platinum-stub.mjs, which implements the contracts as
# apps/api/src/api/sandboxes.ts defines them (cmd as string OR argv, timeout_ms
# not seconds, the command's own failure inside `result`, `..` rejected).
lsof -ti tcp:7098 | xargs kill -9 2>/dev/null || true
rm -rf /tmp/platinum-stub-work
SANDBOX_ID=sbx_workspace SANDBOX_KEY=pt_live_stubkey PORT=7098 node test/platinum-stub.mjs >/tmp/stub.log 2>&1 &
STUB_PID=$!
for _ in $(seq 1 40); do grep -q 'platinum-stub' /tmp/stub.log 2>/dev/null && break; sleep 0.1; done

export PT_API_URL=http://host.docker.internal:7098
export PT_SANDBOX_KEY=pt_live_stubkey
export PT_WORKSPACE_ID=sbx_workspace
start_cell || fail "cell did not come up on the platinum backend"
BACKEND=$(cell "/model?c=x" | pyjson "print(d['tools']['backend'])")
[ "$BACKEND" = "platinum" ] || fail "backend is ${BACKEND}, not platinum"

PS="${SESSION}-plat"
cell "/prompt?c=${PS}" -X POST -H 'content-type: application/json' -d '{
 "text":"exercise","script":[
  {"tool":"write","id":"pw1","args":{"path":"src/app.py","content":"import os\nSECRET_MARKER = 1\nprint(\"hi\")"}},
  {"tool":"bash","id":"pb1","args":{"command":"python3 src/app.py"}},
  {"tool":"read","id":"pr1","args":{"path":"src/app.py","offset":1,"limit":1}},
  {"tool":"list","id":"pl1","args":{"path":"/"}},
  {"tool":"grep","id":"pg1","args":{"pattern":"SECRET_MARKER"}},
  {"text":"done"}]}' >/dev/null
RES=$(cell "/history?c=${PS}" | pyjson "
out=[]
for m in d['messages']:
    if m['role']=='toolResult':
        c=m['message'].get('content') or [{}]
        out.append((c[0].get('text') or '').strip().replace(chr(10),' '))
print('|'.join(out))")
case "$RES" in
  "wrote src/app.py|hi  [exit 0]|SECRET_MARKER = 1|d src|/src/app.py:2: SECRET_MARKER = 1")
    pass "write, bash, read, list and grep all ran through Platinum's API" ;;
  *) fail "platinum backend returned: ${RES}" ;;
esac

echo "== 10. a sandbox-scoped key cannot reach another sandbox =="
# sandboxScope.ts exists so an agent can be handed a credential that "cannot
# touch the rest of the org". Point the cell at a different sandbox id and the
# platform refuses — and the op ledger records the failure rather than losing it.
export PT_WORKSPACE_ID=sbx_someone_else
start_cell || fail "cell did not restart"
CS2="${SESSION}-confine"
cell "/prompt?c=${CS2}" -X POST -H 'content-type: application/json' \
  -d '{"text":"try","script":[{"tool":"bash","id":"cf1","args":{"command":"echo SHOULD_NOT_RUN"}},{"text":"done"}]}' >/dev/null
REFUSAL=$(cell "/history?c=${CS2}" | pyjson "
out=''
for m in d['messages']:
    if m['role']=='toolResult':
        c=m['message'].get('content') or [{}]
        out=(c[0].get('text') or '')
print(out[:120])")
LEDGER=$(cell "/ops?c=${CS2}" | pyjson "print(','.join(o['status'] for o in d['ops']))")
case "$REFUSAL" in
  *403*sandbox_scope*) [ "$LEDGER" = "error" ] \
      && pass "refused with the platform's own sandbox_scope, and the op is recorded failed" \
      || fail "refused, but the ledger says '${LEDGER}' rather than error" ;;
  *) fail "expected a scope refusal, got: ${REFUSAL}" ;;
esac
unset PT_API_URL PT_SANDBOX_KEY PT_WORKSPACE_ID
kill "$STUB_PID" 2>/dev/null || true

echo
echo "all ten claims hold."
