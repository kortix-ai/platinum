#!/usr/bin/env bash
set -euo pipefail

readonly PROJECT='pt-juicefs-rig-20260828'
readonly MARKER="$PROJECT"
RIG_ROOT=$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
STATE="$RIG_ROOT/.state"
# shellcheck source=lib.sh
source "$RIG_ROOT/lib.sh"

die() { echo "juicefs-rig start: $*" >&2; exit 64; }
[[ "$RIG_ROOT" == */infra/test/juicefs-rig ]] || die 'refusing to run outside infra/test/juicefs-rig'
[[ "$STATE" == "$RIG_ROOT/.state" && "$(dirname -- "$STATE")" == "$RIG_ROOT" ]] || die 'unsafe state path'
command -v docker >/dev/null || die 'Docker is required'
command -v openssl >/dev/null || die 'openssl is required for local-only TLS material'
docker compose version >/dev/null || die 'Docker Compose v2 is required'

# Builds, PostgreSQL, and MinIO need workspace even though the quota test uses
# sparse logical data. Refuse early instead of leaving Docker/containerd in an
# EIO state on a nearly full workstation.
free_kib=$(df -Pk "$RIG_ROOT" | awk 'NR == 2 { print $4 }')
[[ "$free_kib" =~ ^[0-9]+$ && "$free_kib" -ge $((512 * 1024)) ]] \
  || die 'at least 512 MiB of free local disk is required for the disposable rig'

compose() { juicefs_rig_compose --project-name "$PROJECT" --project-directory "$RIG_ROOT" -f "$RIG_ROOT/compose.yaml" "$@"; }

ensure_state() {
  if [[ -e "$STATE" && ! -d "$STATE" ]]; then die 'state path exists but is not a directory'; fi
  install -d -m 0700 "$STATE" "$STATE/tls"
  [[ ! -L "$STATE" && ! -L "$STATE/tls" ]] || die 'state path must not be symlinked'
  juicefs_rig_require_mode "$STATE" 700 || die 'state directory is not mode 0700'
  juicefs_rig_require_mode "$STATE/tls" 700 || die 'TLS directory is not mode 0700'
  if [[ -e "$STATE/rig-id" ]]; then
    [[ ! -L "$STATE/rig-id" && "$(<"$STATE/rig-id")" == "$MARKER" ]] || die 'state marker does not belong to this fixed rig'
  else
    printf '%s\n' "$MARKER" >"$STATE/rig-id"
    chmod 0600 "$STATE/rig-id"
  fi
}

secret() { openssl rand -hex 24; }

ensure_secrets() {
  local env="$STATE/compose.env"
  if [[ -e "$env" ]]; then
    [[ ! -L "$env" ]] && juicefs_rig_require_mode "$env" 600 || die 'existing local secrets file is unsafe'
    # Additive migration for a rig state created before the app-rig had its
    # own database.  Never reuse the JuiceFS metadata role for CP tables.
    if ! grep -qx 'CP_DB_USER=platinum_rig' "$env" || ! grep -q '^CP_DB_PASSWORD=.' "$env"; then
      umask 077
      {
        printf 'CP_DB_USER=platinum_rig\n'
        printf 'CP_DB_PASSWORD=%s\n' "$(secret)"
      } >>"$env"
      chmod 0600 "$env"
    fi
    return
  fi
  umask 077
  {
    printf 'POSTGRES_USER=rig_admin\n'
    printf 'POSTGRES_PASSWORD=%s\n' "$(secret)"
    printf 'JFS_DB_USER=juicefs_rig\n'
    printf 'JFS_DB_PASSWORD=%s\n' "$(secret)"
    # The app-rig owns a second database and role.  It must never point the
    # control-plane schema at JuiceFS metadata, even in this disposable lab.
    printf 'CP_DB_USER=platinum_rig\n'
    printf 'CP_DB_PASSWORD=%s\n' "$(secret)"
    printf 'MINIO_ROOT_USER=rig_minio\n'
    printf 'MINIO_ROOT_PASSWORD=%s\n' "$(secret)"
    printf 'MINIO_ENDPOINT=http://minio:9000\n'
    printf 'JFS_BUCKET=pt-juicefs-rig-20260828\n'
    # CE 1.4.1 uses the filesystem name as the actual S3/MinIO object-key
    # prefix. Keep the explicit policy/fingerprint field identical rather
    # than pretending a third --bucket path segment is enforced.
    printf 'JFS_FILESYSTEM_NAME=platinum-juicefs-rig-20260828\n'
    printf 'JFS_PREFIX=platinum-juicefs-rig-20260828\n'
    # JuiceFS CE 1.4.1's registered metadata driver is `postgres`, not the
    # URI synonym `postgresql`; keep this fixed to the tested binary contract.
    printf 'JFS_META_URL=postgres://juicefs_rig@postgres:5432/juicefs_dev?sslmode=require&max_open_conns=4&max_idle_conns=1&max_life_time=3600\n'
  } >"$env"
  chmod 0600 "$env"
}

ensure_tls() {
  local cert="$STATE/tls/server.crt" key="$STATE/tls/server.key"
  if [[ -e "$cert" || -e "$key" ]]; then
    [[ -s "$cert" && -s "$key" && ! -L "$cert" && ! -L "$key" ]] || die 'existing TLS material is incomplete or symlinked'
    juicefs_rig_require_mode "$key" 600 || die 'existing TLS key is not mode 0600'
    return
  fi
  umask 077
  openssl req -x509 -newkey rsa:2048 -nodes -sha256 -days 7 \
    -subj '/CN=juicefs-rig-postgres' \
    -keyout "$key" -out "$cert" >/dev/null 2>&1
  chmod 0600 "$key"
  chmod 0644 "$cert"
}

ensure_state
ensure_secrets
ensure_tls

# macOS cannot prove KVM/virtiofs guest behavior. Compose will use its Linux
# client containers instead; verify.sh records this platform fact explicitly.
if [[ "$(uname -s)" == Darwin || ! -e /dev/kvm ]]; then
  printf 'platform=container-substitute-no-kvm\n' >"$STATE/platform"
else
  printf 'platform=kvm-available-but-not-used-by-this-rig\n' >"$STATE/platform"
fi
chmod 0600 "$STATE/platform"

compose up --detach --build --wait --wait-timeout 240
# Fresh initialization creates this in postgres-init.sh. The idempotent
# in-container check also upgrades a retained, exact-labeled rig state without
# mixing CP tables into juicefs_dev.
compose exec -T postgres sh /opt/rig/postgres-ensure-app.sh
"$RIG_ROOT/status.sh"
