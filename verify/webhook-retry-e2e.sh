#!/usr/bin/env bash
# Lane-aware public-edge guard for outbound webhook delivery and automatic retry.
#
# A real receiver runs inside a Platinum sandbox and is reached through the
# browser-trusted preview edge. It returns 503 for the first sandbox.created
# delivery and 204 for the retry. The guard requires truthful delivery history,
# valid body HMACs on both attempts, one stable delivery row, bounded automatic
# recovery, and complete teardown.

set -uo pipefail

API="${PT_API_URL:-${API:-}}"
TOK="${PT_ADMIN_TOK:-${PT_TOKEN:-}}"
CP_SSH="${PT_CP_SSH:-}"
DB_NAME="${PT_DB_NAME:-}"
[ -n "$API" ] || { echo "set PT_API_URL or API" >&2; exit 2; }
[ -n "$TOK" ] || { echo "set PT_ADMIN_TOK or PT_TOKEN" >&2; exit 2; }
[ -n "$CP_SSH" ] || { echo "set PT_CP_SSH" >&2; exit 2; }
[ -n "$DB_NAME" ] || { echo "set PT_DB_NAME" >&2; exit 2; }

H="Authorization: Bearer $TOK"
J="Content-Type: application/json"
PASS=0
FAIL=0
RECEIVER=""
TRIGGER=""
WEBHOOK=""
RUN="webhook-retry-$(date +%s)-$$"
LOG_PATH="/root/$RUN.log"
PORT=9993

pass() { printf '  ✓ %-58s %s\n' "$1" "${2:-}"; PASS=$((PASS + 1)); }
fail() { printf '  ✗ %-58s %s\n' "$1" "${2:-}"; FAIL=$((FAIL + 1)); }
now_ms() { python3 -c 'import time; print(int(time.time()*1000))'; }

psql_q() {
  printf '%s\n' "$1" | ssh -o LogLevel=quiet "$CP_SSH" \
    "sudo -u postgres psql -d '$DB_NAME' -A -t -F '|'" 2>/dev/null
}

delete_sandbox() {
  local id="$1"
  [ -n "$id" ] || return 0
  curl --max-time 20 -fsSL -X DELETE "$API/v1/sandboxes/$id" -H "$H" -o /dev/null 2>/dev/null || true
}

cleanup() {
  if [ -n "$WEBHOOK" ]; then
    curl --max-time 15 -fsSL -X DELETE "$API/v1/webhooks/$WEBHOOK" \
      -H "$H" -o /dev/null 2>/dev/null || true
  fi
  delete_sandbox "$TRIGGER" &
  local trigger_pid=$!
  delete_sandbox "$RECEIVER" &
  local receiver_pid=$!
  wait "$trigger_pid" 2>/dev/null || true
  wait "$receiver_pid" 2>/dev/null || true
}
trap cleanup EXIT INT TERM

api_json() {
  curl --max-time 15 -fsSL -H "$H" "$1" 2>/dev/null
}

exec_shell() {
  local id="$1" command="$2"
  printf '%s' "$command" | jq -Rs '{cmd:["sh","-c",.]}' \
    | curl --max-time 20 -fsSL -X POST "$API/v1/sandboxes/$id/exec" \
        -H "$H" -H "$J" --data-binary @-
}

TEMPLATES=$(api_json "$API/v1/templates") || {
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
pass "ready lane template and legal shape discovered" "$TPL $CPU/${RAM}MiB/${DISK}GiB"

create_sandbox() {
  local role="$1"
  curl --max-time 105 -fsSL -X POST \
    "$API/v1/sandboxes?wait_for_state=running&wait_timeout_ms=90000" \
    -H "$H" -H "$J" \
    -d "{\"template\":\"$TPL\",\"type\":\"persistent\",\"cpu\":$CPU,\"ram_mb\":$RAM,\"disk_gb\":$DISK,\"metadata\":{\"verify\":\"webhook-retry\",\"run\":\"$RUN\",\"role\":\"$role\"}}"
}

RECEIVER_JSON=$(create_sandbox receiver) || { echo "receiver create failed" >&2; exit 1; }
RECEIVER=$(printf '%s' "$RECEIVER_JSON" | jq -r '.id // empty')
if [[ "$RECEIVER" == sbx_* ]] && [ "$(printf '%s' "$RECEIVER_JSON" | jq -r '.state // empty')" = "running" ]; then
  pass "webhook receiver reached running" "$RECEIVER"
else
  fail "webhook receiver reached running" "invalid create response"
  exit 1
fi

# The receiver records only real sandbox.created webhook attempts. Readiness
# probes return 204 without consuming the deliberate first-attempt failure.
RECEIVER_SRC=$(cat <<'PERL'
use strict;
use warnings;
use IO::Socket::INET;
$| = 1;
$SIG{PIPE} = 'IGNORE';
my ($port, $log) = @ARGV;
unlink $log;
my $server = IO::Socket::INET->new(LocalPort=>$port, Listen=>16, ReuseAddr=>1) or die $!;
my $attempt = 0;
while (my $client = $server->accept) {
  eval {
  my $raw = '';
  while (index($raw, "\r\n\r\n") < 0 && length($raw) < 65536) {
    my $chunk = '';
    my $read = sysread($client, $chunk, 4096);
    last unless $read;
    $raw .= $chunk;
  }
  my ($head, $body) = split(/\r\n\r\n/, $raw, 2);
  $body //= '';
  my @head_lines = split(/\r\n/, $head // '');
  my $request = shift(@head_lines) // '';
  my %headers;
  for my $line (@head_lines) {
    if ($line =~ /^([^:]+):\s*(.*)$/) { $headers{lc $1} = $2; }
  }
  my $wanted = int($headers{'content-length'} // 0);
  while (length($body) < $wanted) {
    my $chunk = '';
    my $read = sysread($client, $chunk, $wanted - length($body));
    last unless $read;
    $body .= $chunk;
  }
  my $event = $headers{'x-pt-event'} // '';
  my $code = 204;
  my $response = '';
  if ($event eq 'sandbox.created') {
    $attempt++;
    open my $fh, '>>', $log or die $!;
    print $fh join("\t", $attempt, $event,
      ($headers{'x-pt-delivery-webhook-id'} // ''),
      ($headers{'x-pt-signature'} // ''), unpack('H*', $body)), "\n";
    close $fh;
    if ($attempt == 1) { $code = 503; $response = 'retry'; }
  }
  my $reason = $code == 503 ? 'Service Unavailable' : 'No Content';
  print $client "HTTP/1.1 $code $reason\r\nContent-Length: ".length($response)."\r\nConnection: close\r\n\r\n$response";
  close $client;
  };
  if ($@) {
    open my $efh, '>>', "$log.errors";
    print $efh $@;
    close $efh;
    close $client;
  }
}
PERL
)

if printf '%s' "$RECEIVER_SRC" | curl --max-time 20 -fsSL -X PUT \
  "$API/v1/sandboxes/$RECEIVER/files?path=/root/$RUN.pl" -H "$H" --data-binary @- -o /dev/null; then
  START=$(exec_shell "$RECEIVER" "setsid perl /root/$RUN.pl $PORT $LOG_PATH >/root/$RUN.out 2>&1 </dev/null & pid=\$!; echo \$pid >/root/$RUN.pid; sleep 1; kill -0 \$pid && echo READY || { cat /root/$RUN.out; exit 1; }")
  if printf '%s' "$START" | jq -e '((.result // .).ok == true) and (((.result // .).stdout // "") | contains("READY"))' >/dev/null 2>&1; then
    pass "receiver process started" "port=$PORT"
  else
    fail "receiver process started" "exec failed"
    exit 1
  fi
else
  fail "receiver fixture uploaded" "file PUT failed"
  exit 1
fi

EXPOSE=$(curl --max-time 20 -fsSL -X POST "$API/v1/sandboxes/$RECEIVER/expose" \
  -H "$H" -H "$J" -d "{\"port\":$PORT,\"ttl_seconds\":600}") || {
  echo "receiver expose failed" >&2
  exit 1
}
EXPOSE_URL=$(printf '%s' "$EXPOSE" | jq -r '.url // empty')
if [[ "$EXPOSE_URL" == https://* ]] && [[ "$EXPOSE_URL" == *"?t="* ]]; then
  pass "browser-trusted public receiver URL minted" "https + signed token"
else
  fail "browser-trusted public receiver URL minted" "missing signed https URL"
  exit 1
fi

READY=false
for _ in $(seq 1 15); do
  CODE=$(curl --max-time 3 -sS -o /dev/null -w '%{http_code}' "$EXPOSE_URL" \
    -H 'x-pt-event: readiness' 2>/dev/null || true)
  if [ "$CODE" = "204" ]; then READY=true; break; fi
  sleep 1
done
if [ "$READY" = true ]; then
  pass "public preview path reached receiver" "http=204"
else
  fail "public preview path reached receiver" "last_http=${CODE:-missing}"
  exit 1
fi

# The signing secret is passed to curl on stdin and is never printed, retained,
# or placed in a process argument.
SECRET=$(openssl rand -hex 24)
WEBHOOK_RESP=$(printf '%s' "$SECRET" \
  | jq -Rs --arg url "$EXPOSE_URL" '{url:$url,secret:.,events:["sandbox.created"]}' \
  | curl --max-time 20 -fsSL -X POST "$API/v1/webhooks" \
      -H "$H" -H "$J" --data-binary @-) || {
  echo "webhook registration failed" >&2
  exit 1
}
WEBHOOK=$(printf '%s' "$WEBHOOK_RESP" | jq -r '.id // empty')
if [[ "$WEBHOOK" == wh_* ]] \
  && [ "$(printf '%s' "$WEBHOOK_RESP" | jq -r '.events[0] // empty')" = "sandbox.created" ]; then
  pass "webhook subscription registered" "$WEBHOOK event=sandbox.created"
else
  fail "webhook subscription registered" "invalid response"
  exit 1
fi

FAULT_START=$(now_ms)
TRIGGER_JSON=$(create_sandbox trigger) || { echo "trigger create failed" >&2; exit 1; }
TRIGGER=$(printf '%s' "$TRIGGER_JSON" | jq -r '.id // empty')
if [[ "$TRIGGER" == sbx_* ]] && [ "$(printf '%s' "$TRIGGER_JSON" | jq -r '.state // empty')" = "running" ]; then
  pass "real lifecycle event triggered once" "$TRIGGER"
else
  fail "real lifecycle event triggered once" "invalid create response"
  exit 1
fi

DELIVERY=""
FAILED_SEEN=false
FAILED_NEXT=""
FAILED_CODE=""
FAILED_BODY=""
FAILED_ERROR=""
for _ in $(seq 1 30); do
  HISTORY=$(api_json "$API/v1/webhooks/$WEBHOOK/deliveries?limit=10" || printf '{"rows":[]}')
  ROW=$(printf '%s' "$HISTORY" | jq -c --arg id "$TRIGGER" \
    '[.rows[] | select(.event == "sandbox.created" and .payload.sandbox_id == $id)][0] // empty')
  if [ -n "$ROW" ]; then
    DELIVERY=$(printf '%s' "$ROW" | jq -r '.id // empty')
    STATUS=$(printf '%s' "$ROW" | jq -r '.status // empty')
    if [ "$STATUS" = "failed" ]; then
      FAILED_SEEN=true
      FAILED_NEXT=$(printf '%s' "$ROW" | jq -r '.next_retry_at // empty')
      FAILED_CODE=$(printf '%s' "$ROW" | jq -r '.response_code // empty')
      FAILED_BODY=$(printf '%s' "$ROW" | jq -r '.response_body_sample // empty' | tr '\r\n' ' ' | head -c 160)
      FAILED_ERROR=$(printf '%s' "$ROW" | jq -r '.error_message // empty')
      break
    fi
  fi
  sleep 1
done
if [ "$FAILED_SEEN" = true ] && [[ "$DELIVERY" == whd_* ]] && [ -n "$FAILED_NEXT" ] \
  && { [ "$FAILED_CODE" = "503" ] || [ "$FAILED_ERROR" = "HTTP 503" ]; }; then
  pass "first 503 persisted as retryable failure" "$DELIVERY attempt=0 body=$FAILED_BODY"
else
  fail "first 503 persisted as retryable failure" "status=${STATUS:-missing} delivery=${DELIVERY:-missing} code=${FAILED_CODE:-missing} body=${FAILED_BODY:-missing} error=${FAILED_ERROR:-missing}"
fi

RECEIVER_STATE_RESP=$(exec_shell "$RECEIVER" "pid=\$(cat /root/$RUN.pid 2>/dev/null || true); if [ -n \"\$pid\" ] && kill -0 \$pid 2>/dev/null; then printf 'alive|'; else printf 'dead|'; fi; wc -l < $LOG_PATH 2>/dev/null || printf '0'; if [ -s $LOG_PATH.errors ]; then printf '|'; head -c 160 $LOG_PATH.errors; fi" 2>/dev/null || printf '{}')
RECEIVER_STATE=$(printf '%s' "$RECEIVER_STATE_RESP" | jq -r '(.result // .).stdout // "missing"' 2>/dev/null | tr -d '\r\n')
if [[ "$RECEIVER_STATE" == alive\|1* ]]; then
  pass "receiver survived deliberate first failure" "$RECEIVER_STATE"
else
  fail "receiver survived deliberate first failure" "$RECEIVER_STATE"
fi

SUCCESS=false
SUCCESS_ROW=""
RETRY_ERROR=""
for _ in $(seq 1 100); do
  HISTORY=$(api_json "$API/v1/webhooks/$WEBHOOK/deliveries?limit=10" || printf '{"rows":[]}')
  SUCCESS_ROW=$(printf '%s' "$HISTORY" | jq -c --arg dlv "$DELIVERY" \
    '[.rows[] | select(.id == $dlv)][0] // empty')
  STATUS=$(printf '%s' "$SUCCESS_ROW" | jq -r '.status // empty' 2>/dev/null)
  ATTEMPT=$(printf '%s' "$SUCCESS_ROW" | jq -r '.attempt // -1' 2>/dev/null)
  if [ "$STATUS" = "success" ]; then SUCCESS=true; break; fi
  if [ "$STATUS" = "failed" ] && [ "$ATTEMPT" -ge 1 ] 2>/dev/null; then
    RETRY_ERROR=$(printf '%s' "$SUCCESS_ROW" | jq -r '.error_message // "missing"' 2>/dev/null)
    break
  fi
  sleep 1
done
RETRY_RTO_MS=$(( $(now_ms) - FAULT_START ))
if [ "$SUCCESS" = true ] && [ "$ATTEMPT" = "1" ] \
  && [ "$(printf '%s' "$SUCCESS_ROW" | jq -r '.response_code // 0')" = "204" ] \
  && [ "$(printf '%s' "$SUCCESS_ROW" | jq -r '.next_retry_at == null')" = "true" ]; then
  pass "automatic retry recovered within fixed bound" "rto=${RETRY_RTO_MS}ms attempt=1 http=204"
else
  fail "automatic retry recovered within fixed bound" "status=${STATUS:-missing} attempt=${ATTEMPT:-missing} rto=${RETRY_RTO_MS}ms error=${RETRY_ERROR:-missing}"
fi

LOG=""
for _ in $(seq 1 15); do
  LOG=$(curl --max-time 15 -fsSL -G -H "$H" \
    --data-urlencode "path=$LOG_PATH" "$API/v1/sandboxes/$RECEIVER/files" 2>/dev/null || true)
  [ "$(printf '%s\n' "$LOG" | sed '/^$/d' | wc -l | tr -d ' ')" -ge 2 ] && break
  sleep 1
done
LINES=$(printf '%s\n' "$LOG" | sed '/^$/d' | wc -l | tr -d ' ')
FIRST=$(printf '%s\n' "$LOG" | sed -n '1p')
SECOND=$(printf '%s\n' "$LOG" | sed -n '2p')
F_EVENT=$(printf '%s' "$FIRST" | cut -f2)
S_EVENT=$(printf '%s' "$SECOND" | cut -f2)
F_HOOK=$(printf '%s' "$FIRST" | cut -f3)
S_HOOK=$(printf '%s' "$SECOND" | cut -f3)
F_SIG=$(printf '%s' "$FIRST" | cut -f4)
S_SIG=$(printf '%s' "$SECOND" | cut -f4)
F_BODY=$(printf '%s' "$FIRST" | cut -f5 | xxd -r -p 2>/dev/null || true)
S_BODY=$(printf '%s' "$SECOND" | cut -f5 | xxd -r -p 2>/dev/null || true)

if [ "$LINES" = "2" ] && [ "$F_EVENT" = "sandbox.created" ] && [ "$S_EVENT" = "sandbox.created" ] \
  && [ "$F_HOOK" = "$WEBHOOK" ] && [ "$S_HOOK" = "$WEBHOOK" ]; then
  pass "receiver observed exactly initial plus one retry" "attempts=2 stable_hook=$WEBHOOK"
else
  fail "receiver observed exactly initial plus one retry" "lines=$LINES events=$F_EVENT/$S_EVENT hooks=$F_HOOK/$S_HOOK"
fi

EXPECTED_F=$(printf '%s\n%s\n' "$SECRET" "$(printf '%s' "$FIRST" | cut -f5)" | python3 -c \
  'import sys,hmac,hashlib; s=sys.stdin.readline().rstrip("\n").encode(); b=bytes.fromhex(sys.stdin.readline().strip()); print("sha256="+hmac.new(s,b,hashlib.sha256).hexdigest())')
EXPECTED_S=$(printf '%s\n%s\n' "$SECRET" "$(printf '%s' "$SECOND" | cut -f5)" | python3 -c \
  'import sys,hmac,hashlib; s=sys.stdin.readline().rstrip("\n").encode(); b=bytes.fromhex(sys.stdin.readline().strip()); print("sha256="+hmac.new(s,b,hashlib.sha256).hexdigest())')
if [ "$F_SIG" = "$EXPECTED_F" ] && [ "$S_SIG" = "$EXPECTED_S" ]; then
  pass "both attempt bodies carried valid HMAC-SHA256" "2/2 signatures verified"
else
  fail "both attempt bodies carried valid HMAC-SHA256" "signature mismatch"
fi

if printf '%s' "$F_BODY" | jq -e --arg id "$TRIGGER" \
  '.event == "sandbox.created" and .data.sandbox_id == $id and .org_id != null and .ts != null' >/dev/null 2>&1 \
  && printf '%s' "$S_BODY" | jq -e --arg id "$TRIGGER" \
  '.event == "sandbox.created" and .data.sandbox_id == $id and .org_id != null and .ts != null' >/dev/null 2>&1 \
  && [ "$(printf '%s' "$F_BODY" | jq -c '.data')" = "$(printf '%s' "$S_BODY" | jq -c '.data')" ]; then
  pass "retry preserved event and payload fidelity" "sandbox_id=$TRIGGER"
else
  fail "retry preserved event and payload fidelity" "envelope or payload drift"
fi

if [ "$FAILED_SEEN" = true ] && [ "$(printf '%s' "$HISTORY" | jq --arg dlv "$DELIVERY" '[.rows[] | select(.id == $dlv)] | length')" = "1" ] \
  && [ "$(printf '%s' "$HISTORY" | jq -r '.total // -1')" = "1" ]; then
  pass "delivery history retained one stable row" "$DELIVERY failed-to-success"
else
  fail "delivery history retained one stable row" "duplicate or missing history"
fi

cleanup
CLEAN_PROOF=""
for _ in $(seq 1 30); do
  CLEAN_PROOF=$(psql_q "SELECT
      (SELECT count(*) FROM sandboxes WHERE deleted_at IS NULL AND metadata->>'run' = '$RUN')::text || '|' ||
      (SELECT count(*) FROM webhooks WHERE id = '$WEBHOOK')::text || '|' ||
      (SELECT count(*) FROM webhook_deliveries WHERE webhook_id = '$WEBHOOK')::text;" \
    | tail -1 | tr -d '[:space:]')
  [ "$CLEAN_PROOF" = "0|0|0" ] && break
  sleep 1
done
if [ "$CLEAN_PROOF" = "0|0|0" ]; then
  pass "webhook, delivery history, and verifier guests cleaned" "$CLEAN_PROOF"
  WEBHOOK=""; TRIGGER=""; RECEIVER=""
else
  fail "webhook, delivery history, and verifier guests cleaned" "proof=${CLEAN_PROOF:-missing}"
fi

echo
echo "PASS: $PASS  FAIL: $FAIL"
[ "$FAIL" -eq 0 ]
