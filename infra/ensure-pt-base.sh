#!/usr/bin/env bash
set -euo pipefail

API="${PT_API_URL:-http://127.0.0.1:3000}"
TOKEN="${PT_TOKEN:?PT_TOKEN is required}"
IMAGE="python:3.12-slim@sha256:c3d81d25b3154142b0b42eb1e61300024426268edeb5b5a26dd7ddf64d9daf28"

templates=$(curl -fsS "$API/v1/templates?limit=200" -H "Authorization: Bearer $TOKEN")
state=$(jq -r '[.[] | select(.name == "pt-base" and .orgId == null)] | sort_by(.createdAt // "") | last | .state // "missing"' <<<"$templates")
id=$(jq -r '[.[] | select(.name == "pt-base" and .orgId == null)] | sort_by(.createdAt // "") | last | .id // ""' <<<"$templates")

if [ "$state" = ready ]; then
  echo "pt-base already ready"
  exit 0
fi
if [ "$state" = failed ] || [ "$state" = deprecated ]; then
  [ -z "$id" ] || curl -fsS -X DELETE "$API/v1/templates/$id" -H "Authorization: Bearer $TOKEN" >/dev/null
  state=missing
fi
if [ "$state" = missing ]; then
  response=$(curl -fsS -X POST "$API/v1/templates/from-image" \
    -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
    -d "{\"name\":\"pt-base\",\"image\":\"$IMAGE\",\"entrypoint\":\"sleep infinity\",\"default_cpu\":1,\"default_ram_mb\":512,\"default_disk_gb\":2,\"size_mb\":1024}")
  id=$(jq -er '.id' <<<"$response")
fi

for _ in $(seq 1 120); do
  row=$(curl -fsS "$API/v1/templates/$id" -H "Authorization: Bearer $TOKEN")
  state=$(jq -r '.state' <<<"$row")
  case "$state" in
    ready) echo "pt-base is ready"; exit 0 ;;
    failed)
      jq -r '.buildLogs // .build_logs // "pt-base build failed without logs"' <<<"$row" >&2
      exit 1
      ;;
  esac
  sleep 5
done

echo "pt-base did not become ready within 10 minutes" >&2
exit 1
