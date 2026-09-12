#!/usr/bin/env bash
# Guarded Development-only acceptance for the public JuiceFS contract. It never
# falls back to another lane, raw storage access, or object_fuse routes.
set -euo pipefail

readonly DEVELOPMENT_API='https://api-dev.platinum.dev'
readonly LOCAL_DEVELOPMENT_API='http://localhost:3002'
readonly REPO_ROOT=$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
readonly EXEC_SENTINEL='execute-development-juicefs-e2e'
readonly HOST_ROLL_SENTINEL='execute-development-host-roll'

die() { echo "juicefs-development-e2e: $*" >&2; exit 64; }
usage() {
  cat <<'EOF'
Usage: verify/juicefs-development-e2e.sh [--dry-run|--preflight|--preflight-local-development|--execute-development|--execute-local-development]

Default --dry-run and --preflight make no network calls. Mutating modes need
explicit authorization sentinels; local mode is hard-pinned to loopback.
EOF
}

mode=${1:---dry-run}
case "$mode" in --dry-run|--preflight|--preflight-local-development|--execute-development|--execute-local-development) ;; --help|-h) usage; exit 0 ;; *) die 'only --dry-run, --preflight, or guarded Development execution modes are accepted' ;; esac
[[ $# -le 1 ]] || die 'accepts at most one mode argument'
local_mode=0
[[ "$mode" == --execute-local-development || "$mode" == --preflight-local-development ]] && local_mode=1
api_base=${PT_JUICEFS_E2E_API_BASE:-$DEVELOPMENT_API}
if (( local_mode )); then
  [[ "$api_base" == "$LOCAL_DEVELOPMENT_API" ]] || die "local Development mode is hard-pinned to $LOCAL_DEVELOPMENT_API"
  [[ "${PT_JUICEFS_E2E_LOCAL_DEVELOPMENT:-}" == 1 ]] || die 'set PT_JUICEFS_E2E_LOCAL_DEVELOPMENT=1 to authorize local Development mode'
else
  [[ "$api_base" == "$DEVELOPMENT_API" ]] || die "refusing non-Development API base: $api_base"
fi

require_identifier() {
  local name=$1 value=${!1:-} pattern=$2
  [[ -n "$value" ]] || die "$name is required"
  [[ "$value" =~ $pattern ]] || die "$name has an unsafe or unexpected format"
}
require_tool() { command -v "$1" >/dev/null || die "required local tool missing: $1"; }
file_mode() { if stat -c '%a' "$1" >/dev/null 2>&1; then stat -c '%a' "$1"; else stat -f '%Lp' "$1"; fi; }
require_secret_file() {
  local name=$1 file=${!1:-}
  [[ -f "$file" && ! -L "$file" ]] || die "$name must name a regular non-symlink file"
  [[ "$(file_mode "$file")" == 600 ]] || die "$name must be mode 0600"
}

if [[ "$mode" == --dry-run ]]; then
  cat <<EOF
DRY RUN ONLY — no network calls, API mutations, gate changes, or local cleanup.

Target is hard-pinned to $DEVELOPMENT_API.
Execution additionally requires a dedicated org, exact CP/agent SHA and
fingerprint checks, host-pinned fixture templates for A/B, two token files,
PT_JUICEFS_E2E_ALLOW_EXECUTE=$EXEC_SENTINEL, and the separate canonical-host
roll authorization PT_JUICEFS_E2E_ALLOW_HOST_ROLL=$HOST_ROLL_SENTINEL. It also
requires a local 0600 read-only Scaleway/S3 scope-audit file: that credential
must prove the exact preferred project, dedicated bucket, JuiceFS physical
prefix, and denial of CAS/object-FUSE sibling-prefix reads before any gate is
changed.

The execution path creates four fixture sandboxes in local mode (two RW writers
and two RO readers, one pair per host), or three in hosted mode (two RW writers
and one RO reader), then uses only public API/guest-exec routes for
filesystem, quota, checkpoint/restore-fork, sandbox-restart, and Git evidence.
It fails before mutation unless Git capability v1 and every advertised public
Git route are present. It never substitutes object_fuse or raw storage access.
EOF
  exit 0
fi

require_identifier PT_JUICEFS_E2E_ORG_ID '^org_juicefs_e2e_[A-Za-z0-9_-]+$'
require_identifier PT_JUICEFS_E2E_EXPECTED_CP_SHA '^[0-9a-f]{40}$'
require_identifier PT_JUICEFS_E2E_HOST_A_ID '^host_[A-Za-z0-9._-]+$'
require_identifier PT_JUICEFS_E2E_HOST_B_ID '^host_[A-Za-z0-9._-]+$'
[[ "$PT_JUICEFS_E2E_HOST_A_ID" != "$PT_JUICEFS_E2E_HOST_B_ID" ]] || die 'two distinct host IDs are required'
require_identifier PT_JUICEFS_E2E_HOST_A_AGENT_SHA '^[0-9a-f]{40}$'
require_identifier PT_JUICEFS_E2E_HOST_B_AGENT_SHA '^[0-9a-f]{40}$'
require_identifier PT_JUICEFS_E2E_HOST_A_FINGERPRINT '^[0-9a-f]{64}$'
require_identifier PT_JUICEFS_E2E_HOST_B_FINGERPRINT '^[0-9a-f]{64}$'
if (( local_mode )); then
  require_identifier PT_JUICEFS_E2E_LOCAL_HOST_ALLOWLIST '^host_[A-Za-z0-9._-]+,host_[A-Za-z0-9._-]+$'
  [[ "$PT_JUICEFS_E2E_LOCAL_HOST_ALLOWLIST" == "$PT_JUICEFS_E2E_HOST_A_ID,$PT_JUICEFS_E2E_HOST_B_ID" || "$PT_JUICEFS_E2E_LOCAL_HOST_ALLOWLIST" == "$PT_JUICEFS_E2E_HOST_B_ID,$PT_JUICEFS_E2E_HOST_A_ID" ]] || die 'local host allowlist must contain exactly the two requested host IDs'
  require_identifier PT_JUICEFS_E2E_TASK_ID '^jfs-local-[a-z0-9-]{1,48}$'
  require_secret_file PT_JUICEFS_E2E_TOKEN_FILE
  require_identifier PT_JUICEFS_E2E_ACK_MANIFEST_FILE '^/.+'
fi
if (( ! local_mode )); then
  require_identifier PT_JUICEFS_E2E_BUCKET '^pt-dev-juicefs-e2e-[a-z0-9-]+$'
  require_identifier PT_JUICEFS_E2E_SCW_PROJECT_ID '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
fi
# JuiceFS CE owns the physical object prefix: it writes under the formatted
# filesystem name, rather than accepting an arbitrary suffix on --bucket.
# This is an opaque non-secret name; the admin projection proves it matches the
# actual formatted filesystem without exposing a bucket or endpoint.
require_identifier PT_JUICEFS_E2E_PREFIX '^[a-z0-9]([a-z0-9-]{1,61}[a-z0-9])$'
require_identifier PT_JUICEFS_E2E_TEMPLATE_A '^[A-Za-z0-9._:-]{1,160}$'
require_identifier PT_JUICEFS_E2E_TEMPLATE_B '^[A-Za-z0-9._:-]{1,160}$'
if (( ! local_mode )); then
  [[ "$PT_JUICEFS_E2E_BUCKET" != *cas* && "$PT_JUICEFS_E2E_BUCKET" != *object* ]] || die 'bucket must be dedicated and non-CAS/non-object-FUSE'
fi
[[ "$PT_JUICEFS_E2E_PREFIX" != *cas* && "$PT_JUICEFS_E2E_PREFIX" != *object* ]] || die 'prefix must be dedicated and non-CAS/non-object-FUSE'
require_secret_file PT_JUICEFS_E2E_TOKEN_FILE

for tool in curl jq bun python3 sha256sum; do require_tool "$tool"; done
[[ -f "$REPO_ROOT/packages/sdk-ts/src/index.ts" ]] || die 'TypeScript SDK source is absent'
[[ -f "$REPO_ROOT/packages/sdk-py/platinum/__init__.py" ]] || die 'Python SDK source is absent'
[[ -f "$REPO_ROOT/packages/cli/src/commands/volume.ts" ]] || die 'CLI volume surface is absent'
[[ -f "$REPO_ROOT/packages/mcp/src/server.ts" ]] || die 'MCP volume surface is absent'

if [[ "$mode" == --preflight || "$mode" == --preflight-local-development ]]; then
  if (( local_mode )); then
    cat <<'EOF'
PREFLIGHT PASS — local mode is hard-pinned to http://localhost:3002, with no
network calls, credentials, feature gates, or lifecycle mutations.
EOF
    exit 0
  fi
  cat <<'EOF'
PREFLIGHT PASS — no network calls, credentials, or feature gates changed.

The two template inputs are intentionally required. Current public sandbox
creation has no host_id field, so a template already pinned to each expected
host is the only public-contract way this runner can create and then prove
distinct-host fixtures without an undeclared database or admin placement write.
EOF
  exit 0
fi

[[ "${PT_JUICEFS_E2E_ALLOW_EXECUTE:-}" == "$EXEC_SENTINEL" ]] || die "set PT_JUICEFS_E2E_ALLOW_EXECUTE=$EXEC_SENTINEL to authorize Development mutation"
if (( ! local_mode )); then
  [[ "${PT_JUICEFS_E2E_ALLOW_HOST_ROLL:-}" == "$HOST_ROLL_SENTINEL" ]] || die "set PT_JUICEFS_E2E_ALLOW_HOST_ROLL=$HOST_ROLL_SENTINEL to authorize the canonical Development host roll"
fi
require_secret_file PT_JUICEFS_E2E_ADMIN_TOKEN_FILE
if (( ! local_mode )); then
  require_secret_file PT_JUICEFS_E2E_STORAGE_AUDIT_FILE
fi
[[ -f "$REPO_ROOT/verify/juicefs-development-storage-audit.py" ]] || die 'Development storage-scope audit helper is absent'

work=$(mktemp -d)
chmod 0700 "$work"
org_cfg="$work/org-curl.conf"; admin_cfg="$work/admin-curl.conf"; timings="$work/timings.tsv"
operation_ids_file="$work/operation-ids.tsv"
manifest_file=${PT_JUICEFS_E2E_ACK_MANIFEST_FILE:-}
if (( local_mode )); then
  manifest_parent=${manifest_file%/*}
  [[ -d "$manifest_parent" ]] || die 'local ACK manifest parent directory is absent'
  [[ ! -e "$manifest_file" || ( -f "$manifest_file" && ! -L "$manifest_file" ) ]] || die 'local ACK manifest must be a regular non-symlink file'
fi
write_curl_cfg() { local input=$1 output=$2; { printf 'header = "Authorization: Bearer '; tr -d '\r\n' <"$input"; printf '"\n'; } >"$output"; chmod 0600 "$output"; }
write_curl_cfg "$PT_JUICEFS_E2E_TOKEN_FILE" "$org_cfg"
write_curl_cfg "$PT_JUICEFS_E2E_ADMIN_TOKEN_FILE" "$admin_cfg"
append_ack() {
  (( local_mode )) || return 0
  python3 - "$manifest_file" "$1" <<'PY' || die 'local ACK manifest append failed'
import os, sys
path, record = sys.argv[1:]
fd = os.open(path, os.O_WRONLY | os.O_APPEND | os.O_NOFOLLOW)
try:
    data = (record + "\n").encode()
    while data:
        data = data[os.write(fd, data):]
    os.fsync(fd)
finally:
    os.close(fd)
PY
}
if (( local_mode )); then
  [[ ! -e "$manifest_file" ]] || die 'local ACK manifest already exists; refusing to overwrite prior evidence'
  python3 - "$manifest_file" <<'PY' || die 'local ACK manifest could not be created atomically'
import os, sys
fd = os.open(sys.argv[1], os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
os.close(fd)
parent = os.open(os.path.dirname(sys.argv[1]) or '.', os.O_RDONLY)
try:
    os.fsync(parent)
finally:
    os.close(parent)
PY
  append_ack "$(jq -cn --arg task "$PT_JUICEFS_E2E_TASK_ID" --arg api "$api_base" '{schema:1,event:"started",task_id:$task,api:$api}')"
fi
org_request() { curl --config "$org_cfg" --fail --silent --show-error --connect-timeout 10 --max-time 90 "$@"; }
admin_request() { curl --config "$admin_cfg" --fail --silent --show-error --connect-timeout 10 --max-time 90 "$@"; }
now_ms() { python3 -c 'import time; print(time.time_ns() // 1_000_000)'; }
timed() { local name=$1 start; shift; start=$(now_ms); "$@"; printf '%s\t%s\t%s\n' "$name" "$start" "$(now_ms)" >>"$timings"; }

volume_id= target_volume_id= snapshot_id= project_id= git_workspace_a= git_workspace_b=
sandbox_a= sandbox_b= sandbox_a_ro= sandbox_ro=
flags_before= override_before=
checkpoint_attachments='[]'
checkpoint_writer_a_started=0
checkpoint_writer_b_started=0
billing_evidence_samples_before=0
cleanup_failures=()
operation_id_from() {
  local response=$1 id
  id=$(jq -er '.operation_id // .operation.operation_id // .operation.id // (if (.kind? and .id?) then .id else empty end)' <<<"$response") || return 1
  append_ack "$(jq -cn --arg id "$id" '{event:"operation_admitted",operation_id:$id}')"
  printf '%s\n' "$id"
}
operation_wait_failure=''
wait_operation_result() {
  local id=$1 deadline state operation resolution manual
  deadline=$(( $(date +%s) + 180 ))
  while [[ $(date +%s) -lt $deadline ]]; do
    if ! operation=$(org_request "$api_base/v1/volume-operations/$id?wait_ms=1000"); then
      operation_wait_failure="JuiceFS operation $id could not be read"
      return 1
    fi
    state=$(jq -r '.state // empty' <<<"$operation")
    manual=$(jq -r '.manual_required // false' <<<"$operation")
    case "$state" in
      succeeded) printf '%s\n' "$operation"; return 0 ;;
      manual_required|uncertain)
        if [[ "$state" != manual_required && "$manual" != true ]]; then sleep 1; continue; fi
        resolution=$(jq -r '.manual_resolution // .resolution // "operator_resolution"' <<<"$operation")
        operation_wait_failure="JuiceFS operation $id requires manual resolution ($resolution)"
        return 1
        ;;
      failed|cancelled)
        operation_wait_failure="JuiceFS operation $id ended $state"
        return 1
        ;;
    esac
  done
  operation_wait_failure="JuiceFS operation $id timed out after 180 seconds"
  return 1
}
wait_operation() {
  local id=$1
  wait_operation_result "$id" || die "$operation_wait_failure"
  printf '%s\n' "$id" >>"$operation_ids_file"
  append_ack "$(jq -cn --arg id "$id" '{event:"operation_succeeded",operation_id:$id}')"
}
wait_billing_evidence() {
  # Admin exposes only fleet-safe aggregate counters.  The operation-id replay
  # check below binds this fixture's sample without projecting an org/path or
  # a raw storage coordinate into the browser/API response.
  local prior=$1 deadline current samples
  [[ "$prior" =~ ^[0-9]+$ ]] || die 'billing evidence baseline was not numeric'
  deadline=$(( $(date +%s) + 180 ))
  while [[ $(date +%s) -lt $deadline ]]; do
    current=$(admin_request "$api_base/internal/admin/juicefs.json") || die 'billing evidence admin projection could not be read'
    samples=$(jq -r '.summary.billing_evidence_samples // -1' <<<"$current")
    if [[ "$samples" =~ ^[0-9]+$ ]] && (( samples > prior )) \
      && jq -e '.flags.juicefs_billing_evidence_enabled == true and (.summary.billing_evidence_last_observed_at | type) == "string"' <<<"$current" >/dev/null; then
      return 0
    fi
    sleep 1
  done
  die 'verified JuiceFS usage did not emit fresh observe-only billing evidence'
}
detach_fixture() {
  local volume=$1 sandbox=$2 mount=$3 key=$4 response op
  [[ -n "$volume" && -n "$sandbox" ]] || return 0
  response=$(org_request -X POST -H 'Content-Type: application/json' -H "Idempotency-Key: $key" --data "$(jq -cn --arg sandbox "$sandbox" --arg mount "$mount" '{sandbox_id:$sandbox,mount_path:$mount}')" "$api_base/v1/volumes/$volume/detach") || return 1
  op=$(jq -r '.operation_id // .id // empty' <<<"$response")
  [[ -n "$op" ]] || return 1
  wait_operation_result "$op" >/dev/null
}
delete_workspace() {
  local workspace=$1 key=$2 response op
  [[ -n "$workspace" ]] || return 0
  # This dedicated acceptance fixture must be physically purged before its
  # volume can be deleted.  The product default is intentionally retained for
  # 30 days, so never rely on the default here.
  response=$(org_request -X DELETE -H 'Content-Type: application/json' -H "Idempotency-Key: $key" --data '{"retention_days":0}' "$api_base/v1/git-workspaces/$workspace") || return 1
  op=$(jq -r '.operation.id // .operation.operation_id // .operation_id // .id // empty' <<<"$response")
  [[ -n "$op" ]] || return 1
  wait_operation_result "$op" >/dev/null
  wait_workspace_absent "$workspace"
}
wait_workspace_absent() {
  local workspace=$1 deadline response status
  deadline=$(( $(date +%s) + 180 ))
  while [[ $(date +%s) -lt $deadline ]]; do
    response=$(curl --config "$org_cfg" --silent --show-error --connect-timeout 10 --max-time 90 --output /dev/null --write-out '%{http_code}' "$api_base/v1/git-workspaces/$workspace") || return 1
    [[ "$response" == 404 ]] && return 0
    [[ "$response" == 200 || "$response" == 202 || "$response" == 409 || "$response" == 503 ]] || return 1
    sleep 1
  done
  return 1
}
delete_git_project() {
  local project=$1 key=$2 response op
  [[ -n "$project" ]] || return 0
  response=$(org_request -X DELETE -H 'Content-Type: application/json' -H "Idempotency-Key: $key" --data '{}' "$api_base/v1/git-projects/$project") || return 1
  op=$(jq -r '.operation.id // .operation.operation_id // .operation_id // .id // empty' <<<"$response")
  [[ -n "$op" ]] || return 1
  wait_operation_result "$op" >/dev/null
  wait_git_project_absent "$project"
}
wait_git_project_absent() {
  local project=$1 deadline projects
  deadline=$(( $(date +%s) + 180 ))
  while [[ $(date +%s) -lt $deadline ]]; do
    projects=$(org_request "$api_base/v1/git-projects") || return 1
    jq -e --arg project "$project" 'all(.[]; .id != $project)' <<<"$projects" >/dev/null && return 0
    sleep 1
  done
  return 1
}
delete_volume() {
  local volume=$1 key=$2 response op
  [[ -n "$volume" ]] || return 0
  response=$(org_request -X DELETE -H "Idempotency-Key: $key" "$api_base/v1/volumes/$volume") || return 1
  op=$(jq -r '.operation_id // .id // empty' <<<"$response")
  [[ -n "$op" ]] || return 1
  wait_operation_result "$op" >/dev/null
}
delete_snapshot() {
  local volume=$1 snapshot=$2 key=$3 response op
  [[ -n "$volume" && -n "$snapshot" ]] || return 0
  response=$(org_request -X DELETE -H "Idempotency-Key: $key" "$api_base/v1/volumes/$volume/snapshots/$snapshot") || return 1
  op=$(jq -r '.operation_id // .id // empty' <<<"$response")
  [[ -n "$op" ]] || return 1
  wait_operation_result "$op" >/dev/null
}
delete_sandbox() {
  local sandbox=$1 response
  [[ -n "$sandbox" ]] || return 0
  response=$(org_request -X DELETE "$api_base/v1/sandboxes/$sandbox") || return 1
  jq -e --arg sandbox "$sandbox" '.id == $sandbox and .state == "stopping"' <<<"$response" >/dev/null || return 1
  wait_sandbox_delete_completion "$sandbox"
}
wait_sandbox_delete_completion() {
  # DELETE /sandboxes only durably enqueues sandbox.delete.  A tombstoned GET
  # becomes 404 before host teardown, so cleanup may pass only after the exact
  # host-backed command itself reports done as well. The admin list redacts
  # command payload/result; this observes IDs, operation kind and status only.
  local sandbox=$1 deadline commands public_status
  deadline=$(( $(date +%s) + 240 ))
  while [[ $(date +%s) -lt $deadline ]]; do
    commands=$(admin_request "$api_base/internal/admin/commands.json?status=done&q=$sandbox") || return 1
    if jq -e --arg sandbox "$sandbox" '
      .rows[]? | select(.op == "sandbox.delete" and (.sandboxId // .sandbox_id) == $sandbox and .status == "done")
    ' <<<"$commands" >/dev/null; then
      public_status=$(curl --config "$org_cfg" --silent --show-error --connect-timeout 10 --max-time 90 --output /dev/null --write-out '%{http_code}' "$api_base/v1/sandboxes/$sandbox") || return 1
      [[ "$public_status" == 404 ]] && return 0
    fi
    sleep 1
  done
  return 1
}
cleanup_try() {
  local label=$1
  shift
  if ! "$@"; then
    cleanup_failures+=("$label")
  fi
}
restore() {
  local rc=$?
  trap - EXIT HUP INT TERM
  set +e
  # Reverse dependencies and touch only IDs generated in this invocation.
  (( checkpoint_writer_b_started == 0 )) || cleanup_try checkpoint_writer_b stop_checkpoint_writer "$sandbox_b" /mnt/juicefs-rw-b b
  (( checkpoint_writer_a_started == 0 )) || cleanup_try checkpoint_writer_a stop_checkpoint_writer "$sandbox_a" /mnt/juicefs-rw-a a
  cleanup_try git_workspace_b delete_workspace "$git_workspace_b" 'cleanup-git-b'
  cleanup_try git_workspace_a delete_workspace "$git_workspace_a" 'cleanup-git-a'
  cleanup_try git_project delete_git_project "$project_id" 'cleanup-git-project'
  cleanup_try restore_attachment detach_fixture "$target_volume_id" "$sandbox_a" /mnt/juicefs-restore cleanup-restore-detach
  cleanup_try reader_attachment detach_fixture "$volume_id" "$sandbox_ro" /mnt/juicefs-ro cleanup-ro-detach
  cleanup_try reader_a_attachment detach_fixture "$volume_id" "$sandbox_a_ro" /mnt/juicefs-ro-a cleanup-ro-a-detach
  cleanup_try writer_b_attachment detach_fixture "$volume_id" "$sandbox_b" /mnt/juicefs-rw-b cleanup-b-detach
  cleanup_try writer_a_attachment detach_fixture "$volume_id" "$sandbox_a" /mnt/juicefs-rw-a cleanup-a-detach
  cleanup_try snapshot delete_snapshot "$volume_id" "$snapshot_id" cleanup-snapshot
  cleanup_try sandbox_reader delete_sandbox "$sandbox_ro"
  cleanup_try sandbox_reader_a delete_sandbox "$sandbox_a_ro"
  cleanup_try sandbox_b delete_sandbox "$sandbox_b"
  cleanup_try sandbox_a delete_sandbox "$sandbox_a"
  cleanup_try target_volume delete_volume "$target_volume_id" cleanup-target-delete
  cleanup_try source_volume delete_volume "$volume_id" cleanup-source-delete
  [[ -z "$flags_before" ]] || cleanup_try flags_restore admin_request -X PUT -H 'Content-Type: application/json' --data "$flags_before" "$api_base/internal/admin/juicefs/flags"
  [[ -z "$override_before" ]] || cleanup_try org_override_restore admin_request -X PUT -H 'Content-Type: application/json' --data "$override_before" "$api_base/internal/admin/juicefs/orgs/$PT_JUICEFS_E2E_ORG_ID"
  # The phase labels and epoch milliseconds are deliberately non-secret. Emit
  # them before deleting the 0700 work directory so CI/operator logs preserve
  # bounded timing evidence without retaining credentials or storage paths.
  if [[ -s "$timings" ]]; then
    printf 'Development JuiceFS timing evidence (phase\tstart_ms\tend_ms):\n' >&2
    cat "$timings" >&2
  fi
  if (( ${#cleanup_failures[@]} )); then
    printf 'Development JuiceFS cleanup verdict: FAILED (%s)\n' "$(IFS=,; echo "${cleanup_failures[*]}")" >&2
  else
    printf 'Development JuiceFS cleanup verdict: PASS\n' >&2
  fi
  if (( local_mode )); then
    # The manifest is an external, operator-retained acknowledgement. It is
    # deliberately written even on a failed run and explicitly records that
    # outage injection is not covered by this runner.
    operation_json=$(jq -Rsc 'split("\n") | map(select(length > 0))' "$operation_ids_file" 2>/dev/null || printf '[]')
    append_ack "$(jq -cn --arg task "${PT_JUICEFS_E2E_TASK_ID:-}" --arg api "$api_base" \
      --arg host_a "${PT_JUICEFS_E2E_HOST_A_ID:-}" --arg host_b "${PT_JUICEFS_E2E_HOST_B_ID:-}" \
      --arg sandbox_a "${sandbox_a:-}" --arg sandbox_a_reader "${sandbox_a_ro:-}" \
      --arg sandbox_b "${sandbox_b:-}" --arg sandbox_b_reader "${sandbox_ro:-}" \
      --arg volume "${volume_id:-}" --arg snapshot "${snapshot_id:-}" \
      --arg sha_a "${sha_a:-}" --arg sha_ra "${sha_reader_a:-}" --arg sha_b "${sha_b:-}" --arg sha_rb "${sha_reader_b:-}" --arg verdict "$([[ $rc -eq 0 && ${#cleanup_failures[@]} -eq 0 ]] && printf pass || printf incomplete)" \
      --argjson operation_ids "$operation_json" \
      '{schema:1,event:"finished",task_id:$task,api:$api,hosts:[$host_a,$host_b],guests:{writer_a:$sandbox_a,reader_a:$sandbox_a_reader,writer_b:$sandbox_b,reader_b:$sandbox_b_reader},volume_id:$volume,snapshot_id:$snapshot,acknowledged_checksums:{writer_a:$sha_a,reader_a:$sha_ra,writer_b:$sha_b,reader_b:$sha_rb},operation_ids:$operation_ids,ordering:["concurrent-rw","checkpoint","stop-start","pause-resume","detach","sandbox-delete","volume-delete"],fault_injection:{status:"not_run",limitation:"No controlled PostgreSQL or S3 outage driver is provided; this manifest must not be treated as outage acceptance evidence."},verdict:$verdict}'
    )"
  fi
  rm -rf -- "$work"
  if (( rc != 0 )); then
    printf 'Development JuiceFS primary verdict: FAILED before cleanup (exit %s)\n' "$rc" >&2
    exit "$rc"
  fi
  if (( ${#cleanup_failures[@]} )); then
    printf 'Development JuiceFS primary verdict: PASS; cleanup verdict is a separate hard failure\n' >&2
    exit 70
  fi
  exit 0
}
trap restore EXIT HUP INT TERM

wait_sandbox() {
  local id=$1 expected_host=$2 deadline row
  deadline=$(( $(date +%s) + 240 ))
  while [[ $(date +%s) -lt $deadline ]]; do
    row=$(org_request "$api_base/v1/sandboxes/$id")
    jq -e --arg host "$expected_host" '(.host_id // .hostId) == $host' <<<"$row" >/dev/null || die "fixture sandbox $id was not placed on its required host"
    [[ "$(jq -r '.state // empty' <<<"$row")" == running ]] && return 0
    sleep 1
  done
  die "fixture sandbox $id did not reach running"
}
wait_sandbox_state() {
  local id=$1 expected=$2 deadline row
  deadline=$(( $(date +%s) + 240 ))
  while [[ $(date +%s) -lt $deadline ]]; do
    row=$(org_request "$api_base/v1/sandboxes/$id")
    [[ "$(jq -r '.state // empty' <<<"$row")" == "$expected" ]] && return 0
    sleep 1
  done
  die "sandbox $id did not reach expected state $expected"
}
command_snapshot() {
  # The admin command projection deliberately omits payload/result. Snapshot
  # only the immutable public command identity before an action; a later
  # snapshot is then the only safe way to bind this invocation to its command.
  local sandbox=$1 host=$2 op=$3 commands
  commands=$(admin_request "$api_base/internal/admin/commands.json?q=$sandbox&limit=500") || die "could not read command snapshot for $sandbox"
  jq -cer --arg sandbox "$sandbox" --arg host "$host" --arg op "$op" '
    if (.rows | type) != "array" then error("admin command projection omitted rows") else
      [ .rows[]?
        | select(.sandboxId == $sandbox and .hostId == $host and .op == $op)
        | if ((.id | type) == "string" and (.id | length) > 0
              and (.status | type) == "string" and (.status | length) > 0
              and (.createdAt | type) == "string" and (.createdAt | length) > 0)
          then .id
          else error("matching command omitted its public identity")
          end
      ]
    end
  ' <<<"$commands" || die "command snapshot for $sandbox was malformed"
}
capture_new_command() {
  # A response to stop/start has no command id. Never infer one from a sandbox
  # state or a most-recent row: require exactly one new matching public row.
  local sandbox=$1 host=$2 op=$3 before=$4 deadline commands id
  deadline=$(( $(date +%s) + 60 ))
  while [[ $(date +%s) -lt $deadline ]]; do
    commands=$(admin_request "$api_base/internal/admin/commands.json?q=$sandbox&limit=500") || die "could not read command receipt for $sandbox"
    if ! id=$(jq -cer --argjson before "$before" --arg sandbox "$sandbox" --arg host "$host" --arg op "$op" '
      if (.rows | type) != "array" then error("admin command projection omitted rows") else
        [ .rows[]?
          | select(.sandboxId == $sandbox and .hostId == $host and .op == $op)
          | if ((.id | type) == "string" and (.id | length) > 0
                and (.status | type) == "string" and (.status | length) > 0
                and (.createdAt | type) == "string" and (.createdAt | length) > 0)
            then .
            else error("matching command omitted its public identity")
            end
        ] as $rows
        | [ $rows[] | select(.id as $id | ($before | index($id) | not)) ]
        | if length == 0 then ""
          elif length == 1 then .[0].id
          else error("ambiguous new matching commands")
          end
      end
    ' <<<"$commands"); then
      die "command receipt for $sandbox was malformed or ambiguous"
    fi
    [[ -n "$id" ]] && { printf '%s\n' "$id"; return 0; }
    sleep 1
  done
  die "no new $op command receipt appeared for $sandbox"
}
wait_exact_command_done() {
  local sandbox=$1 host=$2 op=$3 id=$4 deadline commands status
  deadline=$(( $(date +%s) + 240 ))
  while [[ $(date +%s) -lt $deadline ]]; do
    commands=$(admin_request "$api_base/internal/admin/commands.json?q=$sandbox&limit=500") || die "could not read command completion for $sandbox"
    status=$(jq -er --arg sandbox "$sandbox" --arg host "$host" --arg op "$op" --arg id "$id" '
      if (.rows | type) != "array" then error("admin command projection omitted rows") else
        [ .rows[]?
          | select(.id == $id and .sandboxId == $sandbox and .hostId == $host and .op == $op)
          | if ((.status | type) == "string" and (.status | length) > 0
                and (.createdAt | type) == "string" and (.createdAt | length) > 0)
            then .status
            else error("exact command omitted its public completion identity")
            end
        ]
        | if length == 1 then .[0]
          elif length == 0 then ""
          else error("duplicate exact command ids")
          end
      end
    ' <<<"$commands") || die "command completion for $sandbox was malformed"
    case "$status" in
      done) return 0 ;;
      failed) die "$op command $id failed for $sandbox" ;;
      '') sleep 1 ;;
      *) sleep 1 ;;
    esac
  done
  die "$op command $id did not reach done for $sandbox"
}
wait_canonical_host_roll_workflow() {
  local host=$1 correlation=$2 expected_sha=$3 deadline response state status conclusion head started
  deadline=$(( $(date +%s) + 900 ))
  while [[ $(date +%s) -lt $deadline ]]; do
    if ! response=$(admin_request "$api_base/v1/admin/hosts/$host/rolls/$correlation"); then
      die "canonical Development host roll receipt could not be read for $host"
    fi
    state=$(jq -r '.state // empty' <<<"$response")
    if [[ "$state" == dispatching ]]; then sleep 2; continue; fi
    [[ "$state" == tracked ]] || die "canonical Development host roll returned an invalid tracking state for $host"
    status=$(jq -r '.workflow_run.status // empty' <<<"$response")
    conclusion=$(jq -r '.workflow_run.conclusion // empty' <<<"$response")
    head=$(jq -r '.workflow_run.head_sha // empty' <<<"$response")
    case "$status" in
      queued|in_progress|waiting|requested) sleep 2; continue ;;
      completed)
        [[ "$conclusion" == success ]] || die "canonical Development host roll workflow did not conclude successfully for $host"
        [[ "$head" == "$expected_sha" ]] || die "canonical Development host roll workflow SHA differs from the required exact CP SHA for $host"
        jq -e '.workflow_run.id | numbers and . > 0' <<<"$response" >/dev/null || die "canonical Development host roll omitted its exact workflow run ID"
        started=$(jq -er '.workflow_run.run_started_at_ms | numbers and . > 0' <<<"$response") || die "canonical Development host roll omitted its workflow start generation"
        printf '%s\n' "$response"
        return 0
        ;;
      *) die "canonical Development host roll workflow returned an invalid status for $host" ;;
    esac
  done
  die "canonical Development host roll workflow timed out for $host"
}
iso_to_ms() {
  python3 - "$1" <<'PY'
import datetime, sys
try:
    value = datetime.datetime.fromisoformat(sys.argv[1].replace('Z', '+00:00'))
    print(int(value.timestamp() * 1000))
except Exception:
    raise SystemExit(1)
PY
}
wait_canonical_host_roll() {
  local host=$1 expected_sha=$2 expected_fp=$3 prior_heartbeat=$4 prior_generation=$5 workflow_started_ms=$6 deadline rows generation registered registered_ms
  deadline=$(( $(date +%s) + 900 ))
  while [[ $(date +%s) -lt $deadline ]]; do
    rows=$(admin_request "$api_base/internal/admin/hosts.json")
    generation=$(jq -r --arg host "$host" '.[] | select(.id == $host) | (.metadata.agentInstanceId // empty)' <<<"$rows")
    registered=$(jq -r --arg host "$host" '.[] | select(.id == $host) | (.metadata.agentInstanceRegisteredAt // empty)' <<<"$rows")
    registered_ms=$(iso_to_ms "$registered" 2>/dev/null || true)
    if jq -e --arg host "$host" --arg sha "$expected_sha" --arg fp "$expected_fp" --arg prior "$prior_heartbeat" --arg prior_generation "$prior_generation" --arg generation "$generation" '
      .[] | select(
        .id == $host and .state == "ready" and .agentVersion == $sha and
        .juicefsConfigFingerprint == $fp and
        ((.lastHeartbeat // .last_heartbeat // "") != $prior) and
        $generation != "" and $generation != $prior_generation
      )
    ' <<<"$rows" >/dev/null && [[ "$registered_ms" =~ ^[0-9]+$ ]] && (( registered_ms >= workflow_started_ms )); then
      return 0
    fi
    sleep 2
  done
  die "canonical Development host roll did not produce a post-workflow host-agent restart generation with the required SHA/fingerprint"
}
guest_exec() {
  local sandbox=$1 script=$2 response code stdout
  response=$(guest_exec_response "$sandbox" "$script")
  code=$(jq -r '.result.exit_code // .result.exitCode // .exit_code // .exitCode // empty' <<<"$response")
  [[ "$code" =~ ^[0-9]+$ ]] || die "guest response omitted a numeric exit code on generated fixture $sandbox"
  [[ "$code" == 0 ]] || die "guest command failed on generated fixture $sandbox"
  stdout=$(jq -r '.result.stdout // .stdout // empty' <<<"$response")
  printf '%s\n' "$stdout"
}
guest_exec_response() {
  local sandbox=$1 script=$2 body
  body=$(jq -cn --arg script "$script" '{cmd:["sh","-lc",$script],timeout_ms:30000}')
  org_request -X POST -H 'Content-Type: application/json' --data "$body" "$api_base/v1/sandboxes/$sandbox/exec"
}
guest_exec_expect_errno() {
  local sandbox=$1 pattern=$2 script=$3 response code diagnostic
  response=$(guest_exec_response "$sandbox" "$script")
  code=$(jq -r '.result.exit_code // .result.exitCode // .exit_code // .exitCode // empty' <<<"$response")
  [[ "$code" =~ ^[0-9]+$ ]] || die "guest response omitted a numeric exit code on generated fixture $sandbox"
  [[ "$code" != 0 ]] || die "guest command unexpectedly succeeded on generated fixture $sandbox"
  diagnostic=$(jq -r '(.result.stdout // .stdout // "") + "\n" + (.result.stderr // .stderr // "")' <<<"$response")
  [[ "$diagnostic" =~ errno:($pattern) ]] || die "guest command did not report expected errno on generated fixture $sandbox"
}
attach_and_wait() {
  local volume=$1 sandbox=$2 mount=$3 mode=$4 key=$5 subpath=${6:-} body response op
  body=$(jq -cn --arg sandbox "$sandbox" --arg mount "$mount" --arg mode "$mode" --arg subpath "$subpath" '{sandbox_id:$sandbox,mount_path:$mount,subpath:$subpath,mode:$mode}')
  response=$(timed "attach_${mode}" org_request -X POST -H 'Content-Type: application/json' -H "Idempotency-Key: $key" --data "$body" "$api_base/v1/volumes/$volume/attach")
  op=$(operation_id_from "$response")
  wait_operation "$op" >/dev/null
}
checkpoint_attachment_identity() {
  local volume=$1 attachments
  attachments=$(timed checkpoint_attachment_read org_request "$api_base/v1/volumes/$volume/attachments")
  jq -ce '
    [ .[] | select(.mode == "rw" and .state == "attached")
      | {id, sandbox_id, mount_path, mode, attach_epoch} ]
    | if length == 2 and all(.[]; (.id | type) == "string" and (.attach_epoch | type) == "number" and .attach_epoch >= 1) then . else error("missing exact checkpoint attachment identity") end
  ' <<<"$attachments"
}
assert_checkpoint_attachments_recovered() {
  # Checkpoint quiesce preserves the existing guest mount/device and exact
  # attachment authority. The verifier must therefore prove that those exact
  # IDs, epochs, mount paths and modes remain attached after clone+resume; a
  # detach/reattach would both hide a failed barrier and reintroduce the guest
  # rootfs fallback write window that quiesce is designed to prevent.
  local volume=$1 expected=$2 attachments
  attachments=$(timed checkpoint_reattach_read org_request "$api_base/v1/volumes/$volume/attachments")
  jq -e --argjson expected "$expected" '
    ([ .[] | select(.state == "attached") | {id, sandbox_id, mount_path, mode, attach_epoch} | select(.id as $id | $expected | any(.id == $id)) ] | sort_by(.id))
    == ($expected | sort_by(.id))
  ' <<<"$attachments" >/dev/null || die 'checkpoint did not preserve the exact attached export identity through quiesce and resume'
}
start_checkpoint_writer() {
  # Keep a real guest writer active across the checkpoint rather than proving
  # only a finite pre-written file. The worker publishes immutable numbered
  # entries before acknowledging a CP-requested cut, so the fork can be proven
  # to contain a complete, quiesced prefix while the original later resumes.
  local sandbox=$1 mount=$2 label=$3 script
  [[ "$label" =~ ^[ab]$ ]] || die 'invalid checkpoint writer label'
  script=$(cat <<EOF
set -eu
root='$mount/checkpoint-stream-$label'
rm -rf "\$root"
mkdir -p "\$root"
: > "\$root/entries.log"
cat > "\$root/worker.sh" <<'WORKER'
#!/bin/sh
set -eu
root='$mount/checkpoint-stream-$label'
label='$label'
i=0
while [ ! -e "\$root/stop" ]; do
  i=\$((i + 1))
  printf 'writer=%s seq=%s\\n' "\$label" "\$i" >> "\$root/entries.log"
  printf '%s\\n' "\$i" > "\$root/progress"
  if [ -e "\$root/cut-request" ]; then
    printf '%s\\n' "\$i" > "\$root/cut-ack"
    rm -f "\$root/cut-request"
  fi
  sleep 0.05
done
WORKER
nohup sh "\$root/worker.sh" </dev/null > /dev/null 2>&1 &
printf '%s\\n' "\$!" > "\$root/pid"
deadline=\$(( \$(date +%s) + 10 ))
while [ ! -s "\$root/progress" ] && [ \$(date +%s) -lt \$deadline ]; do sleep 1; done
test -s "\$root/progress"
EOF
)
  guest_exec "$sandbox" "$script" >/dev/null
}
checkpoint_writer_cut() {
  local sandbox=$1 mount=$2 label=$3 cut
  cut=$(guest_exec "$sandbox" "set -eu; root='$mount/checkpoint-stream-$label'; : > \"\$root/cut-request\"; deadline=\$(( \$(date +%s) + 20 )); while [ ! -s \"\$root/cut-ack\" ] && [ \$(date +%s) -lt \$deadline ]; do sleep 1; done; test -s \"\$root/cut-ack\"; cat \"\$root/cut-ack\"")
  [[ "$cut" =~ ^[1-9][0-9]*$ ]] || die 'checkpoint writer did not acknowledge a positive sequence cutoff'
  printf '%s\n' "$cut"
}
assert_checkpoint_writer_prefix() {
  local sandbox=$1 mount=$2 label=$3 cutoff=$4
  [[ "$cutoff" =~ ^[1-9][0-9]*$ ]] || die 'invalid checkpoint writer cutoff'
  guest_exec "$sandbox" "set -eu; root='$mount/checkpoint-stream-$label'; ack=\$(cat \"\$root/cut-ack\"); case \$ack in ''|*[!0-9]*) exit 1;; esac; test \"\$ack\" -ge '$cutoff'; python3 -c 'import pathlib,sys; p=pathlib.Path(sys.argv[1]).read_bytes(); n=int(sys.argv[2]); label=sys.argv[3]; lines=p.splitlines(keepends=True); raise SystemExit(0 if len(lines) >= n and all(lines[i] == f\"{label}{i+1}\\n\".encode() for i in range(n)) else 1)' \"\$root/entries.log\" \"\$ack\" 'writer=$label seq='" >/dev/null || die "checkpoint fork is not a complete acknowledged writer-$label prefix"
}
checkpoint_writer_live_progress() {
  local sandbox=$1 mount=$2 label=$3 cutoff=$4 progress
  progress=$(guest_exec "$sandbox" "set -eu; root='$mount/checkpoint-stream-$label'; pid=\$(cat \"\$root/pid\"); case \$pid in ''|*[!0-9]*) exit 1;; esac; kill -0 \"\$pid\"; now=\$(cat \"\$root/progress\"); case \$now in ''|*[!0-9]*) exit 1;; esac; test \"\$now\" -ge '$cutoff'; printf '%s\\n' \"\$now\"")
  [[ "$progress" =~ ^[1-9][0-9]*$ ]] || die "original writer-$label was not live after checkpoint reattach"
  printf '%s\n' "$progress"
}
assert_checkpoint_writer_resumed() {
  # The baseline is read only after the exact original attachment IDs/epochs
  # are back. Requiring a later increment and a live worker PID prevents a
  # stale pre-detach progress file from passing the recovery proof.
  local sandbox=$1 mount=$2 label=$3 post_recovery_progress=$4
  guest_exec "$sandbox" "set -eu; root='$mount/checkpoint-stream-$label'; pid=\$(cat \"\$root/pid\"); case \$pid in ''|*[!0-9]*) exit 1;; esac; deadline=\$(( \$(date +%s) + 30 )); while [ \$(date +%s) -lt \$deadline ]; do kill -0 \"\$pid\" || exit 1; now=\$(cat \"\$root/progress\" 2>/dev/null || true); case \$now in ''|*[!0-9]*) ;; *) test \"\$now\" -gt '$post_recovery_progress' && exit 0;; esac; sleep 1; done; exit 1" >/dev/null || die "original writer-$label did not make a post-recovery progress increment"
}
stop_checkpoint_writer() {
  local sandbox=$1 mount=$2 label=$3
  [[ -n "$sandbox" ]] || return 0
  guest_exec "$sandbox" "set -eu; root='$mount/checkpoint-stream-$label'; [ -e \"\$root/pid\" ] || exit 0; : > \"\$root/stop\"; pid=\$(cat \"\$root/pid\"); case \$pid in ''|*[!0-9]*) exit 1;; esac; deadline=\$(( \$(date +%s) + 10 )); while kill -0 \"\$pid\" 2>/dev/null && [ \$(date +%s) -lt \$deadline ]; do sleep 1; done; if kill -0 \"\$pid\" 2>/dev/null; then kill \"\$pid\"; exit 1; fi" >/dev/null
}
git_read_eventually() {
  # Git read endpoints may return a 202 command receipt. It is not content and
  # its host-internal command id is intentionally neither printed nor used as
  # a client operation id. Re-read the same public endpoint for a bounded
  # period until a 200 content projection arrives.
  local workspace=$1 mode=$2 label=$3 deadline response body status start
  start=$(now_ms); deadline=$(( $(date +%s) + 60 ))
  while [[ $(date +%s) -lt $deadline ]]; do
    # Do not use org_request (--fail) here: a Git worktree can be temporarily
    # unavailable while its exact host operation is recovering, and 503 is a
    # bounded retryable read state rather than a content response or success.
    response=$(curl --config "$org_cfg" --silent --show-error --connect-timeout 10 --max-time 90 --write-out $'\n%{http_code}' "$api_base/v1/git-workspaces/$workspace/$mode") || die "Git $mode transport request failed"
    status=${response##*$'\n'}
    body=${response%$'\n'*}
    if [[ "$status" == 503 ]]; then
      sleep 1
      continue
    fi
    [[ "$status" == 200 || "$status" == 202 ]] || die "Git $mode returned unexpected HTTP status $status"
    if [[ "$status" == 200 ]] && jq -e --arg mode "$mode" '(.[$mode] | type) == "string"' <<<"$body" >/dev/null; then
      printf '%s\t%s\t%s\n' "$label" "$start" "$(now_ms)" >>"$timings"
      printf '%s\n' "$body"
      return 0
    fi
    [[ "$status" == 202 ]] && jq -e '(.error | type) == "string"' <<<"$body" >/dev/null || die "Git $mode returned neither content nor a pending receipt"
    sleep 1
  done
  die "Git $mode did not return content within 60 seconds"
}
require_sha() { [[ "$1" =~ ^[0-9a-f]{64}$ ]] || die 'guest checksum was not a SHA-256'; }

# The health endpoint is intentionally only a liveness projection. Exact code
# identity belongs to the root manifest: sourceVersion is canonical git:<40>,
# while host-agent heartbeats use canonical git:<12> agentVersion values.
health=$(curl --fail --silent --show-error --connect-timeout 10 --max-time 30 "$api_base/health")
[[ "$(jq -r '.status // empty' <<<"$health")" == ok ]] || die 'Development CP health did not report status ok'
manifest=$(curl --fail --silent --show-error --connect-timeout 10 --max-time 30 "$api_base/")
[[ "$(jq -r '.sourceVersion // empty' <<<"$manifest")" == "git:$PT_JUICEFS_E2E_EXPECTED_CP_SHA" ]] || die 'Development CP manifest source version differs from the required exact SHA'
admin_hosts=$(admin_request "$api_base/internal/admin/hosts.json")
admin_state=$(admin_request "$api_base/internal/admin/juicefs.json")
[[ "$(jq -r '.bootstrap.filesystem_name // empty' <<<"$admin_state")" == "$PT_JUICEFS_E2E_PREFIX" ]] || die 'operator physical JuiceFS prefix does not match the verified formatted filesystem name'
storage_identity_hash='local-shared-filesystem'
if (( ! local_mode )); then
  storage_identity_hash=$(python3 "$REPO_ROOT/verify/juicefs-development-storage-audit.py" --config "$PT_JUICEFS_E2E_STORAGE_AUDIT_FILE" --project "$PT_JUICEFS_E2E_SCW_PROJECT_ID" --bucket "$PT_JUICEFS_E2E_BUCKET" --prefix "$PT_JUICEFS_E2E_PREFIX" --identity-hash) || die 'root-only storage audit identity could not be derived'
  [[ "$storage_identity_hash" =~ ^[0-9a-f]{64}$ ]] || die 'root-only storage audit identity was malformed'
  [[ "$(jq -r '.bootstrap.storage_identity_hash // empty' <<<"$admin_state")" == "$storage_identity_hash" ]] || die 'root-only storage audit identity does not match the deployed bootstrap'
fi
for pair in "$PT_JUICEFS_E2E_HOST_A_ID:$PT_JUICEFS_E2E_HOST_A_AGENT_SHA:$PT_JUICEFS_E2E_HOST_A_FINGERPRINT" "$PT_JUICEFS_E2E_HOST_B_ID:$PT_JUICEFS_E2E_HOST_B_AGENT_SHA:$PT_JUICEFS_E2E_HOST_B_FINGERPRINT"; do
  IFS=: read -r host expected_sha expected_fp <<<"$pair"
  expected_agent_version="git:${expected_sha:0:12}"
  if (( local_mode )); then
    jq -e --arg host "$host" --arg version "$expected_agent_version" --arg fp "$expected_fp" '.[] | select(.id == $host and .state == "ready" and .agentVersion == $version and .juicefsConfigFingerprint == $fp and (.juicefsVolumeV // 0) >= 1 and (.juicefsSnapshotV // 0) >= 1 and (.juicefsGitV // 0) >= 1)' <<<"$admin_hosts" >/dev/null || die "local host identity/capability precheck failed for $host"
  else
    jq -e --arg host "$host" --arg version "$expected_agent_version" --arg fp "$expected_fp" --arg storage "$storage_identity_hash" '.[] | select(.id == $host and .state == "ready" and .agentVersion == $version and .juicefsConfigFingerprint == $fp and .juicefsStorageIdentityHash == $storage and (.juicefsVolumeV // 0) >= 1 and (.juicefsSnapshotV // 0) >= 1 and (.juicefsGitV // 0) >= 1)' <<<"$admin_hosts" >/dev/null || die "raw host identity/capability/storage precheck failed for $host"
  fi
  jq -e --arg host "$host" '.hosts[] | select(.id == $host and .compatibility == "compatible")' <<<"$admin_state" >/dev/null || die "fresh JuiceFS health projection is not compatible for $host"
done

# This read-only proof occurs before flags or organization grants change.  The
# helper reads its root-only JSON credential file directly, emits no coordinates
# or credentials, and proves the IAM key's preferred-project bucket listing,
# positive JuiceFS-prefix list, and negative sibling-prefix list requests.
if (( ! local_mode )); then
  timed storage_scope_audit python3 "$REPO_ROOT/verify/juicefs-development-storage-audit.py" \
    --config "$PT_JUICEFS_E2E_STORAGE_AUDIT_FILE" \
    --project "$PT_JUICEFS_E2E_SCW_PROJECT_ID" \
    --bucket "$PT_JUICEFS_E2E_BUCKET" \
    --prefix "$PT_JUICEFS_E2E_PREFIX"
fi

# Git proof is required. Do not mutate a different subsystem and call a
# partial run successful when host capability v1 or public routes are absent.
openapi=$(curl --fail --silent --show-error --connect-timeout 10 --max-time 30 "$api_base/openapi.json")
jq -e '.paths["/v1/volumes/{id}/git/workspaces"].post and .paths["/v1/git-workspaces/{id}"].get and .paths["/v1/git-workspaces/{id}"].delete and .paths["/v1/git-workspaces/{id}/status"].get and .paths["/v1/git-workspaces/{id}/diff"].get and .paths["/v1/git-workspaces/{id}/log"].get and .paths["/v1/git-workspaces/{id}/branches"].get and .paths["/v1/git-workspaces/{id}/checkpoints"].get and .paths["/v1/git-workspaces/{id}/restore"].post and .paths["/v1/git-projects/{projectId}"].delete and .paths["/v1/git-projects/{projectId}/merge"].post and .paths["/v1/git-projects/{projectId}/usage/reconcile"].post' <<<"$openapi" >/dev/null || die 'required public JuiceFS Git v1 routes are not advertised; refusing a partial acceptance'
jq -e '.flags.juicefs_git_workspaces_enabled == true' <<<"$admin_state" >/dev/null || die 'JuiceFS Git v1 is not enabled; refusing a partial acceptance'

# Capture exact restorable state before mutation. A missing org override cannot
# be reconstructed exactly, so the runner refuses it rather than guessing.
flags_before=$(jq -c '.flags | {juicefsVolumesEnabled:.juicefs_volumes_enabled,juicefsMultiRwEnabled:.juicefs_multi_rw_enabled,juicefsSnapshotsEnabled:.juicefs_snapshots_enabled,juicefsGitWorkspacesEnabled:.juicefs_git_workspaces_enabled,juicefsBillingEvidenceEnabled:.juicefs_billing_evidence_enabled}' <<<"$admin_state")
billing_evidence_samples_before=$(jq -r '.summary.billing_evidence_samples // 0' <<<"$admin_state")
[[ "$billing_evidence_samples_before" =~ ^[0-9]+$ ]] || die 'billing evidence summary baseline was not numeric'
prior_override=$(jq -ce --arg org "$PT_JUICEFS_E2E_ORG_ID" '.org_overrides[$org]' <<<"$admin_state") || die 'dedicated org must have an existing restorable JuiceFS override'
override_before=$(jq -cn --argjson prior "$prior_override" '{grant:$prior.juicefsVolumes,resetLimits:true,limits:($prior | del(.juicefsVolumes))}')
admin_request -X PUT -H 'Content-Type: application/json' --data '{"juicefsVolumesEnabled":true,"juicefsMultiRwEnabled":true,"juicefsSnapshotsEnabled":true,"juicefsGitWorkspacesEnabled":true,"juicefsBillingEvidenceEnabled":true}' "$api_base/internal/admin/juicefs/flags" >/dev/null
admin_state=$(admin_request "$api_base/internal/admin/juicefs.json")
jq -e '.flags.juicefs_billing_evidence_enabled == true' <<<"$admin_state" >/dev/null || die 'JuiceFS observe-only billing evidence flag did not enable'
admin_request -X PUT -H 'Content-Type: application/json' --data '{"grant":true,"limits":{"juicefsVolumeAllowRwMount":true,"juicefsVolumeMaxCount":4,"juicefsVolumeMaxSizeGiB":2,"juicefsVolumeMaxTotalGiB":8,"juicefsVolumeMaxInodes":16384,"juicefsVolumeMaxSnapshotsPerVolume":4,"juicefsSnapshotMaxTotalGiB":8,"juicefsSnapshotMaxTotalInodes":16384,"juicefsSnapshotRetentionDays":1,"juicefsVolumeMaxMountedPerSandbox":8,"juicefsVolumeMaxRwAttachments":2,"juicefsVolumeCreatePerMinute":10,"juicefsVolumeCreatePerHour":20,"juicefsVolumeSnapshotPerTenMinutes":10,"juicefsVolumeSnapshotPerDay":20,"juicefsGitProjectMaxCount":4,"juicefsGitProjectMaxSizeGiB":2,"juicefsGitProjectMaxTotalGiB":4,"juicefsGitProjectMaxInodes":16384}}' "$api_base/internal/admin/juicefs/orgs/$PT_JUICEFS_E2E_ORG_ID" >/dev/null

if (( local_mode )); then
  run_id="$PT_JUICEFS_E2E_TASK_ID-$(date +%s)-$$"
else
  run_id="juicefs-e2e-$(date +%s)-$$"
fi
# Every external client mutation needs its own stable UUID retry key.  Derive
# the keys once per acceptance invocation so retries from that client converge,
# while a later acceptance run cannot recover an old operation by accident.
client_operation_key() {
  python3 - "$run_id" "$1" <<'PY'
import sys, uuid
print(uuid.uuid5(uuid.NAMESPACE_URL, f"platinum-development-juicefs/{sys.argv[1]}/{sys.argv[2]}"))
PY
}
git_usage_sdk_key=$(client_operation_key sdk-git-usage)
git_usage_python_key=$(client_operation_key python-git-usage)
git_usage_cli_key=$(client_operation_key cli-git-usage)
git_usage_mcp_key=$(client_operation_key mcp-git-usage)
create_sandbox() {
  local template=$1 expected_host=$2 suffix=$3 response id body
  body=$(jq -cn --arg template "$template" --arg name "$run_id-$suffix" '{template:$template,name:$name,cpu:1,ram_mb:512,disk_gb:2,skipWarmPool:true}')
  response=$(timed "sandbox_create_$suffix" org_request -X POST -H 'Content-Type: application/json' -H "Idempotency-Key: $run_id-sandbox-$suffix" --data "$body" "$api_base/v1/sandboxes?wait_for_state=running&wait_timeout_ms=120000")
  id=$(jq -er '.id' <<<"$response")
  wait_sandbox "$id" "$expected_host"
  printf '%s\n' "$id"
}
sandbox_a=$(create_sandbox "$PT_JUICEFS_E2E_TEMPLATE_A" "$PT_JUICEFS_E2E_HOST_A_ID" a)
sandbox_b=$(create_sandbox "$PT_JUICEFS_E2E_TEMPLATE_B" "$PT_JUICEFS_E2E_HOST_B_ID" b)
if (( local_mode )); then
  sandbox_a_ro=$(create_sandbox "$PT_JUICEFS_E2E_TEMPLATE_A" "$PT_JUICEFS_E2E_HOST_A_ID" a-ro)
fi
sandbox_ro=$(create_sandbox "$PT_JUICEFS_E2E_TEMPLATE_B" "$PT_JUICEFS_E2E_HOST_B_ID" ro)

create_body=$(jq -cn --arg name "$run_id" '{name:$name,type:"shared",driver:"juicefs",size_gb:2,inode_quota:128}')
create=$(timed curl_create org_request -X POST -H 'Content-Type: application/json' -H "Idempotency-Key: $run_id-create" --data "$create_body" "$api_base/v1/volumes")
volume_id=$(jq -er '.id' <<<"$create")
wait_operation "$(operation_id_from "$create")" >/dev/null
timed curl_list org_request "$api_base/v1/volumes" | jq -e --arg id "$volume_id" 'map(select(.id == $id and .driver == "juicefs")) | length == 1' >/dev/null

# Client reads target the same endpoint. Mutations stay curl-owned so every
# lifecycle request retains a visible stable Idempotency-Key.
(cd "$REPO_ROOT" && PT_API_URL="$api_base" PT_TOKEN="$(<"$PT_JUICEFS_E2E_TOKEN_FILE")" bun -e 'import { Platinum } from "./packages/sdk-ts/src/index.ts"; await new Platinum().volumes.list()') >/dev/null
(cd "$REPO_ROOT" && PYTHONPATH="$REPO_ROOT/packages/sdk-py" PT_API_URL="$api_base" PT_TOKEN="$(<"$PT_JUICEFS_E2E_TOKEN_FILE")" python3 -c 'from platinum import Platinum; Platinum().volumes.list()') >/dev/null
(cd "$REPO_ROOT" && PT_API_URL="$api_base" PT_TOKEN="$(<"$PT_JUICEFS_E2E_TOKEN_FILE")" bun "$REPO_ROOT/packages/cli/src/main.ts" volume list) >/dev/null
(cd "$REPO_ROOT" && PT_API_URL="$api_base" PT_TOKEN="$(<"$PT_JUICEFS_E2E_TOKEN_FILE")" bun -e '
  import { Platinum } from "./packages/sdk-ts/src/index.ts"; import { buildServer } from "./packages/mcp/src/server.ts";
  import { Client } from "./packages/mcp/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js";
  import { InMemoryTransport } from "./packages/mcp/node_modules/@modelcontextprotocol/sdk/dist/esm/inMemory.js";
  const [ct, st] = InMemoryTransport.createLinkedPair(); const s = buildServer(new Platinum()); await s.connect(st);
  const c = new Client({name:"juicefs-e2e",version:"1"}); await c.connect(ct); const r = await c.callTool({name:"volume_list",arguments:{}});
  if (r.isError) throw new Error("MCP volume_list failed"); await c.close();
') >/dev/null

attach_and_wait "$volume_id" "$sandbox_a" /mnt/juicefs-rw-a rw "$run_id-attach-a"
attach_and_wait "$volume_id" "$sandbox_b" /mnt/juicefs-rw-b rw "$run_id-attach-b"
if (( local_mode )); then
  attach_and_wait "$volume_id" "$sandbox_a_ro" /mnt/juicefs-ro-a ro "$run_id-attach-ro-a"
fi
attach_and_wait "$volume_id" "$sandbox_ro" /mnt/juicefs-ro ro "$run_id-attach-ro"
sha_a=$(guest_exec "$sandbox_a" 'set -eu; printf alpha > /mnt/juicefs-rw-a/a.txt; exec 3</mnt/juicefs-rw-a/a.txt; cat <&3 >/dev/null; sha256sum /mnt/juicefs-rw-a/a.txt | awk "{print \$1}"')
sha_b=$(guest_exec "$sandbox_b" 'set -eu; printf beta > /mnt/juicefs-rw-b/b.txt; exec 3</mnt/juicefs-rw-b/b.txt; cat <&3 >/dev/null; sha256sum /mnt/juicefs-rw-b/b.txt | awk "{print \$1}"')
require_sha "$sha_a"; require_sha "$sha_b"
append_ack "$(jq -cn --arg a "$sha_a" --arg b "$sha_b" '{event:"initial_writer_checksums",writer_a:$a,writer_b:$b}')"
if (( local_mode )); then
  sha_reader_a=$(guest_exec "$sandbox_a_ro" 'sha256sum /mnt/juicefs-ro-a/a.txt | awk "{print \$1}"')
  require_sha "$sha_reader_a"
  [[ "$sha_reader_a" == "$sha_a" ]] || die 'same-host reader A checksum mismatch'
fi
sha_reader_b=$(guest_exec "$sandbox_ro" 'sha256sum /mnt/juicefs-ro/b.txt | awk "{print \$1}"')
require_sha "$sha_reader_b"
[[ "$sha_reader_b" == "$sha_b" ]] || die 'same-host reader B checksum mismatch'
  append_ack "$(jq -cn --arg a "${sha_reader_a:-}" --arg b "$sha_reader_b" '{event:"reader_checksums",evidence_kind:"observed_reader_checksum",reader_a:$a,reader_b:$b,sequence:"initial_observation"}')"
[[ "$(guest_exec "$sandbox_a" 'sha256sum /mnt/juicefs-rw-a/b.txt | awk "{print \$1}"')" == "$sha_b" ]] || die 'cross-host close/reopen checksum mismatch A<-B'
[[ "$(guest_exec "$sandbox_b" 'sha256sum /mnt/juicefs-rw-b/a.txt | awk "{print \$1}"')" == "$sha_a" ]] || die 'cross-host close/reopen checksum mismatch B<-A'
guest_exec "$sandbox_a" 'set -eu; printf rename > /mnt/juicefs-rw-a/rename.staging; mv -f /mnt/juicefs-rw-a/rename.staging /mnt/juicefs-rw-a/rename.final; test ! -e /mnt/juicefs-rw-a/rename.staging; test -s /mnt/juicefs-rw-a/rename.final' >/dev/null

# install_fcntl_probe / try_fcntl: a non-blocking POSIX byte-range lock attempt
# that reports which way it went. All four lock cells need it, and nesting a
# heredoc inside a command substitution is a readability trap, so the probe is
# written into the guest once and then just invoked. LOCK_NB rather than a
# timeout: a lock that is not carried is granted instantly, and one that is
# carried is refused instantly, so there is nothing to wait for.
install_fcntl_probe() {
  guest_exec "$1" 'set -eu; cat > /tmp/pt-try-fcntl.py <<"PY"
import fcntl, sys
handle = open(sys.argv[1], "a+", encoding="utf-8")
try:
    fcntl.lockf(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
except OSError:
    print("blocked")
else:
    print("acquired")
PY
test -s /tmp/pt-try-fcntl.py' >/dev/null || die "could not install the fcntl probe in $1"
}

try_fcntl() {
  guest_exec "$1" "python3 /tmp/pt-try-fcntl.py $2"
}

# Cross-host advisory locking: THE CONTRACT IS THAT THERE IS NONE.
#
# Measured on two hosts, 2026-09-02. Taken directly on the JuiceFS mount,
# flock and fcntl coordinate correctly between hosts: the holder blocks the
# peer (`flock -w 3` exits 1). Taken from inside two sandboxes on those same
# hosts, both acquire immediately -- each sandbox gets its own virtiofsd and
# the export does not carry guest lock operations through to the backing
# filesystem.
#
# So Shared Volumes do NOT provide advisory-lock coordination between
# sandboxes, and this step pins that negative contract deliberately. It must
# NOT be inverted into an exclusion assertion without first making the export
# forward locks -- an assertion that the peer blocks is red on real hardware,
# and an earlier version of this step asserted exactly that.
#
# The holder is daemonised with setsid because guest_exec reaps background
# processes: a holder started with a bare `&` is dead before the peer runs,
# which is how the previous form of this check passed while proving nothing.
# It records its grip in a flag file written from INSIDE the critical section
# so "the holder held it" is evidence rather than an assumption.
#
# Callers who need mutual exclusion must use atomic rename(2) or O_EXCL
# creation, both of which are proven across hosts elsewhere in this run.
guest_exec "$sandbox_a" 'set -eu; rm -f /mnt/juicefs-rw-a/flock.held
setsid sh -c "flock -x /mnt/juicefs-rw-a/flock.lock -c \"touch /mnt/juicefs-rw-a/flock.held; sleep 15\"" </dev/null >/dev/null 2>&1 &
sleep 2; test -e /mnt/juicefs-rw-a/flock.held' >/dev/null \
  || die 'flock fixture never took the lock, so the observation below would be vacuous'
[[ "$(guest_exec "$sandbox_b" 'set -eu
if flock -w 3 -x /mnt/juicefs-rw-b/flock.lock -c true; then echo acquired; else echo blocked; fi')" == acquired ]] \
  || die 'cross-host guest flock now EXCLUDES: the export appears to carry guest locks. That is an improvement — update docs/juicefs-client-parity.md and this step together.'
# The same negative contract for POSIX byte-range locks. flock(2) and
# fcntl(F_SETLK) are different layers and the guest kernel decides each of them
# separately, so proving one says nothing about the other -- and the fcntl
# counter handoff below asserts VISIBILITY, never exclusion, so it would pass
# either way. This is the missing cell: a holder that is proven to hold, and a
# peer on the other host that is expected to be granted anyway.
guest_exec "$sandbox_a" 'set -eu; rm -f /mnt/juicefs-rw-a/fcntl.held
cat > /tmp/hold-fcntl.py <<"PY"
import fcntl, sys, time
handle = open(sys.argv[1], "w+", encoding="utf-8")
fcntl.lockf(handle, fcntl.LOCK_EX)
open(sys.argv[2], "w", encoding="utf-8").close()
time.sleep(15)
PY
setsid python3 /tmp/hold-fcntl.py /mnt/juicefs-rw-a/fcntl.excl.lock /mnt/juicefs-rw-a/fcntl.held </dev/null >/dev/null 2>&1 &
sleep 2; test -e /mnt/juicefs-rw-a/fcntl.held' >/dev/null \
  || die 'cross-host fcntl fixture never took the lock, so the observation below would be vacuous'
install_fcntl_probe "$sandbox_a"
install_fcntl_probe "$sandbox_b"
# The holding guest must refuse itself first, or "the peer was granted" proves
# nothing about where the lock stopped travelling.
[[ "$(try_fcntl "$sandbox_a" /mnt/juicefs-rw-a/fcntl.excl.lock)" == blocked ]] \
  || die 'the fcntl holder does not even exclude its own guest, so the cross-guest observation would be vacuous'
[[ "$(try_fcntl "$sandbox_b" /mnt/juicefs-rw-b/fcntl.excl.lock)" == acquired ]] \
  || die 'cross-host guest fcntl now EXCLUDES: the export appears to carry guest POSIX locks. That is an improvement — update docs/juicefs-client-parity.md and this step together.'
guest_exec "$sandbox_a" 'set -eu; python3 - <<"PY"
import fcntl, time
with open("/mnt/juicefs-rw-a/fcntl.counter", "w+") as f:
    fcntl.lockf(f, fcntl.LOCK_EX); f.write("a"); f.flush(); time.sleep(2)
PY
' >/dev/null &
fcntl_pid=$!
sleep 1
guest_exec "$sandbox_b" 'set -eu; python3 - <<"PY"
import fcntl
with open("/mnt/juicefs-rw-b/fcntl.counter", "a+") as f:
    fcntl.lockf(f, fcntl.LOCK_EX); f.seek(0); assert f.read() == "a"; f.seek(0); f.truncate(); f.write("b")
PY
test "$(cat /mnt/juicefs-rw-b/fcntl.counter)" = b' >/dev/null
wait "$fcntl_pid"

# An unlocked same-file race is reported only as an observable outcome, never a
# correctness assertion. RO must fail an actual guest write.
guest_exec "$sandbox_a" '(yes A | head -c 65536 > /mnt/juicefs-rw-a/unlocked.same) >/dev/null 2>&1 &' >/dev/null
guest_exec "$sandbox_b" '(yes B | head -c 65536 > /mnt/juicefs-rw-b/unlocked.same) >/dev/null 2>&1 &' >/dev/null
sleep 2
guest_exec "$sandbox_a" 'test -s /mnt/juicefs-rw-a/unlocked.same; sha256sum /mnt/juicefs-rw-a/unlocked.same | awk "{print \$1}"' | grep -Eq '^[0-9a-f]{64}$' || die 'unlocked same-file outcome was not observable'
guest_exec_expect_errno "$sandbox_ro" '13|30' 'python3 - <<"PY"
import sys
try:
    with open("/mnt/juicefs-ro/ro-denied", "w", encoding="utf-8") as out:
        out.write("denied")
except OSError as exc:
    print(f"errno:{exc.errno}", file=sys.stderr)
    raise SystemExit(exc.errno)
raise SystemExit("read-only mount unexpectedly accepted a write")
PY
'

# Host B must also serve two simultaneous RW guests. Cross-host A/B coverage
# alone would miss a per-host vhost-user/export collision. Convert the third
# fixture from RO to RW, keep B's original RW export mounted, and prove
# close/reopen visibility in both directions plus a same-host flock handoff.
detach_fixture "$volume_id" "$sandbox_ro" /mnt/juicefs-ro "$run_id-same-host-rw-detach-ro"
attach_and_wait "$volume_id" "$sandbox_ro" /mnt/juicefs-rw-b-peer rw "$run_id-same-host-rw-attach-peer"
same_host_b=$(guest_exec "$sandbox_b" 'set -eu; printf host-b-rw > /mnt/juicefs-rw-b/same-host-b.txt; exec 3</mnt/juicefs-rw-b/same-host-b.txt; cat <&3 >/dev/null; sha256sum /mnt/juicefs-rw-b/same-host-b.txt | awk "{print \$1}"')
same_host_peer=$(guest_exec "$sandbox_ro" 'set -eu; printf host-b-peer-rw > /mnt/juicefs-rw-b-peer/same-host-peer.txt; exec 3</mnt/juicefs-rw-b-peer/same-host-peer.txt; cat <&3 >/dev/null; sha256sum /mnt/juicefs-rw-b-peer/same-host-peer.txt | awk "{print \$1}"')
require_sha "$same_host_b"; require_sha "$same_host_peer"
[[ "$(guest_exec "$sandbox_b" 'sha256sum /mnt/juicefs-rw-b/same-host-peer.txt | awk "{print \$1}"')" == "$same_host_peer" ]] || die 'same-host RW close/reopen checksum mismatch B<-peer'
[[ "$(guest_exec "$sandbox_ro" 'sha256sum /mnt/juicefs-rw-b-peer/same-host-b.txt | awk "{print \$1}"')" == "$same_host_b" ]] || die 'same-host RW close/reopen checksum mismatch peer<-B'
# Same-host advisory locking is the same negative contract as the cross-host
# step above: two sandboxes on ONE host still get one virtiofsd each, so the
# lock does not travel between them either. Asserting a handoff here would be
# red for the same reason, and the previous form could not fail because its
# holder was reaped before the peer ran.
guest_exec "$sandbox_b" 'set -eu; rm -f /mnt/juicefs-rw-b/same-host-flock.held
setsid sh -c "flock -x /mnt/juicefs-rw-b/same-host-flock.lock -c \"touch /mnt/juicefs-rw-b/same-host-flock.held; sleep 12\"" </dev/null >/dev/null 2>&1 &
sleep 2; test -e /mnt/juicefs-rw-b/same-host-flock.held' >/dev/null \
  || die 'same-host flock fixture never took the lock'
[[ "$(guest_exec "$sandbox_ro" 'set -eu
if flock -w 3 -x /mnt/juicefs-rw-b-peer/same-host-flock.lock -c true; then echo acquired; else echo blocked; fi')" == acquired ]] \
  || die 'same-host guest flock now EXCLUDES — update docs/juicefs-client-parity.md and this step together.'
# The fourth cell: POSIX byte-range locks between two guests on ONE host. Same
# reasoning as the cross-host fcntl step -- the guest kernel decides flock(2) and
# fcntl(F_SETLK) separately, so neither cell stands in for the other.
guest_exec "$sandbox_b" 'set -eu; rm -f /mnt/juicefs-rw-b/same-host-fcntl.held
cat > /tmp/hold-fcntl.py <<"PY"
import fcntl, sys, time
handle = open(sys.argv[1], "w+", encoding="utf-8")
fcntl.lockf(handle, fcntl.LOCK_EX)
open(sys.argv[2], "w", encoding="utf-8").close()
time.sleep(12)
PY
setsid python3 /tmp/hold-fcntl.py /mnt/juicefs-rw-b/same-host-fcntl.lock /mnt/juicefs-rw-b/same-host-fcntl.held </dev/null >/dev/null 2>&1 &
sleep 2; test -e /mnt/juicefs-rw-b/same-host-fcntl.held' >/dev/null \
  || die 'same-host fcntl fixture never took the lock'
install_fcntl_probe "$sandbox_ro"
[[ "$(try_fcntl "$sandbox_b" /mnt/juicefs-rw-b/same-host-fcntl.lock)" == blocked ]] \
  || die 'the same-host fcntl holder does not even exclude its own guest, so the peer observation would be vacuous'
[[ "$(try_fcntl "$sandbox_ro" /mnt/juicefs-rw-b-peer/same-host-fcntl.lock)" == acquired ]] \
  || die 'same-host guest fcntl now EXCLUDES — update docs/juicefs-client-parity.md and this step together.'
detach_fixture "$volume_id" "$sandbox_ro" /mnt/juicefs-rw-b-peer "$run_id-same-host-rw-detach-peer"
attach_and_wait "$volume_id" "$sandbox_ro" /mnt/juicefs-ro ro "$run_id-same-host-ro-reattach"
guest_exec "$sandbox_ro" 'set -eu; test -r /mnt/juicefs-ro/same-host-b.txt; test -r /mnt/juicefs-ro/same-host-peer.txt' >/dev/null
guest_exec_expect_errno "$sandbox_ro" '13|30' 'python3 - <<"PY"
import sys
try:
    with open("/mnt/juicefs-ro/ro-denied-after-same-host-rw", "w", encoding="utf-8") as out:
        out.write("denied")
except OSError as exc:
    print(f"errno:{exc.errno}", file=sys.stderr)
    raise SystemExit(exc.errno)
raise SystemExit("read-only remount unexpectedly accepted a write")
PY
'

# A per-attachment subpath is an authorization boundary, not a cosmetic guest
# mount option.  Detach B's whole-volume export before mounting its nonempty
# child, prove the valid child remains readable, and make traversal/encoded
# separator requests fail at the public boundary.  Reattach the original root
# afterwards so the later cross-host checkpoint still exercises two RW writers.
guest_exec "$sandbox_a" 'set -eu
  mkdir -p /mnt/juicefs-rw-a/subpath-e2e/allowed /mnt/juicefs-rw-a/subpath-e2e/sibling
  printf allowed > /mnt/juicefs-rw-a/subpath-e2e/allowed/visible.txt
  printf sibling-secret > /mnt/juicefs-rw-a/subpath-e2e/sibling/hidden.txt
' >/dev/null
detach_fixture "$volume_id" "$sandbox_b" /mnt/juicefs-rw-b "$run_id-subpath-detach-root"
guest_exec "$sandbox_b" '! mountpoint -q /mnt/juicefs-rw-b' >/dev/null
for rejected_subpath in '../subpath-e2e/sibling' 'subpath-e2e/%2f..%2fsibling' 'subpath-e2e/%252f..%252fsibling'; do
  rejected_body=$(jq -cn --arg sandbox "$sandbox_b" --arg subpath "$rejected_subpath" '{sandbox_id:$sandbox,mount_path:"/mnt/juicefs-subpath-rejected",subpath:$subpath,mode:"ro"}')
  rejected_status=$(curl --config "$org_cfg" --silent --show-error --connect-timeout 10 --max-time 90 --output /dev/null --write-out '%{http_code}' -X POST -H 'Content-Type: application/json' -H "Idempotency-Key: $run_id-subpath-reject-${rejected_subpath//[^A-Za-z0-9]/x}" --data "$rejected_body" "$api_base/v1/volumes/$volume_id/attach") || die 'subpath traversal rejection request could not be completed'
  [[ "$rejected_status" == 400 ]] || die 'traversal or encoded-separator subpath was not rejected at the public boundary'
done
attach_and_wait "$volume_id" "$sandbox_b" /mnt/juicefs-subpath ro "$run_id-subpath-attach" 'subpath-e2e/allowed'
guest_exec "$sandbox_b" 'set -eu
  test "$(cat /mnt/juicefs-subpath/visible.txt)" = allowed
  ! mountpoint -q /mnt/juicefs-rw-b
  test ! -e /mnt/juicefs-subpath/../juicefs-rw-b/subpath-e2e/sibling/hidden.txt
  test ! -e /mnt/juicefs-subpath/%2f..%2fsibling/hidden.txt
  test ! -e /mnt/juicefs-subpath/%252f..%252fsibling/hidden.txt
' >/dev/null
detach_fixture "$volume_id" "$sandbox_b" /mnt/juicefs-subpath "$run_id-subpath-detach"
attach_and_wait "$volume_id" "$sandbox_b" /mnt/juicefs-rw-b rw "$run_id-subpath-reattach-root"
[[ "$(guest_exec "$sandbox_b" 'sha256sum /mnt/juicefs-rw-b/b.txt | awk "{print \$1}"')" == "$sha_b" ]] || die 'root attachment did not retain data after isolated subpath export'

# Sandboxes receive neither the host-only metadata/object credentials nor the
# hidden filesystem system namespace. This checks the guest boundary rather
# than trying to use a bucket credential that must never enter the guest.
guest_exec "$sandbox_a" 'set -eu
  if env | grep -Eq "^(PT_JUICEFS_(META|S3)_(URL|PASSWORD|ACCESS_KEY|SECRET_KEY)|AWS_(ACCESS_KEY_ID|SECRET_ACCESS_KEY|SESSION_TOKEN)|S3_(ACCESS_KEY|SECRET_KEY))="; then exit 70; fi
  test ! -e /mnt/juicefs-rw-a/system
  test ! -e /mnt/juicefs-rw-a/.platinum-org
' >/dev/null

# Sparse truncate checks logical directory quota without allocating a physical
# GiB. Lowering from 2 GiB to 1 GiB must block new growth while reads/deletes work.
guest_exec "$sandbox_a" 'set -eu; truncate -s 1100M /mnt/juicefs-rw-a/quota.sparse; test -r /mnt/juicefs-rw-a/quota.sparse' >/dev/null
usage=$(timed usage_reconcile org_request -X POST -H "Idempotency-Key: $run_id-usage-pre" "$api_base/v1/volumes/$volume_id/usage/reconcile")
usage_operation_id=$(operation_id_from "$usage")
wait_operation "$usage_operation_id" >/dev/null
wait_billing_evidence "$billing_evidence_samples_before"
# The same caller key must recover the exact reconciler operation. This is the
# public proof paired with the aggregate-safe sample count above: a lost client
# response cannot create a second logical-usage evidence source.
usage_replay=$(org_request -X POST -H "Idempotency-Key: $run_id-usage-pre" "$api_base/v1/volumes/$volume_id/usage/reconcile")
[[ "$(operation_id_from "$usage_replay")" == "$usage_operation_id" ]] || die 'usage reconciliation replay did not recover its original durable operation'
wait_operation "$usage_operation_id" >/dev/null
timed usage_readback org_request "$api_base/v1/volumes/$volume_id" | jq -e '(.usage_bytes // .logical_bytes // 0) > 0 and (.usage_inodes // .logical_inodes // 0) > 0' >/dev/null
resize=$(timed quota_lower org_request -X POST -H 'Content-Type: application/json' -H "Idempotency-Key: $run_id-lower" --data '{"size_gb":1}' "$api_base/v1/volumes/$volume_id/resize")
wait_operation "$(operation_id_from "$resize")" >/dev/null
guest_exec_expect_errno "$sandbox_a" '122|28' 'python3 - <<"PY"
import errno, os
try:
    os.truncate("/mnt/juicefs-rw-a/quota.sparse", 1200 * 1024 * 1024)
except OSError as exc:
    import sys
    print(f"errno:{exc.errno}", file=sys.stderr)
    raise SystemExit(exc.errno)
else:
    raise SystemExit("quota growth unexpectedly succeeded")
PY
'
guest_exec "$sandbox_a" 'set -eu; test -r /mnt/juicefs-rw-a/quota.sparse; rm /mnt/juicefs-rw-a/quota.sparse; printf recovered > /mnt/juicefs-rw-a/recovery.txt; test -s /mnt/juicefs-rw-a/recovery.txt' >/dev/null
guest_exec_expect_errno "$sandbox_a" '122|28' 'python3 - <<"PY"
import errno, os
root = "/mnt/juicefs-rw-a/inode-quota"
os.mkdir(root)
for index in range(1024):
    try:
        fd = os.open(f"{root}/{index}", os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        os.close(fd)
    except OSError as exc:
        import sys
        print(f"errno:{exc.errno};created:{index}", file=sys.stderr)
        raise SystemExit(exc.errno)
else:
    raise SystemExit("inode quota unexpectedly accepted 1024 new entries")
PY
'
guest_exec "$sandbox_a" 'set -eu; rm /mnt/juicefs-rw-a/inode-quota/0; : > /mnt/juicefs-rw-a/inode-quota/recovered; test -f /mnt/juicefs-rw-a/inode-quota/recovered' >/dev/null
guest_exec "$sandbox_a" 'set -eu; rm -rf /mnt/juicefs-rw-a/inode-quota; test ! -e /mnt/juicefs-rw-a/inode-quota' >/dev/null

# Submit the checkpoint while both actual RW exports are still attached. The
# host must quiesce and flush those writers as part of this operation; a client
# side detach before POST would prove only the old manual safety boundary.
checkpoint_sha_a=$(guest_exec "$sandbox_a" 'set -eu; printf checkpoint-a > /mnt/juicefs-rw-a/checkpoint-a.txt; sync; sha256sum /mnt/juicefs-rw-a/checkpoint-a.txt | awk "{print \$1}"')
checkpoint_sha_b=$(guest_exec "$sandbox_b" 'set -eu; printf checkpoint-b > /mnt/juicefs-rw-b/checkpoint-b.txt; sync; sha256sum /mnt/juicefs-rw-b/checkpoint-b.txt | awk "{print \$1}"')
require_sha "$checkpoint_sha_a"; require_sha "$checkpoint_sha_b"
# Keep two actual guest writers active while checkpointing. Each provides a
# durable cut acknowledgement before the API request; the restored fork must
# contain every immutable entry through that acknowledged sequence, while the
# original exports must continue progressing after the host reattaches them.
start_checkpoint_writer "$sandbox_a" /mnt/juicefs-rw-a a; checkpoint_writer_a_started=1
start_checkpoint_writer "$sandbox_b" /mnt/juicefs-rw-b b; checkpoint_writer_b_started=1
checkpoint_cut_a=$(checkpoint_writer_cut "$sandbox_a" /mnt/juicefs-rw-a a)
checkpoint_cut_b=$(checkpoint_writer_cut "$sandbox_b" /mnt/juicefs-rw-b b)
checkpoint_attachments=$(checkpoint_attachment_identity "$volume_id")
append_ack "$(jq -cn --arg a "$checkpoint_cut_a" --arg b "$checkpoint_cut_b" --argjson attachments "$checkpoint_attachments" '{event:"checkpoint_cut",writer_a_cut:$a,writer_b_cut:$b,attachments:$attachments}')"
jq -e --arg a "$sandbox_a" --arg b "$sandbox_b" '
  [ .[] | .sandbox_id ] | (index($a) != null and index($b) != null)
' <<<"$checkpoint_attachments" >/dev/null || die 'both generated RW attachments were not active immediately before checkpoint'
checkpoint=$(timed checkpoint_create org_request -X POST -H "Idempotency-Key: $run_id-checkpoint" "$api_base/v1/volumes/$volume_id/snapshots")
snapshot_id=$(jq -er '.id' <<<"$checkpoint")
wait_operation "$(operation_id_from "$checkpoint")" >/dev/null
# The normal Development policy has an explicit one-day retention deadline.
# Deletion below is still needed to clean this short acceptance fixture; the
# reconciler owns automatic expiry once this deadline elapses.
timed checkpoint_list org_request "$api_base/v1/volumes/$volume_id/snapshots" | jq -e --arg id "$snapshot_id" 'map(select(.id == $id and .state == "ready" and (.retention_until | type) == "string")) | length == 1' >/dev/null || die 'checkpoint did not receive a scheduled automatic retention deadline'
# The checkpoint operation must restore exactly its own writer exports with
# their original attachment IDs/epochs; no recovery POST is allowed here.
assert_checkpoint_attachments_recovered "$volume_id" "$checkpoint_attachments"
checkpoint_post_recovery_a=$(checkpoint_writer_live_progress "$sandbox_a" /mnt/juicefs-rw-a a "$checkpoint_cut_a")
checkpoint_post_recovery_b=$(checkpoint_writer_live_progress "$sandbox_b" /mnt/juicefs-rw-b b "$checkpoint_cut_b")
assert_checkpoint_writer_resumed "$sandbox_a" /mnt/juicefs-rw-a a "$checkpoint_post_recovery_a"
  assert_checkpoint_writer_resumed "$sandbox_b" /mnt/juicefs-rw-b b "$checkpoint_post_recovery_b"
  # Readers are not checkpoint participants; verify their supported mounted
  # paths observe each writer's acknowledged checkpoint data independently.
  if (( local_mode )); then
    checkpoint_reader_a=$(guest_exec "$sandbox_a_ro" 'set -eu; mountpoint -q /mnt/juicefs-ro-a; sha256sum /mnt/juicefs-ro-a/checkpoint-a.txt | cut -d " " -f1')
    require_sha "$checkpoint_reader_a"
    [[ "$checkpoint_reader_a" == "$checkpoint_sha_a" ]] || die 'same-host reader A did not observe checkpoint A'
    append_ack "$(jq -cn --arg guest "$sandbox_a_ro" --arg sha "$checkpoint_reader_a" '{event:"checkpoint_reader_observed_checksum",evidence_kind:"static_checkpoint_file_observation",sandbox_id:$guest,checksum:$sha,sequence:"checkpoint_file"}')"
  fi
  checkpoint_reader_b=$(guest_exec "$sandbox_ro" 'set -eu; mountpoint -q /mnt/juicefs-ro; sha256sum /mnt/juicefs-ro/checkpoint-b.txt | cut -d " " -f1')
  require_sha "$checkpoint_reader_b"
  [[ "$checkpoint_reader_b" == "$checkpoint_sha_b" ]] || die 'reader B did not observe checkpoint B'
  append_ack "$(jq -cn --arg guest "$sandbox_ro" --arg sha "$checkpoint_reader_b" '{event:"checkpoint_reader_observed_checksum",evidence_kind:"static_checkpoint_file_observation",sandbox_id:$guest,checksum:$sha,sequence:"checkpoint_file"}')"
  guest_exec "$sandbox_a" 'set -eu; mountpoint -q /mnt/juicefs-rw-a; printf post-checkpoint-a > /mnt/juicefs-rw-a/post-checkpoint-a.txt' >/dev/null
guest_exec "$sandbox_b" 'set -eu; mountpoint -q /mnt/juicefs-rw-b; printf post-checkpoint-b > /mnt/juicefs-rw-b/post-checkpoint-b.txt' >/dev/null
stop_checkpoint_writer "$sandbox_a" /mnt/juicefs-rw-a a; checkpoint_writer_a_started=0
stop_checkpoint_writer "$sandbox_b" /mnt/juicefs-rw-b b; checkpoint_writer_b_started=0

# Restore/delete retain their own attachment fences, so detach only after the
# active-writer checkpoint and post-checkpoint remount evidence above.
detach_fixture "$volume_id" "$sandbox_ro" /mnt/juicefs-ro "$run_id-detach-ro"
detach_fixture "$volume_id" "$sandbox_b" /mnt/juicefs-rw-b "$run_id-detach-b"
detach_fixture "$volume_id" "$sandbox_a" /mnt/juicefs-rw-a "$run_id-detach-a"

restore_response=$(timed restore_fork org_request -X POST -H 'Content-Type: application/json' -H "Idempotency-Key: $run_id-restore" --data "$(jq -cn --arg name "$run_id-restore" '{name:$name}')" "$api_base/v1/volumes/$volume_id/snapshots/$snapshot_id/restore")
target_volume_id=$(jq -er '.target_volume_id' <<<"$restore_response")
wait_operation "$(operation_id_from "$restore_response")" >/dev/null
attach_and_wait "$target_volume_id" "$sandbox_a" /mnt/juicefs-restore rw "$run_id-restore-attach"
[[ "$(guest_exec "$sandbox_a" 'sha256sum /mnt/juicefs-restore/a.txt | awk "{print \$1}"')" == "$sha_a" ]] || die 'restore-fork checksum differs from checkpoint source'
[[ "$(guest_exec "$sandbox_a" 'sha256sum /mnt/juicefs-restore/checkpoint-a.txt | awk "{print \$1}"')" == "$checkpoint_sha_a" ]] || die 'checkpoint did not flush writer A before publishing'
[[ "$(guest_exec "$sandbox_a" 'sha256sum /mnt/juicefs-restore/checkpoint-b.txt | awk "{print \$1}"')" == "$checkpoint_sha_b" ]] || die 'checkpoint did not flush writer B before publishing'
assert_checkpoint_writer_prefix "$sandbox_a" /mnt/juicefs-restore a "$checkpoint_cut_a"
assert_checkpoint_writer_prefix "$sandbox_a" /mnt/juicefs-restore b "$checkpoint_cut_b"
guest_exec "$sandbox_a" 'test ! -e /mnt/juicefs-restore/post-checkpoint-a.txt; test ! -e /mnt/juicefs-restore/post-checkpoint-b.txt' >/dev/null || die 'checkpoint included a post-checkpoint mutation'
guest_exec "$sandbox_a" 'printf restored-only > /mnt/juicefs-restore/restored-only.txt' >/dev/null
detach_fixture "$target_volume_id" "$sandbox_a" /mnt/juicefs-restore "$run_id-restore-detach"
attach_and_wait "$volume_id" "$sandbox_b" /mnt/juicefs-source-proof ro "$run_id-source-proof"
[[ "$(guest_exec "$sandbox_b" 'sha256sum /mnt/juicefs-source-proof/a.txt | awk "{print \$1}"')" == "$sha_a" ]] || die 'source checksum changed after restore-fork mutation'
guest_exec "$sandbox_b" 'test ! -e /mnt/juicefs-source-proof/restored-only.txt' >/dev/null || die 'restore-fork mutation leaked into source volume'
detach_fixture "$volume_id" "$sandbox_b" /mnt/juicefs-source-proof "$run_id-source-proof-detach"

# Delete the checkpoint after the fork, then prove source and restored data
# remain intact. This is separate evidence from fork immutability.
snapshot_delete=$(timed checkpoint_delete org_request -X DELETE -H "Idempotency-Key: $run_id-checkpoint-delete" "$api_base/v1/volumes/$volume_id/snapshots/$snapshot_id")
wait_operation "$(operation_id_from "$snapshot_delete")" >/dev/null
snapshot_id=
attach_and_wait "$target_volume_id" "$sandbox_a" /mnt/juicefs-restore rw "$run_id-restore-reopen"
[[ "$(guest_exec "$sandbox_a" 'sha256sum /mnt/juicefs-restore/a.txt | awk "{print \$1}"')" == "$sha_a" ]] || die 'restored data changed after checkpoint delete'
detach_fixture "$target_volume_id" "$sandbox_a" /mnt/juicefs-restore "$run_id-restore-reopen-detach"
attach_and_wait "$volume_id" "$sandbox_b" /mnt/juicefs-source-reopen ro "$run_id-source-reopen"
[[ "$(guest_exec "$sandbox_b" 'sha256sum /mnt/juicefs-source-reopen/a.txt | awk "{print \$1}"')" == "$sha_a" ]] || die 'live source changed after checkpoint delete'
detach_fixture "$volume_id" "$sandbox_b" /mnt/juicefs-source-reopen "$run_id-source-reopen-detach"

# Sandbox stop/start proves public sandbox restart recovery independently from
# the canonical Development host-agent roll below. Both distinct RW fixtures
# must remount and retain their own checksum after their own restart.
attach_and_wait "$volume_id" "$sandbox_a" /mnt/juicefs-restart rw "$run_id-restart-attach"
attach_and_wait "$volume_id" "$sandbox_b" /mnt/juicefs-restart-b rw "$run_id-restart-attach-b"
if (( local_mode )); then attach_and_wait "$volume_id" "$sandbox_a_ro" /mnt/juicefs-restart-ro-a ro "$run_id-restart-attach-ro-a"; fi
if (( local_mode )); then attach_and_wait "$volume_id" "$sandbox_ro" /mnt/juicefs-restart-ro-b ro "$run_id-restart-attach-ro-b"; fi
stop_a_before=$(command_snapshot "$sandbox_a" "$PT_JUICEFS_E2E_HOST_A_ID" sandbox.stop)
stop_response=$(timed sandbox_stop_a org_request -X POST "$api_base/v1/sandboxes/$sandbox_a/stop?wait_for_state=stopped&wait_timeout_ms=120000")
[[ "$(jq -r '.state' <<<"$stop_response")" == stopped ]] || die 'fixture sandbox A did not stop'
stop_a_command=$(capture_new_command "$sandbox_a" "$PT_JUICEFS_E2E_HOST_A_ID" sandbox.stop "$stop_a_before")
wait_exact_command_done "$sandbox_a" "$PT_JUICEFS_E2E_HOST_A_ID" sandbox.stop "$stop_a_command"
append_ack "$(jq -cn --arg sandbox "$sandbox_a" --arg host "$PT_JUICEFS_E2E_HOST_A_ID" --arg id "$stop_a_command" '{event:"sandbox_stop_command_succeeded",sandbox_id:$sandbox,host_id:$host,command_id:$id}')"
stop_b_before=$(command_snapshot "$sandbox_b" "$PT_JUICEFS_E2E_HOST_B_ID" sandbox.stop)
stop_response=$(timed sandbox_stop_b org_request -X POST "$api_base/v1/sandboxes/$sandbox_b/stop?wait_for_state=stopped&wait_timeout_ms=120000")
[[ "$(jq -r '.state' <<<"$stop_response")" == stopped ]] || die 'fixture sandbox B did not stop'
stop_b_command=$(capture_new_command "$sandbox_b" "$PT_JUICEFS_E2E_HOST_B_ID" sandbox.stop "$stop_b_before")
wait_exact_command_done "$sandbox_b" "$PT_JUICEFS_E2E_HOST_B_ID" sandbox.stop "$stop_b_command"
append_ack "$(jq -cn --arg sandbox "$sandbox_b" --arg host "$PT_JUICEFS_E2E_HOST_B_ID" --arg id "$stop_b_command" '{event:"sandbox_stop_command_succeeded",sandbox_id:$sandbox,host_id:$host,command_id:$id}')"
start_a_before=$(command_snapshot "$sandbox_a" "$PT_JUICEFS_E2E_HOST_A_ID" sandbox.start)
start_response=$(timed sandbox_start_a org_request -X POST "$api_base/v1/sandboxes/$sandbox_a/start?wait_for_state=running&wait_timeout_ms=120000")
[[ "$(jq -r '.state' <<<"$start_response")" == running ]] || die 'fixture sandbox A did not restart'
start_a_command=$(capture_new_command "$sandbox_a" "$PT_JUICEFS_E2E_HOST_A_ID" sandbox.start "$start_a_before")
wait_exact_command_done "$sandbox_a" "$PT_JUICEFS_E2E_HOST_A_ID" sandbox.start "$start_a_command"
append_ack "$(jq -cn --arg sandbox "$sandbox_a" --arg host "$PT_JUICEFS_E2E_HOST_A_ID" --arg id "$start_a_command" '{event:"sandbox_start_command_succeeded",sandbox_id:$sandbox,host_id:$host,command_id:$id}')"
start_b_before=$(command_snapshot "$sandbox_b" "$PT_JUICEFS_E2E_HOST_B_ID" sandbox.start)
start_response=$(timed sandbox_start_b org_request -X POST "$api_base/v1/sandboxes/$sandbox_b/start?wait_for_state=running&wait_timeout_ms=120000")
[[ "$(jq -r '.state' <<<"$start_response")" == running ]] || die 'fixture sandbox B did not restart'
start_b_command=$(capture_new_command "$sandbox_b" "$PT_JUICEFS_E2E_HOST_B_ID" sandbox.start "$start_b_before")
wait_exact_command_done "$sandbox_b" "$PT_JUICEFS_E2E_HOST_B_ID" sandbox.start "$start_b_command"
append_ack "$(jq -cn --arg sandbox "$sandbox_b" --arg host "$PT_JUICEFS_E2E_HOST_B_ID" --arg id "$start_b_command" '{event:"sandbox_start_command_succeeded",sandbox_id:$sandbox,host_id:$host,command_id:$id}')"
wait_sandbox "$sandbox_a" "$PT_JUICEFS_E2E_HOST_A_ID"
wait_sandbox "$sandbox_b" "$PT_JUICEFS_E2E_HOST_B_ID"
[[ "$(guest_exec "$sandbox_a" 'mountpoint -q /mnt/juicefs-restart; sha256sum /mnt/juicefs-restart/a.txt | awk "{print \$1}"')" == "$sha_a" ]] || die 'fixture A attachment data/mount did not survive sandbox restart'
[[ "$(guest_exec "$sandbox_b" 'mountpoint -q /mnt/juicefs-restart-b; sha256sum /mnt/juicefs-restart-b/b.txt | awk "{print \$1}"')" == "$sha_b" ]] || die 'fixture B attachment data/mount did not survive sandbox restart'
restart_reader() {
  local guest=$1 host=$2 mount=$3 file=$4 expected=$5 label=$6
  local before id response observed
  before=$(command_snapshot "$guest" "$host" sandbox.stop)
  response=$(timed "${label}_stop" org_request -X POST "$api_base/v1/sandboxes/$guest/stop?wait_for_state=stopped&wait_timeout_ms=120000")
  [[ "$(jq -r '.state' <<<"$response")" == stopped ]] || die "$label did not stop"
  id=$(capture_new_command "$guest" "$host" sandbox.stop "$before"); wait_exact_command_done "$guest" "$host" sandbox.stop "$id"
  append_ack "$(jq -cn --arg guest "$guest" --arg host "$host" --arg id "$id" '{event:"sandbox_stop_command_succeeded",sandbox_id:$guest,host_id:$host,command_id:$id}')"
  before=$(command_snapshot "$guest" "$host" sandbox.start)
  response=$(timed "${label}_start" org_request -X POST "$api_base/v1/sandboxes/$guest/start?wait_for_state=running&wait_timeout_ms=120000")
  [[ "$(jq -r '.state' <<<"$response")" == running ]] || die "$label did not restart"
  id=$(capture_new_command "$guest" "$host" sandbox.start "$before"); wait_exact_command_done "$guest" "$host" sandbox.start "$id"
  append_ack "$(jq -cn --arg guest "$guest" --arg host "$host" --arg id "$id" '{event:"sandbox_start_command_succeeded",sandbox_id:$guest,host_id:$host,command_id:$id}')"
  wait_sandbox "$guest" "$host"
  observed=$(guest_exec "$guest" "set -eu; mountpoint -q $mount; sha256sum $mount/$file | cut -d ' ' -f1")
  [[ "$observed" == "$expected" ]] || die "$label checksum did not survive sandbox restart"
  append_ack "$(jq -cn --arg guest "$guest" --arg sha "$observed" '{event:"reader_observed_checksum",evidence_kind:"observed_reader_checksum",sandbox_id:$guest,checksum:$sha,sequence:"post_restart"}')"
}
if (( local_mode )); then restart_reader "$sandbox_a_ro" "$PT_JUICEFS_E2E_HOST_A_ID" /mnt/juicefs-restart-ro-a a.txt "$sha_a" sandbox_a_ro; fi
if (( local_mode )); then restart_reader "$sandbox_ro" "$PT_JUICEFS_E2E_HOST_B_ID" /mnt/juicefs-restart-ro-b b.txt "$sha_b" sandbox_ro; fi
detach_fixture "$volume_id" "$sandbox_a" /mnt/juicefs-restart "$run_id-restart-detach"
detach_fixture "$volume_id" "$sandbox_b" /mnt/juicefs-restart-b "$run_id-restart-detach-b"
if (( local_mode )); then detach_fixture "$volume_id" "$sandbox_a_ro" /mnt/juicefs-restart-ro-a "$run_id-restart-detach-ro-a"; fi
if (( local_mode )); then detach_fixture "$volume_id" "$sandbox_ro" /mnt/juicefs-restart-ro-b "$run_id-restart-detach-ro-b"; fi

if (( local_mode )); then
  # Local Development acceptance also covers the public pause/resume aliases;
  # these are sandbox lifecycle commands, not volume operations. Their public
  # responses are lifecycle aliases; exact host command IDs come from the
  # authenticated admin projection, never invented public response fields.
  for guest in "$sandbox_a" "$sandbox_a_ro" "$sandbox_b" "$sandbox_ro"; do
    host="$PT_JUICEFS_E2E_HOST_B_ID"; [[ "$guest" == "$sandbox_a" || "$guest" == "$sandbox_a_ro" ]] && host="$PT_JUICEFS_E2E_HOST_A_ID"
    pause_before=$(command_snapshot "$guest" "$host" sandbox.stop)
    pause_response=$(timed "pause_$guest" org_request -X POST "$api_base/v1/sandboxes/$guest/pause")
    jq -e --arg guest "$guest" '.id == $guest and (.state == "stopping" or .state == "stopped")' <<<"$pause_response" >/dev/null || die "pause response had an unexpected sandbox lifecycle shape for $guest"
    wait_sandbox_state "$guest" stopped
    pause_command=$(capture_new_command "$guest" "$host" sandbox.stop "$pause_before")
    wait_exact_command_done "$guest" "$host" sandbox.stop "$pause_command"
    append_ack "$(jq -cn --arg guest "$guest" --arg host "$host" --arg id "$pause_command" '{event:"sandbox_pause",sandbox_id:$guest,host_id:$host,state:"stopped",command_id:$id}')"
    resume_before=$(command_snapshot "$guest" "$host" sandbox.start)
    resume_response=$(timed "resume_$guest" org_request -X POST "$api_base/v1/sandboxes/$guest/resume")
    jq -e --arg guest "$guest" '.id == $guest and (.state == "starting" or .state == "running")' <<<"$resume_response" >/dev/null || die "resume response had an unexpected sandbox lifecycle shape for $guest"
    wait_sandbox_state "$guest" running
    resume_command=$(capture_new_command "$guest" "$host" sandbox.start "$resume_before")
    wait_exact_command_done "$guest" "$host" sandbox.start "$resume_command"
    append_ack "$(jq -cn --arg guest "$guest" --arg host "$host" --arg id "$resume_command" '{event:"sandbox_resume",sandbox_id:$guest,host_id:$host,state:"running",command_id:$id}')"
    wait_sandbox "$guest" "$host"
  done
fi

if (( ! local_mode )); then
# This is intentionally the canonical admin workflow trigger, not an invented
# host restart endpoint. The control plane dispatches deploy-hosts.yml from
# main; its health-gated host-agent restart must yield a fresh heartbeat with
# the caller-supplied exact agent SHA and existing exact JuiceFS fingerprint.
attach_and_wait "$volume_id" "$sandbox_a" /mnt/juicefs-agent-roll-a rw "$run_id-agent-roll-attach-a"
attach_and_wait "$volume_id" "$sandbox_b" /mnt/juicefs-agent-roll-b rw "$run_id-agent-roll-attach-b"
agent_roll_sha_a=$(guest_exec "$sandbox_a" 'mountpoint -q /mnt/juicefs-agent-roll-a; sha256sum /mnt/juicefs-agent-roll-a/a.txt | awk "{print \$1}"')
agent_roll_sha_b=$(guest_exec "$sandbox_b" 'mountpoint -q /mnt/juicefs-agent-roll-b; sha256sum /mnt/juicefs-agent-roll-b/b.txt | awk "{print \$1}"')
host_a_before=$(admin_request "$api_base/internal/admin/hosts.json" | jq -ce --arg host "$PT_JUICEFS_E2E_HOST_A_ID" '.[] | select(.id == $host) | {heartbeat:(.lastHeartbeat // .last_heartbeat // empty), generation:(.metadata.agentInstanceId // empty), registered_at:(.metadata.agentInstanceRegisteredAt // empty)}')
host_b_before=$(admin_request "$api_base/internal/admin/hosts.json" | jq -ce --arg host "$PT_JUICEFS_E2E_HOST_B_ID" '.[] | select(.id == $host) | {heartbeat:(.lastHeartbeat // .last_heartbeat // empty), generation:(.metadata.agentInstanceId // empty), registered_at:(.metadata.agentInstanceRegisteredAt // empty)}')
jq -e '.heartbeat != "" and (.generation | test("^[A-Za-z0-9_-]{16,128}$")) and .registered_at != ""' <<<"$host_a_before" >/dev/null || die 'host A lacks a pre-roll host-agent restart generation'
jq -e '.heartbeat != "" and (.generation | test("^[A-Za-z0-9_-]{16,128}$")) and .registered_at != ""' <<<"$host_b_before" >/dev/null || die 'host B lacks a pre-roll host-agent restart generation'
host_roll=$(timed canonical_host_agent_roll admin_request -X POST "$api_base/v1/admin/hosts/$PT_JUICEFS_E2E_HOST_A_ID/roll")
jq -e --arg host "$PT_JUICEFS_E2E_HOST_A_ID" '.ok == true and .host == $host and .ref == "main" and (.runs_url | type == "string") and (.correlation | test("^jfs-[a-z2-7]{20}$")) and (.workflow_run.id | numbers and . > 0) and (.workflow_run.status | type == "string")' <<<"$host_roll" >/dev/null || die 'canonical host-roll dispatch did not return an exact correlated workflow receipt'
host_a_workflow=$(wait_canonical_host_roll_workflow "$PT_JUICEFS_E2E_HOST_A_ID" "$(jq -r '.correlation' <<<"$host_roll")" "$PT_JUICEFS_E2E_EXPECTED_CP_SHA")
wait_canonical_host_roll "$PT_JUICEFS_E2E_HOST_A_ID" "$PT_JUICEFS_E2E_HOST_A_AGENT_SHA" "$PT_JUICEFS_E2E_HOST_A_FINGERPRINT" "$(jq -r '.heartbeat' <<<"$host_a_before")" "$(jq -r '.generation' <<<"$host_a_before")" "$(jq -r '.workflow_run.run_started_at_ms' <<<"$host_a_workflow")"
host_roll=$(timed canonical_host_agent_roll_b admin_request -X POST "$api_base/v1/admin/hosts/$PT_JUICEFS_E2E_HOST_B_ID/roll")
jq -e --arg host "$PT_JUICEFS_E2E_HOST_B_ID" '.ok == true and .host == $host and .ref == "main" and (.runs_url | type == "string") and (.correlation | test("^jfs-[a-z2-7]{20}$")) and (.workflow_run.id | numbers and . > 0) and (.workflow_run.status | type == "string")' <<<"$host_roll" >/dev/null || die 'canonical host-roll B dispatch did not return an exact correlated workflow receipt'
host_b_workflow=$(wait_canonical_host_roll_workflow "$PT_JUICEFS_E2E_HOST_B_ID" "$(jq -r '.correlation' <<<"$host_roll")" "$PT_JUICEFS_E2E_EXPECTED_CP_SHA")
wait_canonical_host_roll "$PT_JUICEFS_E2E_HOST_B_ID" "$PT_JUICEFS_E2E_HOST_B_AGENT_SHA" "$PT_JUICEFS_E2E_HOST_B_FINGERPRINT" "$(jq -r '.heartbeat' <<<"$host_b_before")" "$(jq -r '.generation' <<<"$host_b_before")" "$(jq -r '.workflow_run.run_started_at_ms' <<<"$host_b_workflow")"
[[ "$(guest_exec "$sandbox_a" 'mountpoint -q /mnt/juicefs-agent-roll-a; sha256sum /mnt/juicefs-agent-roll-a/a.txt | awk "{print \$1}"')" == "$agent_roll_sha_a" ]] || die 'fixture A attachment data/mount did not survive canonical host-agent roll'
[[ "$(guest_exec "$sandbox_b" 'mountpoint -q /mnt/juicefs-agent-roll-b; sha256sum /mnt/juicefs-agent-roll-b/b.txt | awk "{print \$1}"')" == "$agent_roll_sha_b" ]] || die 'fixture B attachment data/mount did not survive canonical host-agent roll'
detach_fixture "$volume_id" "$sandbox_a" /mnt/juicefs-agent-roll-a "$run_id-agent-roll-detach-a"
detach_fixture "$volume_id" "$sandbox_b" /mnt/juicefs-agent-roll-b "$run_id-agent-roll-detach-b"
fi

# Git normal clone/workspace, branch, checkpoint, merge, and expected conflict.
# Guest workspaces deliberately expose only project files. The host keeps the
# gitDir and canonical remote beneath its private system namespace, so tenant
# writes become commits only through the public checkpoint API.
project_id="jgit_${run_id//-/_}"
git_a=$(timed git_workspace_a org_request -X POST -H 'Content-Type: application/json' -H "Idempotency-Key: $run_id-git-a" --data "$(jq -cn --arg project "$project_id" --arg sandbox "$sandbox_a" '{project_id:$project,sandbox_id:$sandbox,branch:"branch_a",mount_path:"/mnt/git-a"}')" "$api_base/v1/volumes/$volume_id/git/workspaces")
git_workspace_a=$(jq -er '.workspace_id' <<<"$git_a"); wait_operation "$(operation_id_from "$git_a")" >/dev/null
guest_exec "$sandbox_a" 'set -eu; test ! -e /mnt/git-a/.git; test ! -e /mnt/git-a/.gitdir; test ! -e /mnt/git-a/system; test ! -e /mnt/git-a/.platinum-org; ! git -C /mnt/git-a rev-parse --git-dir >/dev/null 2>&1; ! git -C /mnt/git-a remote -v >/dev/null 2>&1; printf a > /mnt/git-a/conflict.txt' >/dev/null
for endpoint in status diff; do git_read_eventually "$git_workspace_a" "$endpoint" "git_a_precheckpoint_$endpoint" | jq -e --arg endpoint "$endpoint" '(.[$endpoint] | type) == "string"' >/dev/null; done
git_checkpoint_a=$(timed git_checkpoint_a org_request -X POST -H 'Content-Type: application/json' -H "Idempotency-Key: $run_id-git-checkpoint-a" --data '{"message":"branch-a"}' "$api_base/v1/git-workspaces/$git_workspace_a/checkpoints")
wait_operation "$(operation_id_from "$git_checkpoint_a")" >/dev/null
git_checkpoint_a_id=$(jq -er '.checkpoint_id' <<<"$git_checkpoint_a")
# Restore is a real host operation, not merely an advertised OpenAPI route.
# The guest worktree has no .git directory, so this proves the hidden host-side
# git-dir restores the exact checkpoint tree into the authorized export.
guest_exec "$sandbox_a" 'printf uncommitted-after-checkpoint > /mnt/git-a/conflict.txt' >/dev/null
git_restore_a=$(timed git_restore_a org_request -X POST -H 'Content-Type: application/json' -H "Idempotency-Key: $run_id-git-restore-a" --data "$(jq -cn --arg checkpoint "$git_checkpoint_a_id" '{checkpoint_id:$checkpoint}')" "$api_base/v1/git-workspaces/$git_workspace_a/restore")
wait_operation "$(operation_id_from "$git_restore_a")" >/dev/null
guest_exec "$sandbox_a" 'test "$(cat /mnt/git-a/conflict.txt)" = a' >/dev/null || die 'Git workspace restore did not recover the checkpoint tree'
git_usage=$(timed git_project_usage_reconcile org_request -X POST -H 'Content-Type: application/json' -H "Idempotency-Key: $run_id-git-usage" --data '{}' "$api_base/v1/git-projects/$project_id/usage/reconcile")
wait_operation "$(operation_id_from "$git_usage")" >/dev/null
timed git_project_usage_readback org_request "$api_base/v1/git-projects" | jq -e --arg id "$project_id" 'map(select(.id == $id and (.logical_bytes | type) == "number" and (.logical_inodes | type) == "number" and (.usage_reconciled_at | type) == "string")) | length == 1' >/dev/null || die 'Git project usage reconciliation did not publish tenant-visible logical usage'
# Exercise the public Git projection from every shipped client surface. Each
# client owns one explicit, generated idempotency key for its own reconciliation request;
# the bounded wait only polls the durable operation and never replays it.
(cd "$REPO_ROOT" && PT_API_URL="$api_base" PT_TOKEN="$(<"$PT_JUICEFS_E2E_TOKEN_FILE")" PT_JUICEFS_E2E_GIT_PROJECT="$project_id" PT_JUICEFS_E2E_GIT_WORKSPACE="$git_workspace_a" PT_JUICEFS_E2E_GIT_USAGE_KEY="$git_usage_sdk_key" bun -e '
  import { Platinum } from "./packages/sdk-ts/src/index.ts";
  const c = new Platinum(); await c.volumes.git.projects.list(); const read = await c.volumes.git.workspaces.status(process.env.PT_JUICEFS_E2E_GIT_WORKSPACE!);
  if ("command_id" in read) throw new Error("SDK exposed a Git command id");
  const result = await c.volumes.git.projects.usage.reconcile(process.env.PT_JUICEFS_E2E_GIT_PROJECT!, { idempotencyKey: process.env.PT_JUICEFS_E2E_GIT_USAGE_KEY! }); await c.volumes.operations.wait(result.operation.id, { timeoutMs: 180000 });
') >/dev/null
(cd "$REPO_ROOT" && PYTHONPATH="$REPO_ROOT/packages/sdk-py" PT_API_URL="$api_base" PT_TOKEN="$(<"$PT_JUICEFS_E2E_TOKEN_FILE")" PT_JUICEFS_E2E_GIT_PROJECT="$project_id" PT_JUICEFS_E2E_GIT_WORKSPACE="$git_workspace_a" PT_JUICEFS_E2E_GIT_USAGE_KEY="$git_usage_python_key" python3 -c '
from platinum import Platinum
c = Platinum(); c.volumes.git.list_projects(); pending_or_content = c.volumes.git.status(__import__("os").environ["PT_JUICEFS_E2E_GIT_WORKSPACE"])
assert "command_id" not in pending_or_content
op = c.volumes.git.reconcile_project_usage(__import__("os").environ["PT_JUICEFS_E2E_GIT_PROJECT"], idempotency_key=__import__("os").environ["PT_JUICEFS_E2E_GIT_USAGE_KEY"])["operation"]; c.volumes.wait_operation(op["id"], timeout=180)
') >/dev/null
(cd "$REPO_ROOT" && PT_API_URL="$api_base" PT_TOKEN="$(<"$PT_JUICEFS_E2E_TOKEN_FILE")" bun "$REPO_ROOT/packages/cli/src/main.ts" volume git projects usage reconcile "$project_id" --idempotency-key "$git_usage_cli_key" --wait --timeout-ms 180000) >/dev/null
(cd "$REPO_ROOT" && PT_API_URL="$api_base" PT_TOKEN="$(<"$PT_JUICEFS_E2E_TOKEN_FILE")" PT_JUICEFS_E2E_GIT_PROJECT="$project_id" PT_JUICEFS_E2E_GIT_WORKSPACE="$git_workspace_a" PT_JUICEFS_E2E_GIT_USAGE_KEY="$git_usage_mcp_key" bun -e '
  import { Platinum } from "./packages/sdk-ts/src/index.ts"; import { buildServer } from "./packages/mcp/src/server.ts";
  import { Client } from "./packages/mcp/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js";
  import { InMemoryTransport } from "./packages/mcp/node_modules/@modelcontextprotocol/sdk/dist/esm/inMemory.js";
  const [ct, st] = InMemoryTransport.createLinkedPair(); const s = buildServer(new Platinum()); await s.connect(st); const c = new Client({name:"juicefs-e2e-git",version:"1"}); await c.connect(ct);
  const status = await c.callTool({name:"volume_git_workspace_status",arguments:{workspace_id:process.env.PT_JUICEFS_E2E_GIT_WORKSPACE}}); if (status.isError || JSON.stringify(status).includes("command_id")) throw new Error("MCP Git status receipt was unsafe");
  const usage = await c.callTool({name:"volume_git_project_usage_reconcile",arguments:{project_id:process.env.PT_JUICEFS_E2E_GIT_PROJECT,idempotency_key:process.env.PT_JUICEFS_E2E_GIT_USAGE_KEY}}); if (usage.isError) throw new Error("MCP Git usage reconciliation failed");
  const text = ((usage as any).content ?? []).map((part:any) => part?.text ?? "").join(""); const payload:any = (usage as any).structuredContent ?? JSON.parse(text); const operation = (payload?.result ?? payload)?.operation;
  if (!operation?.id || typeof operation.id !== "string" || operation.command_id) throw new Error("MCP Git mutation omitted a durable public operation");
  const done:any = await new Platinum().volumes.operations.wait(operation.id, {timeoutMs:180000}); if (done?.state !== "succeeded") throw new Error("MCP Git mutation did not reach durable success"); await c.close();
') >/dev/null
head_a=$(org_request "$api_base/v1/git-workspaces/$git_workspace_a" | jq -er '.head_commit')
git_b=$(timed git_workspace_b org_request -X POST -H 'Content-Type: application/json' -H "Idempotency-Key: $run_id-git-b" --data "$(jq -cn --arg project "$project_id" --arg sandbox "$sandbox_b" --arg head "$head_a" '{project_id:$project,sandbox_id:$sandbox,branch:"branch_b",base_commit:$head,mount_path:"/mnt/git-b"}')" "$api_base/v1/volumes/$volume_id/git/workspaces")
git_workspace_b=$(jq -er '.workspace_id' <<<"$git_b"); wait_operation "$(operation_id_from "$git_b")" >/dev/null
guest_exec "$sandbox_b" 'set -eu; test ! -e /mnt/git-b/.git; test ! -e /mnt/git-b/.gitdir; test ! -e /mnt/git-b/system; test ! -e /mnt/git-b/.platinum-org; ! git -C /mnt/git-b rev-parse --git-dir >/dev/null 2>&1; ! git -C /mnt/git-b remote -v >/dev/null 2>&1; printf b > /mnt/git-b/conflict.txt' >/dev/null
for endpoint in status diff; do git_read_eventually "$git_workspace_b" "$endpoint" "git_b_precheckpoint_$endpoint" | jq -e --arg endpoint "$endpoint" '(.[$endpoint] | type) == "string"' >/dev/null; done
git_checkpoint_b=$(timed git_checkpoint_b org_request -X POST -H 'Content-Type: application/json' -H "Idempotency-Key: $run_id-git-checkpoint-b" --data '{"message":"branch-b"}' "$api_base/v1/git-workspaces/$git_workspace_b/checkpoints")
wait_operation "$(operation_id_from "$git_checkpoint_b")" >/dev/null
for endpoint in status diff log branches; do git_read_eventually "$git_workspace_a" "$endpoint" "git_$endpoint" | jq -e --arg endpoint "$endpoint" '(.[$endpoint] | type) == "string"' >/dev/null; done
merge_a=$(timed git_merge_a org_request -X POST -H 'Content-Type: application/json' -H "Idempotency-Key: $run_id-git-merge-a" --data '{"source_branch":"branch_a","target_branch":"main","message":"merge a"}' "$api_base/v1/git-projects/$project_id/merge")
wait_operation "$(operation_id_from "$merge_a")" >/dev/null
merge_b=$(timed git_merge_conflict org_request -X POST -H 'Content-Type: application/json' -H "Idempotency-Key: $run_id-git-merge-b" --data '{"source_branch":"branch_b","target_branch":"main","message":"expected conflict"}' "$api_base/v1/git-projects/$project_id/merge")
# A merge conflict is an expected, successful durable operation: the
# reconciler stores operation.state=succeeded while the merge record becomes
# state=conflicted. A failed/cancelled operation remains a test failure.
wait_operation "$(operation_id_from "$merge_b")" >/dev/null
org_request "$api_base/v1/git-projects/$project_id/merges" | jq -e 'map(select(.state == "conflicted" and .conflict_code == "git_conflict")) | length >= 1' >/dev/null || die 'Git merge conflict was not recorded'

printf 'Development JuiceFS acceptance pass: all guarded public-contract stages completed; timings collected without credentials or storage coordinates.\n'
