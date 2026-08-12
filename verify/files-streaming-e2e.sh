#!/usr/bin/env bash
# Lane-aware, bounded public-edge guard for ranged file reads and SSE watches.
# It proves byte-exact paging (including a cross-page read and short EOF page)
# and the ready -> change -> heartbeat watch contract on one live sandbox.

set -uo pipefail

API="${PT_API_URL:-${API:-}}"
TOK="${PT_ADMIN_TOK:-${PT_TOKEN:-}}"
[ -n "$API" ] || { echo "set PT_API_URL or API" >&2; exit 2; }
[ -n "$TOK" ] || { echo "set PT_ADMIN_TOK or PT_TOKEN" >&2; exit 2; }
H="Authorization: Bearer $TOK"
J="Content-Type: application/json"

PASS=0
FAIL=0
SBX=""
TMP="$(mktemp -d)"

pass() { printf '  ✓ %-48s %s\n' "$1" "${2:-}"; PASS=$((PASS + 1)); }
fail() { printf '  ✗ %-48s %s\n' "$1" "${2:-}"; FAIL=$((FAIL + 1)); }

cleanup() {
  if [ -n "$SBX" ]; then
    curl --max-time 15 -fsSL -X DELETE "$API/v1/sandboxes/$SBX" -H "$H" -o /dev/null 2>/dev/null || true
  fi
  rm -rf "$TMP"
}
trap cleanup EXIT INT TERM

TEMPLATES=$(curl --max-time 15 -fsSL -H "$H" "$API/v1/templates") || {
  echo "cannot list templates from $API" >&2
  exit 2
}
TPL="${PT_TEMPLATE:-$(printf '%s' "$TEMPLATES" | jq -r '[.[] | select(.state == "ready")][0].name // empty')}"
[ -n "$TPL" ] || { echo "no ready template on $API" >&2; exit 2; }
template_field() {
  printf '%s' "$TEMPLATES" | jq -r --arg name "$TPL" --arg field "$1" --argjson fallback "$2" \
    '[.[] | select(.name == $name)][0][$field] // $fallback'
}
at_least() { [ "$1" -gt "$2" ] && printf '%s' "$1" || printf '%s' "$2"; }
CPU=$(at_least 1 "$(template_field defaultCpu 1)")
RAM=$(at_least 256 "$(template_field defaultRamMb 256)")
DISK=$(at_least 2 "$(template_field defaultDiskGb 2)")
pass "ready lane template discovered" "$TPL cpu=$CPU ram=${RAM}MiB disk=${DISK}GiB"

CREATE=$(curl --max-time 20 -fsSL -X POST "$API/v1/sandboxes?wait_for_state=running&wait_timeout_ms=90000" \
  -H "$H" -H "$J" \
  -d "{\"template\":\"$TPL\",\"type\":\"ephemeral\",\"cpu\":$CPU,\"ram_mb\":$RAM,\"disk_gb\":$DISK,\"metadata\":{\"verify\":\"files-streaming\"}}") || {
  echo "sandbox create failed" >&2
  exit 1
}
SBX=$(printf '%s' "$CREATE" | jq -r '.id // empty')
STATE=$(printf '%s' "$CREATE" | jq -r '.state // empty')
if [ -n "$SBX" ] && [ "$STATE" = "running" ]; then
  pass "sandbox reached running" "$SBX"
else
  fail "sandbox reached running" "id=${SBX:-missing} state=${STATE:-missing}"
  exit 1
fi

echo "═══ ranged read paging ═══"
head -c 65536 /dev/zero | tr '\0' 'A' > "$TMP/source"
head -c 65536 /dev/zero | tr '\0' 'B' >> "$TMP/source"
head -c 65536 /dev/zero | tr '\0' 'C' >> "$TMP/source"
curl --max-time 30 -fsSL -X PUT "$API/v1/sandboxes/$SBX/files?path=/root/ranged.bin" \
  -H "$H" --data-binary @"$TMP/source" -o /dev/null || fail "uploaded ranged-read fixture" "request failed"

range_read() {
  local offset="$1" limit="$2" body="$3" headers="$4"
  curl --max-time 20 -fsSL -D "$headers" \
    "$API/v1/sandboxes/$SBX/files?path=/root/ranged.bin&offset=$offset&limit=$limit" \
    -H "$H" -o "$body"
}

if range_read 0 65536 "$TMP/page1" "$TMP/page1.h" &&
   [ "$(wc -c < "$TMP/page1" | tr -d ' ')" = "65536" ] &&
   cmp -s "$TMP/page1" <(head -c 65536 "$TMP/source") &&
   grep -qi '^x-total-bytes: 196608' "$TMP/page1.h" &&
   grep -qi '^x-pt-eof: false' "$TMP/page1.h"; then
  pass "first page is byte-exact" "65536/196608 eof=false"
else
  fail "first page is byte-exact" "body or range headers differ"
fi

if range_read 65520 64 "$TMP/cross" "$TMP/cross.h" &&
   cmp -s "$TMP/cross" <(dd if="$TMP/source" bs=1 skip=65520 count=64 status=none); then
  pass "cross-boundary page is byte-exact" "offset=65520 length=64"
else
  fail "cross-boundary page is byte-exact" "window differs"
fi

if range_read 131072 131072 "$TMP/tail" "$TMP/tail.h" &&
   [ "$(wc -c < "$TMP/tail" | tr -d ' ')" = "65536" ] &&
   cmp -s "$TMP/tail" <(dd if="$TMP/source" bs=1 skip=131072 status=none) &&
   grep -qi '^x-total-bytes: 196608' "$TMP/tail.h" &&
   grep -qi '^x-pt-eof: true' "$TMP/tail.h"; then
  pass "short final page reports EOF" "65536 bytes eof=true"
else
  fail "short final page reports EOF" "body or range headers differ"
fi

echo
echo "═══ SSE file watch ═══"
WATCH_DIR="/root/watch-$RANDOM-$$"
curl --max-time 10 -fsSL -X POST "$API/v1/sandboxes/$SBX/files/mkdir?path=$WATCH_DIR" -H "$H" -o /dev/null || {
  fail "watch directory created" "request failed"
}
WATCH_OUT="$TMP/watch.sse"
curl --max-time 12 -sS -N \
  "$API/v1/sandboxes/$SBX/files/watch?path=$WATCH_DIR&interval_ms=500&max_seconds=7" \
  -H "$H" > "$WATCH_OUT" 2> "$TMP/watch.err" &
WATCH_PID=$!

READY=false
for _ in $(seq 1 30); do
  if grep -q '^event: ready' "$WATCH_OUT" 2>/dev/null; then READY=true; break; fi
  if ! kill -0 "$WATCH_PID" 2>/dev/null; then break; fi
  sleep 0.25
done
if [ "$READY" = true ]; then
  pass "watch emitted ready" "baseline established before mutation"
else
  fail "watch emitted ready" "$(tr '\n' ' ' < "$TMP/watch.err" | head -c 160)"
fi

WATCH_FILE="$WATCH_DIR/marker-$RANDOM.txt"
if [ "$READY" = true ]; then
  sleep 1
  EXEC=$(curl --max-time 10 -fsSL -X POST "$API/v1/sandboxes/$SBX/exec" -H "$H" -H "$J" \
    --data-binary "{\"cmd\":[\"sh\",\"-c\",\"printf watch-ok > '$WATCH_FILE'\"]}" 2>/dev/null || true)
  if printf '%s' "$EXEC" | jq -e '(.result.ok // .ok) == true' >/dev/null 2>&1; then
    pass "watch mutation executed" "$WATCH_FILE"
  else
    fail "watch mutation executed" "exec failed"
  fi
fi
wait "$WATCH_PID" 2>/dev/null || true

if grep -q '^event: heartbeat' "$WATCH_OUT"; then
  pass "watch emitted heartbeat" "stream stayed live"
else
  fail "watch emitted heartbeat" "no heartbeat event"
fi
if grep -q '^event: change' "$WATCH_OUT" && grep -Fq "\"path\":\"$WATCH_FILE\"" "$WATCH_OUT"; then
  pass "watch emitted exact change" "$WATCH_FILE"
else
  fail "watch emitted exact change" "$(grep -E '^(event|data):' "$WATCH_OUT" | tr '\n' ' ' | head -c 240)"
fi

echo
printf 'PASS: %d  FAIL: %d\n' "$PASS" "$FAIL"
exit "$FAIL"
