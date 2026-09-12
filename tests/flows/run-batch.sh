#!/usr/bin/env bash
# Record every Platinum feature flow as its own directed video on one reusable
# Development recorder sandbox. Uploads each GIF to the qa-recordings GitHub
# release and writes /tmp/flow-manifest.json with one entry per flow.
#
# Hard rules (from the flowcheck skill):
#   - DEV ONLY (api-dev.platinum.dev / dev.platinum.dev). Never prod.
#   - PT_QA_API_KEY (dedicated QA org). Never the personal pt CLI profile.
#   - One reusable qa-recorder sandbox for the whole batch. Delete on exit.
#   - vsock flakes: retry /files and /exec twice, 5s apart.
#   - BLOCKED != FAIL. A rig failure is never reported as a product defect.
set -uo pipefail

API='https://api-dev.platinum.dev'
AUTH="Authorization: Bearer $PT_QA_API_KEY"
UA='platinum-qa/0.1'
RUN="qa-batch-$(date +%s)"
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
FLOWS_DIR="$ROOT/tests/flows"
MANIFEST=/tmp/flow-manifest.json
LOG=/tmp/flow-batch.log

jqid()  { python3 -c 'import json,sys; print(json.load(sys.stdin)["id"])'; }
jqf()   { python3 -c 'import json,sys; print(json.load(sys.stdin)[sys.argv[1]])' "$1"; }
ok_json() { python3 -c 'import json,sys; d=json.loads(sys.stdin.read()); sys.exit(0 if "ok" in d else 1)' <<<"$1" 2>/dev/null; }

# ── 0. preflight ──────────────────────────────────────────────────────────
# gh release upload needs the repo-tracked identity helper sourced (the batch
# runs in a subprocess where the parent shell's gh auth is not inherited).
. /workspace/.kortix/scripts/agent-kortix-github-auth 2>/dev/null || true
echo "preflight..." | tee -a "$LOG"
api_code=$(curl -sS -o /dev/null -w '%{http_code}' -A "$UA" "$API/v1/sandboxes" -H "$AUTH")
[ "$api_code" = 200 ] || { echo "BLOCKED: QA key invalid (api=$api_code)" | tee -a "$LOG"; exit 3; }
[ -n "${PT_QA_VERCEL_BYPASS:-}" ] || { echo "BLOCKED: PT_QA_VERCEL_BYPASS missing" | tee -a "$LOG"; exit 4; }
[ -n "${QA_USER:-}" ] || { echo "BLOCKED: QA_USER missing" | tee -a "$LOG"; exit 4; }
[ -n "${QA_PASS:-}" ] || { echo "BLOCKED: QA_PASS missing" | tee -a "$LOG"; exit 4; }

# ── 1. one reusable recorder sandbox for the whole batch ──────────────────
echo "spawning recorder sandbox..." | tee -a "$LOG"
payload=$(python3 - <<PY
import json, os
print(json.dumps({
  "template":"qa-recorder","name":"$RUN","cpu":2,"ram_mb":4096,"disk_gb":10,
  "auto_stop_minutes":120,"auto_archive_days":1,"auto_delete_days":1,
  "metadata":{"qa_run":"$RUN"},
  "env":{"DASH_URL":"https://dev.platinum.dev","VERCEL_BYPASS":os.environ["PT_QA_VERCEL_BYPASS"],
         "QA_USER":os.environ["QA_USER"],"QA_PASS":os.environ["QA_PASS"]}
}))
PY
)
resp=$(curl -sfS -A "$UA" -X POST "$API/v1/sandboxes?wait_for_state=running&wait_timeout_ms=60000" \
  -H "$AUTH" -H 'content-type: application/json' --data-binary "$payload")
SBX=$(echo "$resp" | jqid)
echo "recorder sandbox: $SBX" | tee -a "$LOG"
# poll to running (cold host can take 2-3 min)
for _ in $(seq 1 60); do
  st=$(curl -sfS -A "$UA" "$API/v1/sandboxes/$SBX" -H "$AUTH" | python3 -c 'import json,sys;print(json.load(sys.stdin).get("state"))' 2>/dev/null || echo "?")
  [ "$st" = running ] && break
  [ "$st" = failed-start ] && { echo "BLOCKED: recorder failed-start" | tee -a "$LOG"; curl -sfS -A "$UA" -X DELETE "$API/v1/sandboxes/$SBX" -H "$AUTH" >/dev/null; exit 3; }
  sleep 5
done
[ "$st" = running ] || { echo "BLOCKED: recorder never reached running (state=$st)" | tee -a "$LOG"; curl -sfS -A "$UA" -X DELETE "$API/v1/sandboxes/$SBX" -H "$AUTH" >/dev/null; exit 3; }
echo "recorder running" | tee -a "$LOG"

cleanup() {
  echo "cleanup: deleting recorder $SBX" | tee -a "$LOG"
  curl -sfS -A "$UA" -X DELETE "$API/v1/sandboxes/$SBX" -H "$AUTH" >/dev/null 2>&1 || true
  # sweep for any qa-batch stragglers
  curl -sfS -A "$UA" "$API/v1/sandboxes" -H "$AUTH" 2>/dev/null \
    | python3 -c 'import json,sys; rs=json.load(sys.stdin); stray=[(r["id"],r.get("name")) for r in rs if str(r.get("name","")).startswith("qa-batch")]; [print(r[0]) for r in stray]' 2>/dev/null \
    | while read -r id; do curl -sfS -A "$UA" -X DELETE "$API/v1/sandboxes/$id" -H "$AUTH" >/dev/null 2>&1 || true; done
}
trap cleanup EXIT

# ── 2. record each flow ────────────────────────────────────────────────────
shopt -s nullglob
flows=("$FLOWS_DIR"/[0-9][0-9]-*.mjs)
n=${#flows[@]}
echo "recording $n flows on $SBX" | tee -a "$LOG"
echo '[' > "$MANIFEST"
first=1
for f in "${flows[@]}"; do
  name=$(basename "$f" .mjs)
  echo "  -> $name" | tee -a "$LOG"
  # Inline the shared login module into the flow so only /qa/flow.mjs is needed
  # in the recorder sandbox (it has no other files from this repo).
  login_src="$FLOWS_DIR/_login.mjs"
  tmp_flow="/tmp/flow-$name.mjs"
  if grep -q "from './_login.mjs'" "$f"; then
    python3 - "$f" "$login_src" "$tmp_flow" <<'PY'
import sys, re
flow = open(sys.argv[1]).read()
login = open(sys.argv[2]).read()
# Strip the leading comment block + frontmatter of _login.mjs, keep the exports.
login_body = re.sub(r'^.*?(export )', r'\1', login, flags=re.S)
# Replace the import line with the inlined body.
flow = re.sub(r"import \{[^}]*\} from './_login\.mjs';\n?", login_body + '\n', flow)
open(sys.argv[3], 'w').write(flow)
PY
  else
    cp "$f" "$tmp_flow"
  fi
  # upload the flow script (retry vsock flakes)
  up=0
  for _ in 1 2 3; do
    curl -sfS -A "$UA" -X PUT "$API/v1/sandboxes/$SBX/files?path=/qa/flow.mjs" -H "$AUTH" --data-binary @"$tmp_flow" >/dev/null 2>&1 && { up=1; break; }
    sleep 5
  done
  if [ "$up" != 1 ]; then
    echo "    BLOCKED: upload failed" | tee -a "$LOG"
    entry='{"name":"'$name'","verdict":"BLOCKED","reason":"upload failed"}'
    [ $first = 1 ] || echo ',' >> "$MANIFEST"; echo "$entry" >> "$MANIFEST"; first=0
    continue
  fi
  # start the harness detached
  exec_resp=$(curl -sfS -A "$UA" -X POST "$API/v1/sandboxes/$SBX/exec" -H "$AUTH" -H 'content-type:application/json' \
    -d '{"cmd":"cd /qa && rm -rf out && setsid nohup node harness.mjs /qa/flow.mjs > /qa/run.log 2>&1 & sleep 1; pgrep -f harness.mjs >/dev/null && echo survived || echo dead","timeout_ms":15000}' 2>/dev/null || echo '{}')
  survived=$(echo "$exec_resp" | python3 -c 'import json,sys; print(json.load(sys.stdin).get("result",{}).get("stdout",""))' 2>/dev/null | tr -d ' ')
  if [ "$survived" != "survived" ]; then
    echo "    BLOCKED: harness did not survive" | tee -a "$LOG"
    rlog=$(curl -sS -A "$UA" "$API/v1/sandboxes/$SBX/files?path=/qa/run.log" -H "$AUTH" 2>/dev/null | head -c 300)
    entry=$(python3 -c 'import json,sys; print(json.dumps({"name":"'"$name"'","verdict":"BLOCKED","reason":"harness not survive: "+sys.argv[1][:200]}))' "$rlog")
    [ $first = 1 ] || echo ',' >> "$MANIFEST"; echo "$entry" >> "$MANIFEST"; first=0
    continue
  fi
  # poll for status.json (parses as JSON with 'ok' key)
  status=""
  for _ in $(seq 1 48); do
    body=$(curl -sS -A "$UA" "$API/v1/sandboxes/$SBX/files?path=/qa/out/status.json" -H "$AUTH" 2>/dev/null || true)
    if ok_json "$body"; then status="$body"; break; fi
    sleep 10
  done
  if [ -z "$status" ]; then
    echo "    BLOCKED: no status.json" | tee -a "$LOG"
    entry='{"name":"'$name'","verdict":"BLOCKED","reason":"status timeout"}'
    [ $first = 1 ] || echo ',' >> "$MANIFEST"; echo "$entry" >> "$MANIFEST"; first=0
    continue
  fi
  printf '%s' "$status" > "/tmp/status-$name.json"
  ok=$(jqf ok < "/tmp/status-$name.json" 2>/dev/null || echo "")
  blocked=$(jqf blocked < "/tmp/status-$name.json" 2>/dev/null || echo "")
  if [ "$blocked" != "None" ] && [ -n "$blocked" ] && [ "$blocked" != "null" ]; then
    verdict=BLOCKED
  elif [ "$ok" = "True" ]; then
    verdict=PASS
  else
    verdict=FAIL
  fi
  echo "    $verdict" | tee -a "$LOG"
  # download gif (and mp4 as fallback)
  gif_path="/tmp/$RUN-$name.gif"
  mp4_path="/tmp/$RUN-$name.mp4"
  curl -sfS -A "$UA" "$API/v1/sandboxes/$SBX/files?path=/qa/out/flow.gif" -H "$AUTH" -o "$gif_path" 2>/dev/null || true
  curl -sfS -A "$UA" "$API/v1/sandboxes/$SBX/files?path=/qa/out/flow.mp4" -H "$AUTH" -o "$mp4_path" 2>/dev/null || true
  uploaded=""
  if [ -s "$gif_path" ]; then
    gh release upload qa-recordings -R kortix-ai/platinum "$gif_path" --clobber >/dev/null 2>&1 && uploaded="gif"
  fi
  entry=$(python3 - "$name" "$verdict" "/tmp/status-$name.json" "$RUN" "$uploaded" "$mp4_path" <<'PY'
import json, os, sys
name, verdict, status_path, run, uploaded, mp4_path = sys.argv[1:7]
s = json.load(open(status_path))
cut = s.get('cut') or {}
gif_bytes = (s.get('gif') or {}).get('bytes')
out = {
  "name": name,
  "verdict": verdict,
  "ok": s.get("ok"),
  "blocked": s.get("blocked"),
  "error": (s.get("error") or "")[:200] if s.get("error") else None,
  "duration_ms": s.get("duration_ms"),
  "cut_s": cut.get("cut_s"),
  "shots": cut.get("shots"),
  "network_errors": len(s.get("network_errors") or []),
  "console_errors": len(s.get("console_errors") or []),
  "gif_bytes": gif_bytes,
  "gif_url": f"https://github.com/kortix-ai/platinum/releases/download/qa-recordings/{run}-{name}.gif" if uploaded == "gif" else None,
  "mp4_local": mp4_path if os.path.exists(mp4_path) else None,
}
print(json.dumps(out))
PY
)
  [ $first = 1 ] || echo ',' >> "$MANIFEST"; echo "$entry" >> "$MANIFEST"; first=0
done
echo ']' >> "$MANIFEST"
echo "manifest: $MANIFEST" | tee -a "$LOG"
python3 - <<'PY' | tee -a "$LOG"
import json
m = json.load(open('/tmp/flow-manifest.json'))
from collections import Counter
c = Counter(e['verdict'] for e in m)
print(f"TOTAL {len(m)}: PASS={c.get('PASS',0)} FAIL={c.get('FAIL',0)} BLOCKED={c.get('BLOCKED',0)}")
fails = [e['name'] for e in m if e['verdict'] == 'FAIL']
blocked = [e['name'] for e in m if e['verdict'] == 'BLOCKED']
if fails: print("FAIL:", ", ".join(fails))
if blocked: print("BLOCKED:", ", ".join(blocked))
PY
