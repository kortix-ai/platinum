#!/usr/bin/env bash
# Lane-aware live H6/D8 guard for admission-control correctness.
#
# Two disposable org credentials drive bounded concurrent request storms. The
# spawn probe is rejected before body parsing, so it never creates a sandbox;
# the org-mutation probe targets an intentionally missing route. A final
# unauthenticated storm proves whether the pre-auth limiter really enforces or
# merely records would-block decisions. /health is probed concurrently because
# graceful refusal is worthless if the control plane becomes unresponsive.

set -uo pipefail

API="${PT_API_URL:-${API:-}}"
ADMIN="${PT_ADMIN_TOK:-${PT_TOKEN:-}}"
CP_SSH="${PT_CP_SSH:-}"
DB_NAME="${PT_DB_NAME:-}"
[ -n "$API" ] || { echo "set PT_API_URL or API" >&2; exit 2; }
[ -n "$ADMIN" ] || { echo "set PT_ADMIN_TOK or PT_TOKEN" >&2; exit 2; }
[ -n "$CP_SSH" ] || { echo "set PT_CP_SSH" >&2; exit 2; }
[ -n "$DB_NAME" ] || { echo "set PT_DB_NAME" >&2; exit 2; }

PASS=0
FAIL=0
RUN="rl-$(date +%s)-$$"
ORG_SPAWN="org_verify_${RUN//-/_}_spawn"
ORG_MUT="org_verify_${RUN//-/_}_mut"
KEY_SPAWN="key_verify_${RUN//-/_}_spawn"
KEY_MUT="key_verify_${RUN//-/_}_mut"
TMP_DIR=$(mktemp -d)
ADMIN_CFG="$TMP_DIR/admin.curl"
SPAWN_CFG="$TMP_DIR/spawn.curl"
MUT_CFG="$TMP_DIR/mut.curl"

pass() { printf '  ✓ %-60s %s\n' "$1" "${2:-}"; PASS=$((PASS + 1)); }
fail() { printf '  ✗ %-60s %s\n' "$1" "${2:-}"; FAIL=$((FAIL + 1)); }

psql_q() {
  printf '%s\n' "$1" | ssh -o LogLevel=quiet "$CP_SSH" \
    "sudo -u postgres psql -d '$DB_NAME' -v ON_ERROR_STOP=1 -A -t -F '|'" 2>/dev/null
}

cleanup() {
  psql_q "DELETE FROM audit_events WHERE org_id IN ('$ORG_SPAWN','$ORG_MUT');
           DELETE FROM api_keys WHERE id IN ('$KEY_SPAWN','$KEY_MUT');
           DELETE FROM bauth_organization WHERE id IN ('$ORG_SPAWN','$ORG_MUT');" >/dev/null || true
  rm -rf -- "$TMP_DIR"
}
trap cleanup EXIT INT TERM

# Curl headers live only in mode-0600 temporary config files. Bearer material is
# never printed and never appears in a child process argument list.
write_auth_config() {
  local path="$1" token="$2"
  (umask 077; printf 'header = "Authorization: Bearer %s"\n' "$token" > "$path")
}
write_auth_config "$ADMIN_CFG" "$ADMIN"

PUB_SPAWN=$(openssl rand -hex 8)
SEC_SPAWN=$(openssl rand -hex 24)
PUB_MUT=$(openssl rand -hex 8)
SEC_MUT=$(openssl rand -hex 24)
TOK_SPAWN="pt_live_${PUB_SPAWN}_${SEC_SPAWN}"
TOK_MUT="pt_live_${PUB_MUT}_${SEC_MUT}"
HASH_SPAWN=$(printf '%s' "$TOK_SPAWN" | shasum -a 256 | awk '{print $1}')
HASH_MUT=$(printf '%s' "$TOK_MUT" | shasum -a 256 | awk '{print $1}')

psql_q "INSERT INTO bauth_organization (id,name,slug,created_at) VALUES
           ('$ORG_SPAWN','Rate limit verifier spawn','$ORG_SPAWN',now()),
           ('$ORG_MUT','Rate limit verifier mutation','$ORG_MUT',now());
         INSERT INTO api_keys (id,org_id,prefix,hash,scopes,name,created_at) VALUES
           ('$KEY_SPAWN','$ORG_SPAWN','pt_live_$PUB_SPAWN','$HASH_SPAWN','[\"*\"]'::jsonb,'rate-limit-verifier',now()),
           ('$KEY_MUT','$ORG_MUT','pt_live_$PUB_MUT','$HASH_MUT','[\"*\"]'::jsonb,'rate-limit-verifier',now());" >/dev/null || {
  echo "failed to create disposable rate-limit fixtures" >&2
  exit 2
}
write_auth_config "$SPAWN_CFG" "$TOK_SPAWN"
write_auth_config "$MUT_CFG" "$TOK_MUT"
unset TOK_SPAWN TOK_MUT SEC_SPAWN SEC_MUT ADMIN
pass "disposable non-admin limiter fixtures created" "two isolated org buckets"

WORKER="$TMP_DIR/worker.sh"
cat > "$WORKER" <<'WORKER'
#!/usr/bin/env bash
set -u
kind="$1"
i="$2"
case "$kind" in
  spawn)
    cfg="$SPAWN_CFG"; method=POST; url="$API/v1/sandboxes"; data='{}' ;;
  orgmut)
    cfg="$MUT_CFG"; method=POST; url="$API/v1/rate-limit-verifier-missing"; data='{}' ;;
esac
headers="$TMP_DIR/$kind-$i.headers"
body="$TMP_DIR/$kind-$i.body"
status="$TMP_DIR/$kind-$i.status"
args=(--max-time 10 -sS -D "$headers" -o "$body" -w '%{http_code}' -X "$method")
[ -n "$cfg" ] && args+=(--config "$cfg")
[ -n "$data" ] && args+=(-H 'Content-Type: application/json' --data-binary "$data")
curl "${args[@]}" "$url" > "$status" || printf '000' > "$status"
WORKER
chmod 700 "$WORKER"
export API TMP_DIR SPAWN_CFG MUT_CFG

start_health_probe() {
  local label="$1"
  (
    for i in $(seq 1 40); do
      curl --max-time 3 -sS -o /dev/null -w '%{http_code}\n' "$API/health" || echo 000
      sleep 0.1
    done
  ) > "$TMP_DIR/health-$label" &
  HEALTH_PID=$!
}

finish_health_probe() {
  local label="$1"
  wait "$HEALTH_PID" || true
  local total bad
  total=$(wc -l < "$TMP_DIR/health-$label" | tr -d ' ')
  bad=$(awk '$1 != 200 {n++} END {print n+0}' "$TMP_DIR/health-$label")
  if [ "$total" = 40 ] && [ "$bad" = 0 ]; then
    pass "$label storm preserves public health" "40/40 HTTP 200"
  else
    fail "$label storm preserves public health" "samples=$total non200=$bad"
  fi
}

response_counts() {
  local kind="$1"
  awk '{n[$1]++} END {for (k in n) print k "=" n[k]}' "$TMP_DIR"/$kind-*.status | sort | tr '\n' ' '
}

validate_429s() {
  local kind="$1" require_bucket="$2"
  local malformed=0 count=0
  for status in "$TMP_DIR"/$kind-*.status; do
    [ "$(cat "$status")" = 429 ] || continue
    count=$((count + 1))
    stem=${status%.status}
    retry=$(awk 'BEGIN{IGNORECASE=1} /^retry-after:/ {gsub("\\r",""); print $2}' "$stem.headers" | tail -1)
    code=$(jq -r '.code // empty' "$stem.body" 2>/dev/null)
    bucket=$(jq -r '.bucket // empty' "$stem.body" 2>/dev/null)
    if ! [[ "$retry" =~ ^[1-9][0-9]*$ ]] || [ "$code" != rate_limited ]; then malformed=$((malformed + 1)); fi
    if [ "$require_bucket" = yes ] && [ "$bucket" != ip ] && [ "$bucket" != org ]; then malformed=$((malformed + 1)); fi
    if [ "$require_bucket" = no ] && [ -n "$bucket" ]; then malformed=$((malformed + 1)); fi
  done
  VALIDATED_429_COUNT=$count
  VALIDATED_429_BAD=$malformed
}

echo "═══ spawn admission storm ═══"
start_health_probe spawn
seq 1 50 | xargs -P 32 -n 1 "$WORKER" spawn
finish_health_probe spawn
validate_429s spawn yes
SPAWN_OTHER=$(awk '$1 != 400 && $1 != 404 && $1 != 429 {n++} END {print n+0}' "$TMP_DIR"/spawn-*.status)
SPAWN_ROWS=$(psql_q "SELECT count(*) FROM sandboxes WHERE org_id = '$ORG_SPAWN';" | tail -1)
if [ "$VALIDATED_429_COUNT" -gt 0 ] && [ "$VALIDATED_429_BAD" = 0 ] && [ "$SPAWN_OTHER" = 0 ] && [ "$SPAWN_ROWS" = 0 ]; then
  pass "spawn flood refuses gracefully before body parsing" "429=$VALIDATED_429_COUNT statuses=$(response_counts spawn)"
else
  fail "spawn flood refuses gracefully before body parsing" "429=$VALIDATED_429_COUNT malformed=$VALIDATED_429_BAD other=$SPAWN_OTHER sandbox_rows=$SPAWN_ROWS statuses=$(response_counts spawn)"
fi

echo
echo "═══ per-org mutation storm ═══"
start_health_probe orgmut
seq 1 100 | xargs -P 32 -n 1 "$WORKER" orgmut
finish_health_probe orgmut
validate_429s orgmut no
MUT_OTHER=$(awk '$1 != 404 && $1 != 429 {n++} END {print n+0}' "$TMP_DIR"/orgmut-*.status)
if [ "$VALIDATED_429_COUNT" -gt 0 ] && [ "$VALIDATED_429_BAD" = 0 ] && [ "$MUT_OTHER" = 0 ]; then
  pass "authenticated mutation flood is org-throttled" "429=$VALIDATED_429_COUNT statuses=$(response_counts orgmut)"
else
  fail "authenticated mutation flood is org-throttled" "429=$VALIDATED_429_COUNT malformed=$VALIDATED_429_BAD other=$MUT_OTHER statuses=$(response_counts orgmut)"
fi

# This read is in a different org bucket and must not inherit the noisy org's
# mutation denial. It is intentionally a POST to ensure the mutation gate runs.
QUIET=$(curl --max-time 10 -sS --config "$SPAWN_CFG" -o /dev/null -w '%{http_code}' \
  -X POST -H 'Content-Type: application/json' --data-binary '{}' \
  "$API/v1/rate-limit-verifier-quiet" || echo 000)
if [ "$QUIET" = 404 ]; then
  pass "quiet org remains independent after noisy-org storm" "HTTP 404 reached route layer"
else
  fail "quiet org remains independent after noisy-org storm" "HTTP $QUIET"
fi

metric_value() {
  curl --max-time 10 -fsS --config "$ADMIN_CFG" "$API/metrics" 2>/dev/null | \
    awk -F' ' '/platinum_ratelimit_denied_total\{reason="preauth_login"\}/ {print $2}' | tail -1
}

echo
echo "═══ pre-auth admission storm ═══"
PRE_BEFORE=$(metric_value)
PRE_BEFORE=${PRE_BEFORE:-0}
PRE_DRIVER="$TMP_DIR/preauth.ts"
cat > "$PRE_DRIVER" <<'PREAUTH'
const api = process.argv[2];
const total = 500;
const results = await Promise.all(Array.from({ length: total }, async () => {
  try {
    const res = await fetch(`${api}/api/auth/sign-in/email`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.77" },
      body: "{}",
      signal: AbortSignal.timeout(10_000),
    });
    const body = await res.json().catch(() => ({} as Record<string, unknown>));
    return {
      status: res.status,
      retry: res.headers.get("retry-after"),
      code: typeof body?.code === "string" ? body.code : "",
    };
  } catch {
    return { status: 0, retry: null, code: "" };
  }
}));
for (const r of results) console.log(`${r.status}|${r.retry ?? ""}|${r.code}`);
PREAUTH
start_health_probe preauth
bun "$PRE_DRIVER" "$API" > "$TMP_DIR/preauth.results"
finish_health_probe preauth
PRE_AFTER=$(metric_value)
PRE_AFTER=${PRE_AFTER:-0}
PRE_429=$(awk -F'|' '$1 == 429 {n++} END {print n+0}' "$TMP_DIR/preauth.results")
PRE_BAD429=$(awk -F'|' '$1 == 429 && ($2 !~ /^[1-9][0-9]*$/ || $3 != "rate_limited") {n++} END {print n+0}' "$TMP_DIR/preauth.results")
PRE_503=$(awk -F'|' '$1 == 503 {n++} END {print n+0}' "$TMP_DIR/preauth.results")
PRE_BAD503=$(awk -F'|' '$1 == 503 && $2 !~ /^[1-9][0-9]*$/ {n++} END {print n+0}' "$TMP_DIR/preauth.results")
PRE_NON429=$(awk -F'|' '$1 != 429 {n++} END {print n+0}' "$TMP_DIR/preauth.results")
PRE_OTHER=$(awk -F'|' '$1 == 0 || ($1 >= 500 && $1 != 503) {n++} END {print n+0}' "$TMP_DIR/preauth.results")
PRE_STATUSES=$(awk -F'|' '{n[$1]++} END {for (k in n) print k "=" n[k]}' "$TMP_DIR/preauth.results" | sort | tr '\n' ' ')
PRE_DELTA=$(awk -v a="$PRE_AFTER" -v b="$PRE_BEFORE" 'BEGIN {printf "%.0f", a-b}')
if [ "$PRE_429" -gt 0 ] && [ "$PRE_BAD429" = 0 ] && [ "$PRE_BAD503" = 0 ] && [ "$PRE_OTHER" = 0 ]; then
  pass "pre-auth flood is actively refused" "429=$PRE_429 downstream_503=$PRE_503 admitted=$PRE_NON429 counter_delta=$PRE_DELTA"
elif [ "$PRE_429" = 0 ] && [ "$PRE_NON429" = 500 ] && [ "$PRE_DELTA" -gt 0 ] && [ "$PRE_BAD503" = 0 ] && [ "$PRE_OTHER" = 0 ]; then
  fail "pre-auth flood is actively refused" "LOG-ONLY: would-block counter +$PRE_DELTA; downstream graceful 503=$PRE_503; statuses=$PRE_STATUSES"
else
  fail "pre-auth flood is actively refused" "429=$PRE_429 malformed429=$PRE_BAD429 downstream_503=$PRE_503 malformed503=$PRE_BAD503 admitted=$PRE_NON429 transport_or_other5xx=$PRE_OTHER counter_delta=$PRE_DELTA statuses=$PRE_STATUSES"
fi

# Teardown is part of the verdict, not just an EXIT recovery path.
psql_q "DELETE FROM audit_events WHERE org_id IN ('$ORG_SPAWN','$ORG_MUT');
         DELETE FROM api_keys WHERE id IN ('$KEY_SPAWN','$KEY_MUT');
         DELETE FROM bauth_organization WHERE id IN ('$ORG_SPAWN','$ORG_MUT');" >/dev/null || true
LEFT=$(psql_q "SELECT (SELECT count(*) FROM api_keys WHERE id IN ('$KEY_SPAWN','$KEY_MUT')) || '|' ||
                      (SELECT count(*) FROM audit_events WHERE org_id IN ('$ORG_SPAWN','$ORG_MUT')) || '|' ||
                      (SELECT count(*) FROM bauth_organization WHERE id IN ('$ORG_SPAWN','$ORG_MUT'));" | tail -1)
if [ "$LEFT" = "0|0|0" ]; then
  pass "rate-limit fixtures removed" "$LEFT"
else
  fail "rate-limit fixtures removed" "remaining=$LEFT"
fi

echo
printf 'PASS: %d  FAIL: %d\n' "$PASS" "$FAIL"
[ "$FAIL" = 0 ] && exit 0
exit 1
