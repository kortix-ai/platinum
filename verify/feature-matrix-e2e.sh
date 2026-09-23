#!/usr/bin/env bash
# Feature-matrix e2e — exercises EVERY public platform feature end-to-end
# against a live deployment and asserts the user-visible contract of each.
#
#   PT_API=http://localhost:3000 PT_KEY=pt_live_… verify/feature-matrix-e2e.sh
#   FULL=1 …            # also build a from-image template + stateful capture
#
# Written 2026-06-10 alongside the snapshot/stop-resume overhaul; the
# assertions encode the CURRENT semantics:
#   - create {"wait":true} blocks until running
#   - warm-fork sandboxes stop disk-only and resume as a cold boot, data kept
#   - snapshots are disk-only point-in-time; restore rolls the DISK back and
#     the post-restore guest must still be able to sync (no blk wedge)
#   - clone-from-snapshot boots the snapshot's disk under a new identity
set -u
PT_API="${PT_API:-https://api.platinum.dev}"
[ -n "${PT_KEY:-}" ] || { echo "PT_KEY required"; exit 2; }
AUTH=(-H "Authorization: Bearer $PT_KEY")
JSON=(-H "content-type: application/json")
# A HARDCODED template id is a fixture with an expiry date. kortix-default-45ef09713f92
# was deleted from development, and every run after that reported 13 failures —
# "no such route", "volume not found", a broken warm fork — for a create that had
# simply been refused "template not found". Ask the deployment what it HAS, and
# only fall back to the pinned name when the listing cannot be read.
TPL="${PT_TEMPLATE:-}"
if [ -z "$TPL" ]; then
  TPL=$(curl -s -m 20 -H "Authorization: Bearer $PT_KEY" "$PT_API/v1/templates" 2>/dev/null | python3 -c "
import json,sys
try: rows=json.load(sys.stdin)
except Exception: raise SystemExit
rows=rows if isinstance(rows,list) else rows.get('templates',[])
ready=[t for t in rows if t.get('state')=='ready']
for pref in ('kortix-default','pt-base'):
    for t in ready:
        if str(t.get('name','')).startswith(pref): print(t['name']); raise SystemExit
if ready: print(ready[0]['name'])
" 2>/dev/null)
  [ -n "$TPL" ] || TPL=kortix-default-45ef09713f92
  echo "  template: $TPL (discovered)"
fi

PASS=0; FAIL=0; CLEANUP=()
ok()   { PASS=$((PASS+1)); echo "  PASS  $1"; }
bad()  { FAIL=$((FAIL+1)); echo "  FAIL  $1 ${2:+— $2}"; }
jq_()  { python3 -c "import json,sys
try: d=json.load(sys.stdin)
except: print(''); sys.exit(0)
v=d
for k in '$1'.split('.'):
    v=(v or {}).get(k) if isinstance(v,dict) else None
print('' if v is None else v)"; }
api()  { curl -s -m "${TMO:-60}" "${AUTH[@]}" "$@"; }

wait_state() { # $1 sbx, $2 want, $3 tries
  for _ in $(seq 1 "${3:-60}"); do
    ST=$(api "$PT_API/v1/sandboxes/$1" | jq_ state)
    [ "$ST" = "$2" ] && return 0
    case "$ST" in failed-start|deleted) return 1;; esac
    sleep 1
  done; return 1
}
guest() { # $1 sbx, $2 cmd → stdout
  api -m 70 -X POST "$PT_API/v1/sandboxes/$1/exec" "${JSON[@]}" \
    -d "{\"cmd\":[\"sh\",\"-c\",$(python3 -c "import json,sys; print(json.dumps(sys.argv[1]))" "$2")],\"timeoutMs\":60000}" | jq_ result.stdout
}

echo "── read-only surfaces ──────────────────────────────────────────"
[ -n "$(api "$PT_API/v1/regions" | jq_ 0.region 2>/dev/null || true)" ] \
  && ok "GET /v1/regions" || { R=$(api "$PT_API/v1/regions"); echo "$R" | grep -q '"region"' && ok "GET /v1/regions" || bad "GET /v1/regions" "$(echo "$R" | head -c 80)"; }
api "$PT_API/v1/runtimes" | grep -q microvm && ok "GET /v1/runtimes (microvm listed)" || bad "GET /v1/runtimes"
api "$PT_API/v1/templates" | grep -q "$TPL" && ok "GET /v1/templates (test template visible)" || bad "GET /v1/templates"
api "$PT_API/v1/auth/me" | grep -q orgId && ok "GET /v1/auth/me" || bad "GET /v1/auth/me"
api "$PT_API/v1/auth/api-keys" | grep -q '\[' && ok "GET /v1/auth/api-keys" || bad "GET /v1/auth/api-keys"
api "$PT_API/status.json" | grep -q '"overall"' && ok "GET /status.json" || bad "GET /status.json"

echo "── lifecycle: warm fork ────────────────────────────────────────"
R=$(api -m 120 -X POST "$PT_API/v1/sandboxes" "${JSON[@]}" -d "{\"template\":\"$TPL\",\"wait\":true}")
SBX=$(echo "$R" | jq_ id); VIA=$(echo "$R" | jq_ via); ST=$(echo "$R" | jq_ state)
[ -n "$SBX" ] && CLEANUP+=("$SBX")
[ "$ST" = "running" ] && ok "create {\"wait\":true} → running (via=$VIA)" || bad "create wait" "$ST $(echo "$R" | head -c 100)"
[ "$VIA" = "restore" ] && ok "warm fork path used (via=restore)" || bad "warm fork path" "via=$VIA"

OUT=$(guest "$SBX" "echo exec-ok")
[ "$OUT" = "exec-ok" ] && ok "exec" || bad "exec" "$OUT"

echo "── files API ───────────────────────────────────────────────────"
api -X PUT "$PT_API/v1/sandboxes/$SBX/files?path=/root/fm.txt" --data-binary "file-content-1" >/dev/null
GOT=$(api "$PT_API/v1/sandboxes/$SBX/files?path=/root/fm.txt")
[ "$GOT" = "file-content-1" ] && ok "files write+read" || bad "files write+read" "$GOT"
api -X POST "$PT_API/v1/sandboxes/$SBX/files/mkdir?path=/root/dirA" >/dev/null
api "$PT_API/v1/sandboxes/$SBX/files/list?path=/root" | grep -q dirA && ok "files mkdir+list" || bad "files mkdir+list"
api "$PT_API/v1/sandboxes/$SBX/files/stat?path=/root/fm.txt" | grep -q '"size"' && ok "files stat" || bad "files stat"
api "$PT_API/v1/sandboxes/$SBX/files/grep?path=/root&pattern=file-content" | grep -q fm.txt && ok "files grep" || bad "files grep"

echo "── run-code ────────────────────────────────────────────────────"
RC=$(api -m 70 -X POST "$PT_API/v1/sandboxes/$SBX/run-code" "${JSON[@]}" -d '{"language":"python","code":"print(6*7)"}')
echo "$RC" | grep -q 42 && ok "run-code python (language alias)" || bad "run-code python" "$(echo "$RC" | head -c 100)"
RB=$(api -m 70 -X POST "$PT_API/v1/sandboxes/$SBX/run-code" "${JSON[@]}" -d '{"lang":"bash","code":"(sleep 60 &) ; echo bg-ok"}')
echo "$RB" | grep -q '"lang":"bash"' && echo "$RB" | grep -q bg-ok && ok "run-code bash + background spawn returns" || bad "run-code bash/bg" "$(echo "$RB" | head -c 100)"

echo "── expose / preview ────────────────────────────────────────────"
EX=$(api -X POST "$PT_API/v1/sandboxes/$SBX/expose" "${JSON[@]}" -d '{"port":8000,"public":true}')
URL=$(echo "$EX" | jq_ url); [ -z "$URL" ] && URL=$(echo "$EX" | python3 -c "import json,sys
d=json.load(sys.stdin); print(d.get('url') or (d.get('exposed') or [{}])[0].get('url') or '')" 2>/dev/null)
if [ -n "$URL" ]; then
  H=$(curl -s -m 15 "${URL%/}/kortix/health" | jq_ daemon)
  [ "$H" = "ok" ] && ok "expose public + preview fetch" || bad "preview fetch" "daemon=$H url=$URL"
else bad "expose" "$(echo "$EX" | head -c 120)"; fi

echo "── snapshot / restore (disk-only point-in-time) ────────────────"
guest "$SBX" "echo KEEP > /root/k.txt; sync" >/dev/null
SNAP=$(api -m 120 -X POST "$PT_API/v1/sandboxes/$SBX/snapshot"); SID=$(echo "$SNAP" | jq_ id)
[ -n "$SID" ] && ok "snapshot taken ($(echo "$SNAP" | jq_ took_ms)ms)" || bad "snapshot" "$(echo "$SNAP" | head -c 100)"
PRE=$(guest "$SBX" "echo JUNK > /root/j.txt; rm /root/k.txt; sync; ls /root/")
echo "$PRE" | grep -q j.txt || bad "pre-restore mutation" "$PRE"
api -X POST "$PT_API/v1/sandboxes/$SBX/restore" "${JSON[@]}" -d "{\"snapshot_id\":\"$SID\"}" >/dev/null
wait_state "$SBX" running 90 && ok "restore → running" || bad "restore → running"
sleep 4
V=$(guest "$SBX" "cat /root/k.txt 2>/dev/null; ls /root/j.txt 2>/dev/null; sync && echo SYNC-OK")
echo "$V" | grep -q KEEP   && ok "rollback: snapshot-time file restored" || bad "rollback: file restored" "$V"
echo "$V" | grep -q j.txt  && bad "rollback: post-snapshot junk gone" "$V" || ok "rollback: post-snapshot junk gone"
echo "$V" | grep -q SYNC-OK && ok "post-restore guest healthy (sync works)" || bad "post-restore sync" "$V"

echo "── clone from snapshot ─────────────────────────────────────────"
CL=$(api -m 120 -X POST "$PT_API/v1/sandboxes/$SBX/clone" "${JSON[@]}" -d "{\"snapshot_id\":\"$SID\"}")
CSBX=$(echo "$CL" | jq_ id); [ -n "$CSBX" ] && CLEANUP+=("$CSBX")
if [ -n "$CSBX" ] && wait_state "$CSBX" running 90; then
  CV=$(guest "$CSBX" "cat /root/k.txt 2>/dev/null")
  [ "$CV" = "KEEP" ] && ok "clone boots snapshot disk (data present)" || bad "clone data" "$CV"
else bad "clone from snapshot" "$(echo "$CL" | head -c 120)"; fi

echo "── fork (one-call snapshot+clone) ──────────────────────────────"
FK=$(api -m 120 -X POST "$PT_API/v1/sandboxes/$SBX/fork" "${JSON[@]}" -d '{}')
FID=$(echo "$FK" | jq_ id); [ -n "$FID" ] && CLEANUP+=("$FID")
if [ -n "$FID" ] && wait_state "$FID" running 90; then
  FV=$(guest "$FID" "cat /root/k.txt 2>/dev/null")
  [ "$FV" = "KEEP" ] && ok "fork inherits parent disk" || bad "fork data" "$FV"
  PP=$(guest "$SBX" "echo parent-alive")
  [ "$PP" = "parent-alive" ] && ok "parent unaffected by fork" || bad "fork parent" "$PP"
else bad "fork" "$(echo "$FK" | head -c 120)"; fi

echo "── stop / start (fork = disk-only resume) ──────────────────────"
guest "$SBX" "echo persist > /root/p.txt; sync" >/dev/null
SS=$(api -m 90 -X POST "$PT_API/v1/sandboxes/$SBX/stop?wait_for_state=stopped" | jq_ state)
[ "$SS" = "stopped" ] && ok "stop?wait_for_state=stopped blocks" || { wait_state "$SBX" stopped 90 && bad "stop wait param" "$SS" || bad "stop" "$SS"; }
SR=$(api -m 120 -X POST "$PT_API/v1/sandboxes/$SBX/start?wait_for_state=running&wait_timeout_ms=100000" | jq_ state)
[ "$SR" = "running" ] && ok "start?wait_for_state=running blocks" || { wait_state "$SBX" running 120 && bad "start wait param" "$SR" || bad "start" "$SR"; }
PV=$(guest "$SBX" "cat /root/p.txt 2>/dev/null")
[ "$PV" = "persist" ] && ok "data survives stop/start" || bad "stop/start data" "$PV"

echo "── usage ───────────────────────────────────────────────────────"
api "$PT_API/v1/sandboxes/$SBX/usage" | grep -qE '"(cpu|usd|billed)' && ok "GET /:id/usage" || bad "usage"

echo "── cold boot + volume ──────────────────────────────────────────"
VOL=$(api -X POST "$PT_API/v1/volumes" "${JSON[@]}" -d '{"name":"fm-vol","size_gb":1}'); VID=$(echo "$VOL" | jq_ id)
[ -n "$VID" ] && ok "volume create" || bad "volume create" "$(echo "$VOL" | head -c 100)"
R2=$(api -m 180 -X POST "$PT_API/v1/sandboxes" "${JSON[@]}" -d "{\"template\":\"$TPL\",\"wait\":true,\"volume_ids\":[\"$VID\"]}")
SBX2=$(echo "$R2" | jq_ id); [ -n "$SBX2" ] && CLEANUP+=("$SBX2")
if [ "$(echo "$R2" | jq_ state)" = "running" ]; then
  ok "create with volume (cold path) → running"
  MNT=$(guest "$SBX2" "mount | grep -m1 vdb | head -c 60; ls /mnt 2>/dev/null | head -2")
  guest "$SBX2" "echo vol-data > /mnt/*/probe.txt 2>/dev/null || echo vol-data > /mnt/probe.txt; sync" >/dev/null
  VD=$(guest "$SBX2" "cat /mnt/*/probe.txt 2>/dev/null || cat /mnt/probe.txt 2>/dev/null")
  [ "$VD" = "vol-data" ] && ok "volume mounted + writable" || bad "volume write" "mnt=$MNT got=$VD"
else bad "create with volume" "$(echo "$R2" | head -c 120)"; fi

echo "── webhooks ────────────────────────────────────────────────────"
WH=$(api -X POST "$PT_API/v1/webhooks" "${JSON[@]}" -d '{"url":"https://example.com/fm-hook","events":["*"]}'); WID=$(echo "$WH" | jq_ id)
[ -n "$WID" ] && ok "webhook create" || bad "webhook create" "$(echo "$WH" | head -c 100)"
api "$PT_API/v1/webhooks" | grep -q "$WID" && ok "webhook list" || bad "webhook list"
[ -n "$WID" ] && { api -X DELETE "$PT_API/v1/webhooks/$WID" >/dev/null; api "$PT_API/v1/webhooks" | grep -q "$WID" && bad "webhook delete" || ok "webhook delete"; }

if [ "${FULL:-0}" = "1" ]; then
  echo "── FULL: from-image template build + boot ──────────────────────"
  TN="fm-img-$(date +%s)"
  TB=$(api -m 60 -X POST "$PT_API/v1/templates/from-image" "${JSON[@]}" -d "{\"name\":\"$TN\",\"image\":\"debian:12-slim\",\"size_mb\":1024}")
  TID=$(echo "$TB" | jq_ id)
  DONE=""
  for _ in $(seq 1 60); do
    TS=$(api "$PT_API/v1/templates" | python3 -c "import json,sys; ts=json.load(sys.stdin); t=[x for x in ts if x['id']=='$TID']; print(t[0]['state'] if t else '')")
    [ "$TS" = "ready" ] && DONE=1 && break; [ "$TS" = "failed" ] && break; sleep 10
  done
  [ -n "$DONE" ] && ok "from-image build → ready" || bad "from-image build" "$TS"
  if [ -n "$DONE" ]; then
    R3=$(api -m 180 -X POST "$PT_API/v1/sandboxes" "${JSON[@]}" -d "{\"template\":\"$TN\",\"wait\":true}")
    SBX3=$(echo "$R3" | jq_ id); [ -n "$SBX3" ] && CLEANUP+=("$SBX3")
    [ "$(echo "$R3" | jq_ state)" = "running" ] && ok "from-image sandbox boots" || bad "from-image boot" "$(echo "$R3" | head -c 100)"
    NET=$(guest "$SBX3" "cat /etc/debian_version")
    [ -n "$NET" ] && ok "from-image guest exec" || bad "from-image exec"
  fi
fi

echo "── cleanup ─────────────────────────────────────────────────────"
for s in "${CLEANUP[@]:-}"; do [ -n "$s" ] && api -X DELETE "$PT_API/v1/sandboxes/$s" >/dev/null; done
[ -n "${VID:-}" ] && api -X DELETE "$PT_API/v1/volumes/$VID" >/dev/null
# deleted sandbox must 404
sleep 3
api "$PT_API/v1/sandboxes/$SBX" | grep -q not_found && ok "deleted sandbox → 404" || bad "delete → 404"

echo
echo "════════ RESULT: $PASS pass, $FAIL fail ════════"
[ "$FAIL" -eq 0 ]
