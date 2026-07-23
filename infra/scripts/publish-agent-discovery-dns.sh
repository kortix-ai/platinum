#!/usr/bin/env bash
# Publish Platinum DNS-AID SVCB records and enable Cloudflare DNSSEC.
# The registrar DS step is deliberately printed, not automated: platinum.dev
# is registered at Namecheap and registrar credentials do not belong here.

set -euo pipefail

cloudflare_auth_headers=()
if [[ -n "${CLOUDFLARE_API_TOKEN:-}" ]]; then
  cloudflare_auth_headers=(-H "Authorization: Bearer ${CLOUDFLARE_API_TOKEN}")
elif [[ -n "${CLOUDFLARE_GLOBAL_API_KEY:-}" && -n "${CLOUDFLARE_EMAIL:-}" ]]; then
  cloudflare_auth_headers=(
    -H "X-Auth-Email: ${CLOUDFLARE_EMAIL}"
    -H "X-Auth-Key: ${CLOUDFLARE_GLOBAL_API_KEY}"
  )
else
  printf 'set CLOUDFLARE_API_TOKEN, or CLOUDFLARE_GLOBAL_API_KEY and CLOUDFLARE_EMAIL\n' >&2
  exit 1
fi

zone_name="${PT_AGENT_DISCOVERY_ZONE:-platinum.dev}"
cloudflare_api="https://api.cloudflare.com/client/v4"

cf_get() {
  curl -fsS \
    "${cloudflare_auth_headers[@]}" \
    -H 'Content-Type: application/json' \
    "$1"
}

cf_write() {
  local method="$1"
  local endpoint="$2"
  local payload="${3:-}"
  if [[ -n "$payload" ]]; then
    curl -fsS -X "$method" \
      "${cloudflare_auth_headers[@]}" \
      -H 'Content-Type: application/json' \
      --data "$payload" \
      "$endpoint"
  else
    curl -fsS -X "$method" \
      "${cloudflare_auth_headers[@]}" \
      -H 'Content-Type: application/json' \
      "$endpoint"
  fi
}

zone_response=$(curl -fsS --get \
  "${cloudflare_auth_headers[@]}" \
  -H 'Content-Type: application/json' \
  --data-urlencode "name=${zone_name}" \
  --data-urlencode 'status=active' \
  "${cloudflare_api}/zones")
zone_id=$(jq -er '.result | if length == 1 then .[0].id else error("expected exactly one active zone") end' <<<"$zone_response")

upsert_svcb() {
  local record_name="$1"
  local target_name="$2"
  local svc_params="$3"
  local list_response
  local record_id
  local payload
  local write_response

  list_response=$(curl -fsS --get \
    "${cloudflare_auth_headers[@]}" \
    -H 'Content-Type: application/json' \
    --data-urlencode 'type=SVCB' \
    --data-urlencode "name=${record_name}" \
    "${cloudflare_api}/zones/${zone_id}/dns_records")
  record_id=$(jq -r '.result[0].id // empty' <<<"$list_response")
  payload=$(jq -cn \
    --arg name "$record_name" \
    --arg target "$target_name" \
    --arg value "$svc_params" \
    '{type:"SVCB",name:$name,ttl:3600,data:{priority:1,target:$target,value:$value},comment:"DNS-AID agent discovery"}')

  if [[ -n "$record_id" ]]; then
    write_response=$(cf_write PUT "${cloudflare_api}/zones/${zone_id}/dns_records/${record_id}" "$payload")
  else
    write_response=$(cf_write POST "${cloudflare_api}/zones/${zone_id}/dns_records" "$payload")
  fi
  jq -e '.success == true' >/dev/null <<<"$write_response"
  printf 'published %s\n' "$record_name"
}

upsert_svcb \
  "_index._agents.${zone_name}" \
  "www.${zone_name}" \
  'mandatory=alpn,port,key65400 alpn="h2" port="443" key65400="/.well-known/agent-skills/index.json"'

upsert_svcb \
  "_mcp._agents.${zone_name}" \
  "api.${zone_name}" \
  'mandatory=alpn,port,key65400 alpn="mcp,h2" port="443" key65400="/mcp" key65401="/.well-known/mcp/server-card.json"'

dnssec_response=$(cf_get "${cloudflare_api}/zones/${zone_id}/dnssec")
dnssec_status=$(jq -r '.result.status // "disabled"' <<<"$dnssec_response")
if [[ "$dnssec_status" != 'active' ]]; then
  dnssec_response=$(cf_write PATCH "${cloudflare_api}/zones/${zone_id}/dnssec" '{"status":"active"}')
fi
jq -e '.success == true' >/dev/null <<<"$dnssec_response"

printf '\nCloudflare DNSSEC status: %s\n' "$(jq -r '.result.status' <<<"$dnssec_response")"
printf 'Add this DS record at the Namecheap registrar if it is not already delegated:\n'
jq -r '.result | "  key tag: \(.key_tag)\n  algorithm: \(.algorithm)\n  digest type: \(.digest_type)\n  digest: \(.digest)"' <<<"$dnssec_response"
