#!/usr/bin/env bash
set -euo pipefail

API="${PT_API_URL:-http://127.0.0.1:3000}"
TOKEN="${PT_TOKEN:?PT_TOKEN is required}"
ID=""

cleanup() {
  if [ -n "$ID" ]; then
    curl -fsS -X DELETE "$API/v1/sandboxes/$ID" \
      -H "Authorization: Bearer $TOKEN" >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

created=$(curl -fsS -X POST "$API/v1/sandboxes?wait_for_state=running&wait_timeout_ms=60000" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"template":"pt-base","ram_mb":512,"auto_stop_minutes":5,"metadata":{"canary":"quickstart"}}')
ID=$(jq -er '.id' <<<"$created")
[ "$(jq -r '.state' <<<"$created")" = running ]

result=$(curl -fsS -X POST "$API/v1/sandboxes/$ID/run-code" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"code":"print(\"quickstart-ok\")","lang":"python"}')
[ "$(jq -r '.exit_code' <<<"$result")" = 0 ]
[ "$(jq -r '.stdout' <<<"$result")" = "quickstart-ok" ]

echo "quickstart smoke passed: pt-base create -> python run-code -> delete"
