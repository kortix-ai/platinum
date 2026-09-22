#!/usr/bin/env bash
# Self-starting control-plane/dashboard companion for the disposable JuiceFS
# rig. It is local-only and intentionally labels host-command simulation as
# simulation: it never claims KVM guests, guest FUSE, or virtiofs proof.
set -euo pipefail

readonly PROJECT='pt-juicefs-rig-20260828'
readonly ROOT=$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
readonly REPO_ROOT=$(CDPATH= cd -- "$ROOT/../../.." && pwd -P)
readonly STATE="$ROOT/.state"
readonly APP_STATE="$STATE/app-rig"
readonly API_URL='http://127.0.0.1:57900'
readonly WEB_URL='http://127.0.0.1:57901'
readonly APP_ORG='org_juicefs_rig_fixture_20260828'
readonly ADMIN_ORG='org_juicefs_rig_admin_20260828'
readonly HOST_A='host_rig_a_20260828'
readonly HOST_B='host_rig_b_20260828'
readonly SANDBOX_A='sbx_juicefs_rig_a_20260828'
readonly SANDBOX_B='sbx_juicefs_rig_b_20260828'

# shellcheck source=lib.sh
source "$ROOT/lib.sh"

die() { echo "juicefs-rig app-rig: $*" >&2; exit 64; }
require_tool() { command -v "$1" >/dev/null || die "required tool missing: $1"; }
[[ "$ROOT" == */infra/test/juicefs-rig && -d "$REPO_ROOT/apps/api" && -d "$REPO_ROOT/apps/web" ]] || die 'must run from the checked-out disposable rig'

mode=${1:---dry-run}
case "$mode" in --dry-run|--start|--run|--stop|--status) ;; --help|-h) echo 'usage: app-rig.sh [--dry-run|--start|--run|--status|--stop]'; exit 0 ;; *) die 'accepted modes are --dry-run, --start, --run, --status, and --stop';; esac
[[ $# -eq 1 || "$mode" == --dry-run ]] || die 'accepts at most one mode'

state_ok() {
  [[ -f "$STATE/rig-id" && ! -L "$STATE/rig-id" && "$(<"$STATE/rig-id")" == "$PROJECT" ]] || die 'requires fixed disposable rig state; run start.sh first'
  [[ -d "$STATE" && ! -L "$STATE" ]] || die 'unsafe rig state path'
}
file_mode() { juicefs_rig_mode "$1"; }
require_private_file() { [[ -f "$1" && ! -L "$1" && "$(file_mode "$1")" == 600 ]] || die "unsafe private file: $1"; }
read_compose_value() {
  local key=$1 file="$STATE/compose.env" line
  require_private_file "$file"
  line=$(grep -E "^${key}=[^[:cntrl:]]+$" "$file" | tail -n 1 || true)
  [[ -n "$line" ]] || die "missing generated $key"
  printf '%s' "${line#*=}"
}
secret() { openssl rand -hex 32; }
write_private() { umask 077; printf '%s\n' "$2" >"$1"; chmod 0600 "$1"; }

if [[ "$mode" == --dry-run ]]; then
  cat <<'EOF'
DRY RUN ONLY — no Docker, process, database, API, dashboard, or host-worker call.

`./app-rig.sh --run` owns local Compose startup, creates the separate
`platinum_rig` CP database/role (never the JuiceFS `juicefs_dev` database),
migrates current API source, starts current dashboard source, seeds only a
fixed fixture organization/token, and starts two independently authenticated
host-command simulators. It drives bootstrap, public curl/SDK/CLI/MCP
create/list/attach/usage/checkpoint and Git-v1 project-usage/lifecycle calls,
records only local timings, and cleans generated fixture resources. It is
loopback-only.

The simulators submit bounded CP receipt fields so dispatch/reconciliation,
including Git-v1 lifecycle/replay/tenant contracts, is exercised. They do not
create a VM, a guest mount, a bare repository, or virtiofs transport. Use
verify.sh on Linux FUSE containers for separate real CE Git worktree semantics
and a KVM lab for guest proof.
EOF
  exit 0
fi

if [[ "$mode" == --stop ]]; then
  state_ok
  [[ -d "$APP_STATE" && ! -L "$APP_STATE" ]] || { "$ROOT/stop.sh"; exit 0; }
  stop_pid() {
    local file=$1 needle=$2 pid command
    [[ -f "$file" && ! -L "$file" ]] || return 0
    pid=$(<"$file")
    [[ "$pid" =~ ^[0-9]+$ ]] || die "invalid stored pid in $file"
    command=$(ps -p "$pid" -o command= 2>/dev/null || true)
    [[ -z "$command" ]] && return 0
    [[ "$command" == *"$needle"* ]] || die "refusing to signal a non-rig process"
    kill "$pid" 2>/dev/null || true
    for _ in $(seq 1 20); do kill -0 "$pid" 2>/dev/null || break; sleep 1; done
    kill -0 "$pid" 2>/dev/null && kill -TERM "$pid" 2>/dev/null || true
  }
  stop_pid "$APP_STATE/host-a.pid" host-simulator.py
  stop_pid "$APP_STATE/host-b.pid" host-simulator.py
  stop_pid "$APP_STATE/web.pid" 'next dev'
  stop_pid "$APP_STATE/api.pid" 'src/server.ts'
  "$ROOT/stop.sh"
  exit 0
fi

for tool in bun curl jq openssl python3; do require_tool "$tool"; done

start_local() {
  "$ROOT/start.sh"
  state_ok
  install -d -m 0700 "$APP_STATE"
  [[ ! -L "$APP_STATE" ]] || die 'app-rig state must not be symlinked'
  local app_env="$APP_STATE/app.env"
  if [[ ! -e "$app_env" ]]; then
    local cp_user cp_password jfs_user jfs_name jfs_bucket jfs_prefix bootstrap_fp full_fp storage_identity
    cp_user=$(read_compose_value CP_DB_USER); cp_password=$(read_compose_value CP_DB_PASSWORD)
    jfs_user=$(read_compose_value JFS_DB_USER); jfs_name=$(read_compose_value JFS_FILESYSTEM_NAME)
    jfs_bucket=$(read_compose_value JFS_BUCKET); jfs_prefix=$(read_compose_value JFS_PREFIX)
    # The rig launcher may read its disposable host fixture to derive the
    # carrier identity, but the API process receives only the resulting hash.
    # This mirrors the real CP/host split: no metadata URL, S3 coordinate,
    # mount/cache setting or credential is written to app.env.
    # shellcheck source=../../scripts/juicefs-identity.sh
    source "$REPO_ROOT/infra/scripts/juicefs-identity.sh"
    bootstrap_fp=$(juicefs_bootstrap_fingerprint "postgres://${jfs_user}@127.0.0.1:55476/juicefs_dev?sslmode=require&max_open_conns=4&max_idle_conns=1&max_life_time=3600" "$jfs_name" 'http://127.0.0.1:59000' 'us-east-1' "$jfs_bucket" "$jfs_prefix") || die 'unable to derive disposable host bootstrap fingerprint'
    full_fp=$(printf '%s' "juicefs-rig-full-v2:${bootstrap_fp}" | openssl dgst -sha256 -r | awk '{print $1}')
    storage_identity=$(juicefs_framed_sha256 'juicefs-storage-identity-v=1' '00000000-0000-4000-8000-000000000001' 'http://127.0.0.1:59000' "$jfs_bucket" "$jfs_prefix") || die 'unable to derive disposable storage identity'
    [[ "$bootstrap_fp" =~ ^[0-9a-f]{64}$ && "$full_fp" =~ ^[0-9a-f]{64}$ && "$storage_identity" =~ ^[0-9a-f]{64}$ ]] || die 'disposable JuiceFS fingerprints were invalid'
    write_private "$APP_STATE/bootstrap.fp" "$bootstrap_fp"
    write_private "$APP_STATE/fingerprint" "$full_fp"
    write_private "$APP_STATE/storage-identity.fp" "$storage_identity"
    umask 077
    cat >"$app_env" <<EOF
PT_PRODUCTION=0
PORT=57900
PT_HEALTH_PORT=57902
DATABASE_URL=postgres://${cp_user}:${cp_password}@127.0.0.1:55476/platinum_rig?sslmode=require
PT_DB_POOL_MAX=4
PT_DB_POOL_CONTROL_MAX=2
PT_DB_POOL_MONITOR=0
ADMIN_TOKEN=$(secret)
PT_ADMIN_ORG_ID=$ADMIN_ORG
PT_PUBLIC_API_URL=$API_URL
PT_PUBLIC_APP_ORIGIN=$WEB_URL
PT_JUICEFS_ENVIRONMENT=development
PT_JUICEFS_FILESYSTEM_NAME=$jfs_name
PT_JUICEFS_BOOTSTRAP_CONFIG_FINGERPRINT=$bootstrap_fp
EOF
    chmod 0600 "$app_env"
  fi
  # Older disposable state predates the storage-identity receipt field. Derive
  # the same non-secret hash on upgrade without rotating the CP database or
  # either host identity. This file contains only a SHA-256 identity proof.
  if [[ ! -e "$APP_STATE/storage-identity.fp" ]]; then
    local jfs_bucket jfs_prefix storage_identity
    jfs_bucket=$(read_compose_value JFS_BUCKET)
    jfs_prefix=$(read_compose_value JFS_PREFIX)
    # shellcheck source=../../scripts/juicefs-identity.sh
    source "$REPO_ROOT/infra/scripts/juicefs-identity.sh"
    storage_identity=$(juicefs_framed_sha256 'juicefs-storage-identity-v=1' '00000000-0000-4000-8000-000000000001' 'http://127.0.0.1:59000' "$jfs_bucket" "$jfs_prefix") || die 'unable to derive disposable storage identity'
    [[ "$storage_identity" =~ ^[0-9a-f]{64}$ ]] || die 'disposable storage identity was invalid'
    write_private "$APP_STATE/storage-identity.fp" "$storage_identity"
  fi
  require_private_file "$app_env"
  require_private_file "$APP_STATE/storage-identity.fp"
  for package in "$REPO_ROOT/apps/api" "$REPO_ROOT/apps/web"; do
    [[ -d "$package/node_modules" ]] || (cd "$package" && bun install --frozen-lockfile)
  done
  local python_env="$APP_STATE/python-sdk-venv"
  if [[ ! -x "$python_env/bin/python" ]]; then
    python3 -m venv "$python_env"
  fi
  if ! "$python_env/bin/python" -c 'import httpx, platinum' >/dev/null 2>&1; then
    umask 077
    "$python_env/bin/python" -m pip install --disable-pip-version-check -e "$REPO_ROOT/packages/sdk-py" >"$APP_STATE/python-install.log" 2>&1
    chmod 0600 "$APP_STATE/python-install.log"
  fi
  (set -a; . "$app_env"; set +a; cd "$REPO_ROOT/apps/api"; bun src/db/migrate.ts) >"$APP_STATE/migrate.log" 2>&1
  chmod 0600 "$APP_STATE/migrate.log"
  start_process() {
    local pidfile=$1 logfile=$2 needle=$3; shift 3
    if [[ -f "$pidfile" ]]; then
      local prior; prior=$(<"$pidfile")
      if [[ "$prior" =~ ^[0-9]+$ ]] && kill -0 "$prior" 2>/dev/null && [[ "$(ps -p "$prior" -o command= 2>/dev/null || true)" == *"$needle"* ]]; then return; fi
    fi
    umask 077
    "$@" >"$logfile" 2>&1 &
    printf '%s\n' "$!" >"$pidfile"; chmod 0600 "$pidfile" "$logfile"
  }
  start_process "$APP_STATE/api.pid" "$APP_STATE/api.log" 'src/server.ts' bash -c 'set -a; . "$1"; set +a; cd "$2/apps/api"; exec bun src/server.ts' _ "$app_env" "$REPO_ROOT"
  wait_http "$API_URL/health" 90
  start_process "$APP_STATE/web.pid" "$APP_STATE/web.log" 'next dev' bash -c 'cd "$1/apps/web"; NEXT_PUBLIC_API_ORIGIN="$2" NEXT_PUBLIC_SITE_URL="$3" exec bun run dev:lite -- -p 57901' _ "$REPO_ROOT" "$API_URL" "$WEB_URL"
  wait_http "$WEB_URL/dashboard" 120
}

wait_http() {
  local url=$1 limit=$2
  for _ in $(seq 1 "$limit"); do curl --fail --silent --show-error --connect-timeout 2 --max-time 5 "$url" >/dev/null 2>&1 && return 0; sleep 1; done
  die "local endpoint did not become ready within ${limit}s"
}
wait_operation() {
  local id=$1 requester=${2:-fixture} response state
  [[ "$id" =~ ^[A-Za-z0-9_-]+$ ]] || die 'operation id is invalid'
  [[ "$requester" == fixture || "$requester" == admin ]] || die 'operation requester must be fixture or admin'
  for _ in $(seq 1 180); do
    if [[ "$requester" == admin ]]; then
      response=$(admin_request "$API_URL/v1/volume-operations/$id?wait_ms=1000")
    else
      response=$(fixture_request "$API_URL/v1/volume-operations/$id?wait_ms=1000")
    fi
    state=$(jq -r '.state // empty' <<<"$response")
    [[ "$state" == succeeded ]] && return 0
    [[ "$state" != failed && "$state" != cancelled ]] || die "fixture operation ended $state"
  done
  die 'fixture operation timed out'
}
operation_id() {
  jq -er '.operation_id // .operation.operation_id // .operation.id // (if (.kind? and .id?) then .id else empty end)' <<<"$1"
}
write_curl_config() { local token_file=$1 output=$2; require_private_file "$token_file"; { printf 'header = "Authorization: Bearer '; tr -d '\r\n' <"$token_file"; printf '"\n'; } >"$output"; chmod 0600 "$output"; }
admin_request() { curl --config "$APP_STATE/admin.curl" --fail --silent --show-error --connect-timeout 5 --max-time 60 "$@"; }
fixture_request() {
  local response status code
  response=$(mktemp "$APP_STATE/fixture-response.XXXXXX")
  chmod 0600 "$response"
  if ! status=$(curl --config "$APP_STATE/fixture.curl" --silent --show-error --connect-timeout 5 --max-time 60 --output "$response" --write-out '%{http_code}' "$@"); then
    rm -f -- "$response"
    echo 'juicefs-rig app-rig: fixture API transport failed' >&2
    return 22
  fi
  if [[ "$status" =~ ^2[0-9][0-9]$ ]]; then
    cat "$response"
    rm -f -- "$response"
    return 0
  fi
  code=$(jq -r 'if (.code | type) == "string" and (.code | test("^[a-z0-9_]{1,80}$")) then .code else "unspecified" end' "$response" 2>/dev/null || printf unspecified)
  rm -f -- "$response"
  printf 'juicefs-rig app-rig: fixture API rejected request (HTTP %s, code=%s)\n' "$status" "$code" >&2
  return 22
}

# Bootstrap tokens expire and host API keys belong to one CP database. If the
# disposable platinum_rig DB has been recreated, only these app-rig-owned
# files are invalid. Do not reuse a 600s token or an old host key and turn a
# clean rerun into an opaque 401 loop.
discard_stale_host_simulator_auth() {
  local suffix pidfile pid command
  suffix=$1
  pidfile="$APP_STATE/host-$suffix.pid"
  if [[ -f "$pidfile" && ! -L "$pidfile" ]]; then
    pid=$(<"$pidfile")
    if [[ "$pid" =~ ^[0-9]+$ ]] && kill -0 "$pid" 2>/dev/null; then
      command=$(ps -p "$pid" -o command= 2>/dev/null || true)
      [[ "$command" == *"$ROOT/host-simulator.py"* ]] || die 'refusing to signal a non-rig host simulator'
      kill "$pid" 2>/dev/null || true
      for _ in $(seq 1 10); do kill -0 "$pid" 2>/dev/null || break; sleep 1; done
    fi
  fi
  rm -f -- "$APP_STATE/host-$suffix.pid" "$APP_STATE/host-$suffix.key" "$APP_STATE/host-$suffix.bootstrap" "$APP_STATE/host-$suffix.env"
}

seed_and_bootstrap_hosts() {
  local app_env="$APP_STATE/app.env" fixture_token="$APP_STATE/fixture.token" suffix
  [[ -e "$fixture_token" ]] || write_private "$fixture_token" "pt_live_rig$(openssl rand -hex 8)_$(openssl rand -hex 24)"
  require_private_file "$fixture_token"
  # Seed the pinned admin org first; it is required by PT_ADMIN_ORG_ID before
  # a bootstrap token can authenticate. Sandboxes are seeded only after their
  # two simulated host rows exist.
  (
    set -a; . "$app_env"; set +a
    export PT_JUICEFS_RIG_APP_ORG_ID="$APP_ORG" PT_JUICEFS_RIG_ADMIN_ORG_ID="$ADMIN_ORG"
    export PT_JUICEFS_RIG_HOST_A_ID="$HOST_A" PT_JUICEFS_RIG_HOST_B_ID="$HOST_B"
    export PT_JUICEFS_RIG_FIXTURE_TOKEN_FILE="$fixture_token" PT_JUICEFS_RIG_SEED_SANDBOXES=0
    cd "$REPO_ROOT"
    bun "$ROOT/app-rig-seed.ts"
  ) >"$APP_STATE/seed.log" 2>&1
  chmod 0600 "$APP_STATE/seed.log"
  write_private "$APP_STATE/admin.token" "$(grep '^ADMIN_TOKEN=' "$app_env" | cut -d= -f2-)"
  write_curl_config "$APP_STATE/admin.token" "$APP_STATE/admin.curl"
  write_curl_config "$fixture_token" "$APP_STATE/fixture.curl"
  # JuiceFS is additive beneath the existing persistent-volume namespace. A
  # retained developer database can hide this prerequisite, so enable the
  # master namespace explicitly and prove a truly fresh platinum_rig database.
  admin_request -X PUT -H 'Content-Type: application/json' --data '{"value":true}' "$API_URL/internal/admin/config/flags.volumes_enabled" >/dev/null
  admin_request -X PUT -H 'Content-Type: application/json' --data '{"juicefsVolumesEnabled":true,"juicefsMultiRwEnabled":true,"juicefsSnapshotsEnabled":true,"juicefsGitWorkspacesEnabled":true}' "$API_URL/internal/admin/juicefs/flags" >/dev/null
  for org in "$ADMIN_ORG" "$APP_ORG"; do
    admin_request -X PUT -H 'Content-Type: application/json' --data '{"grant":true,"limits":{"juicefsVolumeAllowRwMount":true,"juicefsVolumeMaxCount":4,"juicefsVolumeMaxSizeGiB":2,"juicefsVolumeMaxTotalGiB":4,"juicefsVolumeMaxInodes":256,"juicefsVolumeMaxSnapshotsPerVolume":2,"juicefsSnapshotMaxTotalGiB":4,"juicefsSnapshotMaxTotalInodes":256,"juicefsSnapshotRetentionDays":7,"juicefsVolumeMaxMountedPerSandbox":4,"juicefsVolumeMaxRwAttachments":2,"juicefsVolumeCreatePerMinute":10,"juicefsVolumeCreatePerHour":20,"juicefsVolumeSnapshotPerTenMinutes":10,"juicefsVolumeSnapshotPerDay":20,"juicefsGitProjectMaxCount":4,"juicefsGitProjectMaxSizeGiB":2,"juicefsGitProjectMaxTotalGiB":4,"juicefsGitProjectMaxInodes":256}}' "$API_URL/internal/admin/juicefs/orgs/$org" >/dev/null
  done
  local existing_hosts host_id key_file
  existing_hosts=$(admin_request "$API_URL/internal/admin/hosts.json")
  # Reconcile each fixture independently. An all-or-nothing reset loses the
  # still-valid key for host A when only host B failed to register; the next
  # bootstrap token then correctly receives 409 because A's database row is
  # already claimed. Preserve each exact row/key pair and reset only a missing
  # row. An existing row with no matching local key cannot be reclaimed safely
  # by design, so require the rig's scoped teardown instead of bypassing host
  # identity binding.
  for suffix in a b; do
    [[ "$suffix" == a ]] && host_id=$HOST_A || host_id=$HOST_B
    key_file="$APP_STATE/host-$suffix.key"
    if jq -e --arg id "$host_id" '.[] | select(.id == $id)' <<<"$existing_hosts" >/dev/null; then
      if [[ -s "$key_file" && ! -L "$key_file" && "$(file_mode "$key_file")" == 600 ]]; then
        continue
      fi
      die "fixture host $suffix exists without its private rig key; run app-rig.sh --stop before retrying"
    fi
    discard_stale_host_simulator_auth "$suffix"
  done
  for suffix in a b; do
    local response token_file
    token_file="$APP_STATE/host-$suffix.bootstrap"
    if [[ ! -s "$APP_STATE/host-$suffix.key" && ( ! -s "$token_file" || -L "$token_file" ) ]]; then
      rm -f -- "$token_file"
      response=$(admin_request -X POST -H 'Content-Type: application/json' --data "{\"label\":\"juicefs-rig-$suffix\",\"region\":\"fr-par\",\"ttl_seconds\":600}" "$API_URL/v1/admin/hosts/bootstrap-tokens")
      write_private "$token_file" "$(jq -er '.token_returned_once' <<<"$response")"
    fi
  done
  local uuid bootstrap_fp fp
  uuid=$("$ROOT/app-filesystem-uuid.sh")
  [[ "$uuid" =~ ^[0-9a-f-]{8,128}$ ]] || die 'rig filesystem UUID was invalid'
  write_private "$APP_STATE/filesystem.uuid" "$uuid"
  bootstrap_fp=$(<"$APP_STATE/bootstrap.fp")
  fp=$(<"$APP_STATE/fingerprint")
  [[ "$bootstrap_fp" =~ ^[0-9a-f]{64}$ && "$fp" =~ ^[0-9a-f]{64}$ ]] || die 'local non-secret JuiceFS fingerprints were invalid'
  write_private "$APP_STATE/bootstrap.fp" "$bootstrap_fp"; write_private "$APP_STATE/fingerprint" "$fp"
  start_simulator a "$HOST_A" 203.0.113.10 "$SANDBOX_A"
  start_simulator b "$HOST_B" 203.0.113.11 "$SANDBOX_B"
  wait_hosts_registered
  (
    set -a; . "$app_env"; set +a
    export PT_JUICEFS_RIG_APP_ORG_ID="$APP_ORG" PT_JUICEFS_RIG_ADMIN_ORG_ID="$ADMIN_ORG"
    export PT_JUICEFS_RIG_HOST_A_ID="$HOST_A" PT_JUICEFS_RIG_HOST_B_ID="$HOST_B"
    export PT_JUICEFS_RIG_FIXTURE_TOKEN_FILE="$fixture_token" PT_JUICEFS_RIG_SEED_SANDBOXES=1
    cd "$REPO_ROOT"
    bun "$ROOT/app-rig-seed.ts"
  ) >>"$APP_STATE/seed.log" 2>&1
  : >"$APP_STATE/sandboxes.ready"; chmod 0600 "$APP_STATE/sandboxes.ready"
  local bootstrap bootstrap_id bootstrap_state
  bootstrap=$(admin_request -X POST -H 'Idempotency-Key: app-rig-bootstrap' "$API_URL/internal/admin/volumes/bootstrap")
  bootstrap_state=$(jq -r '.state // empty' <<<"$bootstrap")
  if [[ "$bootstrap_state" != ready ]]; then
    bootstrap_id=$(jq -er '.operation_id // .id' <<<"$bootstrap")
    wait_operation "$bootstrap_id" admin
  fi
  : >"$APP_STATE/capable"; chmod 0600 "$APP_STATE/capable"
  wait_hosts_compatible
}

start_simulator() {
  local suffix host ip sandbox config pid
  suffix=$1
  host=$2
  ip=$3
  sandbox=$4
  config="$APP_STATE/host-$suffix.env"
  pid="$APP_STATE/host-$suffix.pid"
  if [[ -f "$pid" ]] && kill -0 "$(<"$pid")" 2>/dev/null; then return; fi
  umask 077
  cat >"$config" <<EOF
API_URL=$API_URL
HOST_ID=$host
PUBLIC_IP=$ip
HOST_KEY_FILE=$APP_STATE/host-$suffix.key
HOST_BOOTSTRAP_TOKEN_FILE=$APP_STATE/host-$suffix.bootstrap
CAPABILITY_FILE=$APP_STATE/capable
FINGERPRINT_FILE=$APP_STATE/fingerprint
BOOTSTRAP_FINGERPRINT_FILE=$APP_STATE/bootstrap.fp
CONFIG_FINGERPRINT_FILE=$APP_STATE/fingerprint
STORAGE_IDENTITY_FILE=$APP_STATE/storage-identity.fp
RECEIPT_FILE=$APP_STATE/host-$suffix-receipts.json
FILESYSTEM_UUID_FILE=$APP_STATE/filesystem.uuid
OWNED_SANDBOX_ID=$sandbox
SANDBOX_READY_FILE=$APP_STATE/sandboxes.ready
EOF
  chmod 0600 "$config"
  python3 "$ROOT/host-simulator.py" --config "$config" >"$APP_STATE/host-$suffix.log" 2>&1 &
  printf '%s\n' "$!" >"$pid"; chmod 0600 "$pid" "$APP_STATE/host-$suffix.log"
}
wait_hosts_registered() {
  for _ in $(seq 1 60); do
    admin_request "$API_URL/internal/admin/hosts.json" | jq -e --arg a "$HOST_A" --arg b "$HOST_B" '[.[] | select((.id == $a or .id == $b) and .state == "ready")] | length == 2' >/dev/null && return 0
    sleep 1
  done
  die 'two fixture host simulators did not register'
}
wait_hosts_compatible() {
  for _ in $(seq 1 90); do
    admin_request "$API_URL/internal/admin/juicefs.json" | jq -e --arg a "$HOST_A" --arg b "$HOST_B" '.expected_fingerprint_recorded == true and ([.hosts[] | select((.id == $a or .id == $b) and .compatibility == "compatible")] | length == 2)' >/dev/null && return 0
    sleep 1
  done
  die 'two fixture simulators did not reach compatible JuiceFS health'
}

run_public_phase() {
  local run_id="app-rig-$(date +%s)-$$" create volume op attach usage checkpoint deleted
  local volume_mount_a="/mnt/juicefs-$run_id-a" volume_mount_b="/mnt/juicefs-$run_id-b"
  local git_mount_a="/mnt/git-$run_id-a" git_mount_b="/mnt/git-$run_id-b"
  create=$(fixture_request -X POST -H 'Content-Type: application/json' -H "Idempotency-Key: $run_id-create" --data "{\"name\":\"$run_id\",\"type\":\"shared\",\"driver\":\"juicefs\",\"size_gb\":1,\"inode_quota\":128}" "$API_URL/v1/volumes")
  volume=$(jq -er '.id' <<<"$create"); op=$(operation_id "$create"); wait_operation "$op"
  fixture_request "$API_URL/v1/volumes" | jq -e --arg id "$volume" 'map(select(.id == $id and .driver == "juicefs")) | length == 1' >/dev/null
  (cd "$REPO_ROOT" && PT_API_URL="$API_URL" PT_TOKEN="$(<"$APP_STATE/fixture.token")" bun -e 'import { Platinum } from "./packages/sdk-ts/src/index.ts"; await new Platinum().volumes.list()') >/dev/null
  (cd "$REPO_ROOT" && PYTHONPATH="$REPO_ROOT/packages/sdk-py" PT_API_URL="$API_URL" PT_TOKEN="$(<"$APP_STATE/fixture.token")" "$APP_STATE/python-sdk-venv/bin/python" -c 'from platinum import Platinum; Platinum().volumes.list()') >/dev/null
  (cd "$REPO_ROOT" && PT_API_URL="$API_URL" PT_TOKEN="$(<"$APP_STATE/fixture.token")" bun packages/cli/src/main.ts volume list) >/dev/null
  (cd "$REPO_ROOT" && PT_API_URL="$API_URL" PT_TOKEN="$(<"$APP_STATE/fixture.token")" bun -e 'import { Platinum } from "./packages/sdk-ts/src/index.ts"; import { buildServer } from "./packages/mcp/src/server.ts"; import { Client } from "./packages/mcp/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js"; import { InMemoryTransport } from "./packages/mcp/node_modules/@modelcontextprotocol/sdk/dist/esm/inMemory.js"; const [cT,sT]=InMemoryTransport.createLinkedPair(); const s=buildServer(new Platinum()); await s.connect(sT); const c=new Client({name:"app-rig",version:"1"}); await c.connect(cT); const r=await c.callTool({name:"volume_list",arguments:{}}); if(r.isError) throw new Error("MCP volume_list failed"); await c.close();') >/dev/null
  for spec in "$SANDBOX_A:$volume_mount_a:rw:a" "$SANDBOX_B:$volume_mount_b:ro:b"; do
    IFS=: read -r sandbox mount access suffix <<<"$spec"
    attach=$(fixture_request -X POST -H 'Content-Type: application/json' -H "Idempotency-Key: $run_id-attach-$suffix" --data "{\"sandbox_id\":\"$sandbox\",\"mount_path\":\"$mount\",\"subpath\":\"\",\"mode\":\"$access\"}" "$API_URL/v1/volumes/$volume/attach")
    wait_operation "$(operation_id "$attach")"
  done
  usage=$(fixture_request -X POST -H "Idempotency-Key: $run_id-usage" "$API_URL/v1/volumes/$volume/usage/reconcile"); wait_operation "$(operation_id "$usage")"
  for spec in "$SANDBOX_B:$volume_mount_b:b" "$SANDBOX_A:$volume_mount_a:a"; do
    IFS=: read -r sandbox mount suffix <<<"$spec"
    attach=$(fixture_request -X POST -H 'Content-Type: application/json' -H "Idempotency-Key: $run_id-detach-$suffix" --data "{\"sandbox_id\":\"$sandbox\",\"mount_path\":\"$mount\"}" "$API_URL/v1/volumes/$volume/detach")
    wait_operation "$(operation_id "$attach")"
  done
  checkpoint=$(fixture_request -X POST -H "Idempotency-Key: $run_id-checkpoint" "$API_URL/v1/volumes/$volume/snapshots"); wait_operation "$(operation_id "$checkpoint")"
  local snapshot deleted
  snapshot=$(jq -er '.id' <<<"$checkpoint")
  deleted=$(fixture_request -X DELETE -H "Idempotency-Key: $run_id-snapshot-delete" "$API_URL/v1/volumes/$volume/snapshots/$snapshot")
  wait_operation "$(operation_id "$deleted")"
  # CP/API simulation only: this drives public Git v1 lifecycle, replay, read
  # and tenant-conflict contracts. host-simulator intentionally returns bounded
  # receipts; verify.sh separately proves real CE Git worktree semantics.
  local project="jgit_${run_id//-/_}" git_a git_b workspace_a workspace_b checkpoint_a checkpoint_b merge usage
  git_a=$(fixture_request -X POST -H 'Content-Type: application/json' -H "Idempotency-Key: $run_id-git-a" --data "$(jq -cn --arg project "$project" --arg sandbox "$SANDBOX_A" --arg mount "$git_mount_a" '{project_id:$project,sandbox_id:$sandbox,branch:"branch-a",mount_path:$mount}')" "$API_URL/v1/volumes/$volume/git/workspaces")
  workspace_a=$(jq -er '.workspace_id' <<<"$git_a"); wait_operation "$(operation_id "$git_a")"
  git_a=$(fixture_request -X POST -H 'Content-Type: application/json' -H "Idempotency-Key: $run_id-git-a" --data "$(jq -cn --arg project "$project" --arg sandbox "$SANDBOX_A" --arg mount "$git_mount_a" '{project_id:$project,sandbox_id:$sandbox,branch:"branch-a",mount_path:$mount}')" "$API_URL/v1/volumes/$volume/git/workspaces")
  [[ "$(jq -er '.workspace_id' <<<"$git_a")" == "$workspace_a" ]] || die 'Git workspace idempotency replay changed workspace identity'
  for endpoint in status diff log branches; do fixture_request "$API_URL/v1/git-workspaces/$workspace_a/$endpoint" | jq -e . >/dev/null; done
  checkpoint_a=$(fixture_request -X POST -H 'Content-Type: application/json' -H "Idempotency-Key: $run_id-git-checkpoint-a" --data '{"message":"simulated branch-a checkpoint"}' "$API_URL/v1/git-workspaces/$workspace_a/checkpoints")
  wait_operation "$(operation_id "$checkpoint_a")"
  usage=$(fixture_request -X POST -H 'Content-Type: application/json' -H "Idempotency-Key: $run_id-git-usage" --data '{}' "$API_URL/v1/git-projects/$project/usage/reconcile")
  wait_operation "$(operation_id "$usage")"
  fixture_request "$API_URL/v1/git-projects" | jq -e --arg id "$project" 'map(select(.id == $id and (.logical_bytes | type) == "number" and (.logical_inodes | type) == "number")) | length == 1' >/dev/null
  local checkpoint_a_operation
  checkpoint_a_operation=$(operation_id "$checkpoint_a")
  git_a=$(fixture_request -X POST -H 'Content-Type: application/json' -H "Idempotency-Key: $run_id-git-checkpoint-a" --data '{"message":"simulated branch-a checkpoint"}' "$API_URL/v1/git-workspaces/$workspace_a/checkpoints")
  [[ "$(operation_id "$git_a")" == "$checkpoint_a_operation" ]] || die 'Git checkpoint idempotency replay changed operation identity'
  local head_a
  head_a=$(fixture_request "$API_URL/v1/git-workspaces/$workspace_a" | jq -er '.head_commit')
  git_b=$(fixture_request -X POST -H 'Content-Type: application/json' -H "Idempotency-Key: $run_id-git-b" --data "$(jq -cn --arg project "$project" --arg sandbox "$SANDBOX_B" --arg base "$head_a" --arg mount "$git_mount_b" '{project_id:$project,sandbox_id:$sandbox,branch:"branch-b",base_commit:$base,mount_path:$mount}')" "$API_URL/v1/volumes/$volume/git/workspaces")
  workspace_b=$(jq -er '.workspace_id' <<<"$git_b"); wait_operation "$(operation_id "$git_b")"
  checkpoint_b=$(fixture_request -X POST -H 'Content-Type: application/json' -H "Idempotency-Key: $run_id-git-checkpoint-b" --data '{"message":"simulated branch-b checkpoint"}' "$API_URL/v1/git-workspaces/$workspace_b/checkpoints")
  wait_operation "$(operation_id "$checkpoint_b")"
  merge=$(fixture_request -X POST -H 'Content-Type: application/json' -H "Idempotency-Key: $run_id-git-merge-a" --data '{"source_branch":"branch-a","target_branch":"main","message":"simulated merge"}' "$API_URL/v1/git-projects/$project/merge")
  wait_operation "$(operation_id "$merge")"
  merge=$(fixture_request -X POST -H 'Content-Type: application/json' -H "Idempotency-Key: $run_id-git-merge-b" --data '{"source_branch":"branch-b","target_branch":"main","message":"simulated expected conflict"}' "$API_URL/v1/git-projects/$project/merge")
  wait_operation "$(operation_id "$merge")"
  fixture_request "$API_URL/v1/git-projects/$project/merges" | jq -e 'map(select(.state == "conflicted" and .conflict_code == "git_conflict")) | length == 1' >/dev/null
  checkpoint_a=$(jq -er '.checkpoint_id' <<<"$checkpoint_a")
  checkpoint_b=$(fixture_request -X POST -H 'Content-Type: application/json' -H "Idempotency-Key: $run_id-git-restore-a" --data "$(jq -cn --arg checkpoint "$checkpoint_a" '{checkpoint_id:$checkpoint}')" "$API_URL/v1/git-workspaces/$workspace_a/restore")
  wait_operation "$(operation_id "$checkpoint_b")"
  for workspace in "$workspace_b" "$workspace_a"; do
    deleted=$(fixture_request -X DELETE -H 'Content-Type: application/json' -H "Idempotency-Key: $run_id-git-delete-$workspace" --data '{"retention_days":0}' "$API_URL/v1/git-workspaces/$workspace")
    wait_operation "$(operation_id "$deleted")"
  done
  deleted=$(fixture_request -X DELETE -H "Idempotency-Key: $run_id-git-project-delete" "$API_URL/v1/git-projects/$project")
  wait_operation "$(operation_id "$deleted")"
  deleted=$(fixture_request -X DELETE -H "Idempotency-Key: $run_id-delete" "$API_URL/v1/volumes/$volume")
  wait_operation "$(operation_id "$deleted")"
  printf 'app-rig public phase: local CP/dashboard and two host-command simulators passed, including Git-v1 CP contract simulation; no guest/virtiofs/Git filesystem claim\n'
}

if [[ "$mode" == --status ]]; then
  state_ok
  require_private_file "$APP_STATE/admin.curl"
  admin_request "$API_URL/health" | jq -e '.status == "ok"' >/dev/null
  admin_request "$API_URL/internal/admin/juicefs.json" | jq -e --arg a "$HOST_A" --arg b "$HOST_B" '[.hosts[] | select((.id == $a or .id == $b) and .compatibility == "compatible")] | length == 2' >/dev/null
  curl --fail --silent --show-error "$WEB_URL/dashboard" >/dev/null
  printf 'app-rig status: local CP/dashboard plus two host simulators healthy (simulation only)\n'
  exit 0
fi

start_local
seed_and_bootstrap_hosts
[[ "$mode" == --run ]] && run_public_phase
printf 'app-rig start: local CP/dashboard and two host-command simulators are ready (simulation only)\n'
