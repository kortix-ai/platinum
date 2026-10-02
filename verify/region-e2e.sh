#!/usr/bin/env bash
# DOES THIS REGION SERVE ITS OWN TRAFFIC?
#
# The feature matrix proves the product; this proves the REGION. Everything here
# is something that was broken on us-east while every unit and integration test
# was green, because none of them can see a second database, a second bucket or
# a second control plane:
#
#   - an image the region has never seen must build HERE (the catalogue is
#     global, the host is regional, and the row could not carry the pin)
#   - a template that lives in another region must be REFUSED with the reason,
#     not placed and then failed at materialize
#   - a list must be able to answer for the whole fleet, and must name any
#     region that did not answer
#   - a sandbox in another region must still be actionable from this endpoint
#   - the region's own health must be visible: replication lag, outbox backlog,
#     circuit state
#
#   PT_API=https://us-east.api.platinum.dev PT_KEY=<admin token> \
#     verify/region-e2e.sh
#
# Creates and deletes its own sandboxes. Skips — loudly — what this deployment
# cannot support, because a skipped check that reads as a pass is how a region
# ships half-finished.
set -u
PT_API="${PT_API:-http://127.0.0.1:3000}"
[ -n "${PT_KEY:-}" ] || { echo "PT_KEY required (an admin token for $PT_API)"; exit 2; }
AUTH=(-H "Authorization: Bearer $PT_KEY")
JSON=(-H 'Content-Type: application/json')
P=0; F=0; S=0
ok()   { printf '  \033[32mPASS\033[0m  %s\n' "$1"; P=$((P+1)); }
bad()  { printf '  \033[31mFAIL\033[0m  %s — %s\n' "$1" "${2:-}"; F=$((F+1)); }
skip() { printf '  \033[33mSKIP\033[0m  %s — %s\n' "$1" "${2:-}"; S=$((S+1)); }
h1()   { printf '\n── %s %s\n' "$1" "$(printf '─%.0s' $(seq 1 $((58 - ${#1}))))"; }
api()  { curl -s "${AUTH[@]}" "$@"; }
jqp()  { python3 -c "import json,sys
try: d=json.load(sys.stdin)
except Exception: print(''); raise SystemExit
k='$1'.split('.')
for part in k:
    if isinstance(d, list): d = d[int(part)] if part.isdigit() and len(d) > int(part) else ''
    else: d = (d or {}).get(part, '')
print(d if d is not None else '')"; }

CREATED=()
cleanup() { for s in "${CREATED[@]:-}"; do [ -n "$s" ] && api -X DELETE "$PT_API/v1/sandboxes/$s" >/dev/null 2>&1; done; }
trap cleanup EXIT INT TERM

REGION=$(api "$PT_API/v1/regions" | jqp 0.region)
[ -n "$REGION" ] || REGION=$(api "$PT_API/v1/regions" | jqp rows.0.region)
h1 "region under test: ${REGION:-unknown}"

# ── 1. an image this region has never seen ─────────────────────────────────
h1 "an image the region has never seen"
TAG="alpine:3.$(( (RANDOM % 4) + 17 ))"
BODY="{\"image\":{\"base_image\":\"$TAG\",\"size_mb\":512},\"region\":\"$REGION\"}"
T0=$(date +%s%N)
OUT=$(api -m 900 -X POST "$PT_API/v1/sandboxes?wait_for_state=running&wait_timeout_ms=840000" "${JSON[@]}" -d "$BODY")
T1=$(date +%s%N)
SBX=$(printf '%s' "$OUT" | jqp id)
if [ -n "$SBX" ]; then
  CREATED+=("$SBX")
  ok "built $TAG in-region and booted it ($(( (T1-T0)/1000000 ))ms)"
  EX=$(api -m 40 -X POST "$PT_API/v1/sandboxes/$SBX/exec" "${JSON[@]}" -d '{"cmd":"echo region-ok"}' | jqp result.stdout)
  [ "${EX%$'\n'}" = "region-ok" ] && ok "exec works in the box it just built" || bad "exec in the built box" "$EX"
else
  bad "build $TAG in-region" "$(printf '%s' "$OUT" | head -c 160)"
fi

# ── 2. a template that lives somewhere else ────────────────────────────────
h1 "a template whose chunks live in another region"
FOREIGN=$(api "$PT_API/v1/templates?limit=50" | python3 -c "
import json,sys
try: d=json.load(sys.stdin)
except Exception: raise SystemExit
rows = d if isinstance(d, list) else d.get('rows', [])
me='$REGION'
for r in rows:
    reg = r.get('region')
    if reg and reg != me: print(r.get('id') or r.get('name')); break
")
if [ -z "$FOREIGN" ]; then
  skip "foreign template handling" "this deployment lists no template from another region"
else
  # THE INVARIANT IS NOT "REFUSE" — IT IS "NEVER PLACE WHAT THIS REGION CANNOT
  # READ". A template built elsewhere and then replicated here IS usable, and
  # refusing it would be the bug. So both answers are acceptable, and the one
  # that is not is placing it and dying at materialize — which is exactly what
  # us-east did before the residency gate, 54 failed host commands in ten
  # minutes with a sandbox stuck in failed-start.
  R=$(api -m 120 -X POST "$PT_API/v1/sandboxes?wait_for_state=running&wait_timeout_ms=90000" "${JSON[@]}" -d "{\"template\":\"$FOREIGN\",\"region\":\"$REGION\"}")
  CODE=$(printf '%s' "$R" | jqp code)
  FSBX=$(printf '%s' "$R" | jqp id)
  [ -n "$FSBX" ] && CREATED+=("$FSBX")
  STATE=$(printf '%s' "$R" | jqp state)
  if [ "$CODE" = "template_not_resident" ]; then
    ok "not replicated here, so refused with the reason and the fix — nothing was placed"
  elif [ "$STATE" = "running" ]; then
    ok "replicated here, so it booted like any local template"
  elif [ -n "$FSBX" ]; then
    bad "foreign template handling" "placed it and reached state '$STATE' — a template this region cannot read must be refused, not placed"
  else
    skip "foreign template handling" "refused as '${CODE:-unknown}', which is not the residency path"
  fi
fi

# ── 3. one endpoint, every region ──────────────────────────────────────────
h1 "listing the fleet from one endpoint"
ALL=$(api "$PT_API/v1/sandboxes?limit=5&regions=all&paginated=true")
ASKED=$(printf '%s' "$ALL" | python3 -c "
import json,sys
try: d=json.load(sys.stdin)
except Exception: print(''); raise SystemExit
print(','.join((d.get('regions') or {}).get('asked') or []))")
UNAVAIL=$(printf '%s' "$ALL" | python3 -c "
import json,sys
try: d=json.load(sys.stdin)
except Exception: print(''); raise SystemExit
print(','.join(x.get('region','') for x in ((d.get('regions') or {}).get('unavailable') or [])))")
# The aggregator already says WHY each region did not answer. Reporting only
# the region name sent a reader to the regions map for a credential problem:
# a reachable region that rejects the forwarded token is a 401, not a missing
# api_origin, and the two want opposite fixes.
WHY=$(printf '%s' "$ALL" | python3 -c "
import json,sys
try: d=json.load(sys.stdin)
except Exception: print(''); raise SystemExit
print('; '.join('%s: %s' % (x.get('region',''), x.get('error','')) for x in ((d.get('regions') or {}).get('unavailable') or [])))")
case "$WHY" in
  *401*|*403*) HINT="the forwarded credential is not valid there — ADMIN_TOKEN is per-deployment; a session or API key (both global tables) authenticates in every region" ;;
  *ENOTFOUND*|*EAI_AGAIN*|*ECONNREFUSED*|*timeout*) HINT="check each region's api_origin in the regions map" ;;
  *) HINT="see the error above" ;;
esac
if [ -z "$ASKED" ]; then
  skip "fan-out listing" "single-region deployment: nothing to ask"
elif [ -n "$UNAVAIL" ]; then
  bad "fan-out listing" "asked $ASKED — $WHY ($HINT)"
else
  ok "asked $ASKED and merged every answer"
fi

# ── 4. health this region can be watched by ────────────────────────────────
h1 "the region's own health"
# /metrics requires the ADMIN token (server.ts gates on role==='admin'). With an
# org API key it answers 401 and the greps below find nothing — which this
# reported as "platinum_region_info missing from /metrics" and "the control
# plane could not check its own ledger". Both are false: the gauges are exported
# and the schema is fine. Separate "not authorised" from "not there".
M_CODE=$(api -o /dev/null -w '%{http_code}' "$PT_API/metrics")
M=$(api "$PT_API/metrics")
if [ "$M_CODE" != "200" ]; then
  skip "the region's own health" "/metrics answered $M_CODE — PT_KEY must be an ADMIN token for these checks"
  M=""
fi
if [ "$M_CODE" = "200" ]; then
for g in platinum_region_info platinum_settlement_outbox_pending; do
  printf '%s' "$M" | grep -q "^$g" && ok "$g is exported" || bad "$g" "missing from /metrics"
done
fi

# The region can only serve what its database actually has. us-east ran two
# migrations behind its own code for hours and nothing reported it: the deploy
# said it had migrated, against a different database. 0 is the only healthy
# value; -1 means the control plane could not check its own ledger.
DRIFT=$(printf '%s' "$M" | awk '/^platinum_migrations_unapplied /{print $2; exit}')
if [ -z "$DRIFT" ]; then
  skip "the schema matches the code" "platinum_migrations_unapplied not exported (older build)"
elif [ "$DRIFT" = "0" ]; then
  ok "the schema matches the code (0 unapplied migrations)"
elif [ "$DRIFT" = "-1" ]; then
  bad "the schema matches the code" "the control plane could not check its own ledger"
else
  bad "the schema matches the code" "$DRIFT migration(s) this build declares are NOT applied — it is serving a schema it does not describe"
fi
if printf '%s' "$M" | grep -q '^platinum_region_info.*global_db="separate"'; then
  for g in platinum_global_replication_lag_bytes platinum_global_replication_healthy platinum_global_replication_position_known platinum_global_replication_progress_age_s platinum_global_replication_apply_errors_total platinum_global_replication_sync_errors_total platinum_audit_outbox_pending platinum_global_db_circuit_open; do
    printf '%s' "$M" | grep -q "^$g" && ok "$g is exported" || bad "$g" "missing while the global database is separate"
  done
  LAG=$(printf '%s' "$M" | awk '/^platinum_global_replication_lag_bytes/{print $2}')
  [ "${LAG:--1}" -ge 0 ] 2>/dev/null && ok "replication is being measured (lag ${LAG} bytes)" || bad "replication lag" "reads ${LAG:-unset}"
  REPL_HEALTH=$(printf '%s' "$M" | awk '/^platinum_global_replication_healthy /{print $2; exit}')
  [ "$REPL_HEALTH" = "1" ] && ok "replication progress is healthy" || bad "replication progress" "healthy=${REPL_HEALTH:-unset}; inspect positions, stalled age, table readiness and error counters"
  PEND=$(printf '%s' "$M" | awk '/^platinum_settlement_outbox_pending/{print $2}')
  OLD=$(printf '%s' "$M" | awk '/^platinum_settlement_outbox_oldest_pending_age_s/{print $2}')
  if [ "${OLD:-0}" -lt 600 ] 2>/dev/null; then ok "settlement backlog is current (${PEND:-0} pending, oldest ${OLD:-0}s)"
  else bad "settlement backlog" "oldest pending row is ${OLD}s old"; fi
else
  skip "multi-region gauges" "this control plane's own database IS the global one"
fi

printf '\n════════ REGION %s: %d pass, %d fail, %d skip ════════\n' "${REGION:-?}" "$P" "$F" "$S"
[ "$F" -eq 0 ]
