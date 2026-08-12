#!/usr/bin/env bash
# Agent-1 PostgreSQL WAL archive + point-in-time restore drill.
#
# The install action enables continuous WAL archiving to the lane's existing,
# isolated Scaleway S3 namespace and schedules a daily physical base backup.
# The verify action restores into a disposable second data directory/socket,
# never over the live cluster, and proves a named restore point includes the
# last known-good transaction while excluding a later corruption surrogate.

set -euo pipefail

ACTION="${1:-}"
WALG_VERSION="v3.0.8"
WALG_SHA256="342574292b1907af738d48ff2d1d771ad90a63e441b40a85208022144253f6b8"
PG_VERSION="16"
PG_CLUSTER="main"
PG_DATA="/var/lib/postgresql/${PG_VERSION}/${PG_CLUSTER}"
PG_CONF_DIR="/etc/postgresql/${PG_VERSION}/${PG_CLUSTER}"
WALG_ENV="/etc/platinum/wal-g.env"
WALG_WRAPPER="/usr/local/sbin/platinum-walg"
BACKUP_WRAPPER="/usr/local/sbin/platinum-postgres-basebackup"
BACKUP_UNIT="platinum-postgres-basebackup.service"
LOCK_FILE="/run/postgresql/platinum-postgres-pitr.lock"
DB_NAME="platinum_agent1"
PITR_RUN_ID=""
PITR_RESTORE_DIR=""
PITR_RESTORE_LOG=""

die() { echo "postgres-pitr: $*" >&2; exit 1; }
log() { echo "postgres-pitr: $*" >&2; }

cleanup_verify() {
  if [ -n "$PITR_RESTORE_DIR" ] && [ -s "$PITR_RESTORE_DIR/postmaster.pid" ]; then
    sudo -u postgres /usr/lib/postgresql/$PG_VERSION/bin/pg_ctl -D "$PITR_RESTORE_DIR" -m immediate stop >/dev/null 2>&1 || true
  fi
  if [ -n "$PITR_RUN_ID" ]; then
    sudo -u postgres psql -d "$DB_NAME" -v ON_ERROR_STOP=1 -qAtc \
      "delete from pt_bench.pitr_markers where run_id = '$PITR_RUN_ID'" >/dev/null 2>&1 || true
  fi
  [ -z "$PITR_RESTORE_DIR" ] || rm -rf "$PITR_RESTORE_DIR"
  [ -z "$PITR_RESTORE_LOG" ] || rm -f "$PITR_RESTORE_LOG"
}

[ "$(id -u)" -eq 0 ] || die "run as root"
[ "$ACTION" = install ] || [ "$ACTION" = verify ] || die "usage: $0 install|verify"
[ "$(hostname -s)" = agent1-cp ] || die "refusing non-agent1 control plane: $(hostname -s)"

env_value() {
  python3 - "$1" <<'PY'
import shlex
import sys

key = sys.argv[1]
with open('/etc/platinum.env', encoding='utf-8') as handle:
    for raw in handle:
        line = raw.strip()
        if not line or line.startswith('#') or '=' not in line:
            continue
        found, value = line.split('=', 1)
        if found != key:
            continue
        try:
            parsed = shlex.split(value, posix=True)
            print(parsed[0] if len(parsed) == 1 else value)
        except ValueError:
            print(value)
        raise SystemExit(0)
raise SystemExit(1)
PY
}

[ "$(env_value PT_PUBLIC_API_URL 2>/dev/null || true)" = https://agent1-api.platinum.dev ] \
  || die "agent1 public API URL not present in /etc/platinum.env"

install_walg() {
  if [ -x /usr/local/bin/wal-g ] && /usr/local/bin/wal-g --version 2>&1 | grep -Fq "$WALG_VERSION"; then
    return
  fi
  local tmp asset base
  tmp=$(mktemp -d)
  asset="wal-g-pg-24.04-amd64"
  base="https://github.com/wal-g/wal-g/releases/download/${WALG_VERSION}"
  curl -fsSL "${base}/${asset}" -o "$tmp/$asset"
  printf '%s  %s\n' "$WALG_SHA256" "$tmp/$asset" | sha256sum -c - >/dev/null
  install -m 0755 "$tmp/$asset" /usr/local/bin/wal-g
  rm -rf "$tmp"
}

write_config() {
  local endpoint region bucket prefix access secret walg_prefix
  endpoint=$(env_value PT_S3_ENDPOINT) || die "PT_S3_ENDPOINT missing"
  region=$(env_value PT_S3_REGION) || die "PT_S3_REGION missing"
  bucket=$(env_value PT_S3_BUCKET) || die "PT_S3_BUCKET missing"
  prefix=$(env_value PT_S3_PREFIX) || die "PT_S3_PREFIX missing"
  access=$(env_value PT_S3_ACCESS_KEY) || die "PT_S3_ACCESS_KEY missing"
  secret=$(env_value PT_S3_SECRET_KEY) || die "PT_S3_SECRET_KEY missing"
  prefix="${prefix#/}"; prefix="${prefix%/}"
  walg_prefix="s3://${bucket}/${prefix:+${prefix}/}postgresql"

  install -d -m 0750 -o root -g postgres /etc/platinum
  umask 027
  {
    printf 'WALG_S3_PREFIX=%q\n' "$walg_prefix"
    printf 'AWS_ENDPOINT=%q\n' "$endpoint"
    printf 'AWS_REGION=%q\n' "$region"
    printf 'AWS_ACCESS_KEY_ID=%q\n' "$access"
    printf 'AWS_SECRET_ACCESS_KEY=%q\n' "$secret"
    printf 'AWS_S3_FORCE_PATH_STYLE=true\n'
    printf 'WALG_COMPRESSION_METHOD=zstd\n'
    printf 'PGHOST=/var/run/postgresql\nPGPORT=5432\nPGUSER=postgres\nPGDATABASE=postgres\n'
  } > "$WALG_ENV"
  chown root:postgres "$WALG_ENV"
  chmod 0640 "$WALG_ENV"
  install -m 0660 -o postgres -g postgres /dev/null "$LOCK_FILE"

  cat > "$WALG_WRAPPER" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
set -a
# shellcheck disable=SC1091
source /etc/platinum/wal-g.env
set +a
exec /usr/local/bin/wal-g "$@"
EOF
  chmod 0755 "$WALG_WRAPPER"

  cat > "$BACKUP_WRAPPER" <<EOF
#!/usr/bin/env bash
set -euo pipefail
exec 9>${LOCK_FILE}
flock -n 9 || { echo 'a PostgreSQL backup or restore drill is already running' >&2; exit 75; }
${WALG_WRAPPER} backup-push ${PG_DATA}
${WALG_WRAPPER} delete retain FULL 7 --confirm
EOF
  chmod 0755 "$BACKUP_WRAPPER"
}

configure_postgres() {
  install -d -m 0755 "$PG_CONF_DIR/conf.d"
  cat > "$PG_CONF_DIR/conf.d/90-platinum-pitr.conf" <<EOF
# Platinum agent1 continuous remote durability. Managed by infra/postgres-pitr.sh.
archive_mode = on
archive_command = '${WALG_WRAPPER} wal-push "%p"'
archive_timeout = '60s'
wal_level = replica
EOF
  chown postgres:postgres "$PG_CONF_DIR/conf.d/90-platinum-pitr.conf"
  chmod 0644 "$PG_CONF_DIR/conf.d/90-platinum-pitr.conf"

  cat > /etc/systemd/system/$BACKUP_UNIT <<EOF
[Unit]
Description=Platinum PostgreSQL physical base backup to lane-isolated S3
After=network-online.target postgresql.service
Wants=network-online.target

[Service]
Type=oneshot
User=postgres
Group=postgres
ExecStart=${BACKUP_WRAPPER}
Nice=10
IOSchedulingClass=best-effort
IOSchedulingPriority=7
EOF
  cat > /etc/systemd/system/platinum-postgres-basebackup.timer <<'EOF'
[Unit]
Description=Daily Platinum PostgreSQL physical base backup

[Timer]
OnCalendar=*-*-* 02:17:00 UTC
RandomizedDelaySec=30m
Persistent=true

[Install]
WantedBy=timers.target
EOF
  systemctl daemon-reload
  systemctl enable --now platinum-postgres-basebackup.timer >/dev/null

  if [ "$(sudo -u postgres psql -Atqc 'show archive_mode')" != on ]; then
    log "restarting PostgreSQL once to enable archive_mode"
    systemctl restart postgresql
  else
    systemctl reload postgresql
  fi
  [ "$(sudo -u postgres psql -Atqc 'show archive_mode')" = on ] || die "archive_mode did not enable"
}

wait_for_archive() {
  local before_fail target deadline archived failures
  before_fail=$(sudo -u postgres psql -Atqc 'select failed_count from pg_stat_archiver')
  target=$(sudo -u postgres psql -Atqc "select pg_walfile_name(pg_switch_wal())")
  deadline=$((SECONDS + 90))
  while [ "$SECONDS" -lt "$deadline" ]; do
    read -r archived failures < <(sudo -u postgres psql -AtF ' ' -c \
      "select coalesce(last_archived_wal,''), failed_count from pg_stat_archiver")
    if [ -n "$archived" ] && [[ "$archived" > "$target" || "$archived" = "$target" ]]; then
      [ "$failures" = "$before_fail" ] || die "WAL archiver failure count increased"
      return
    fi
    sleep 1
  done
  die "WAL segment $target was not archived within 90s"
}

install_action() {
  install_walg
  write_config
  configure_postgres
  sudo -u postgres "$WALG_WRAPPER" backup-list >/dev/null
  wait_for_archive
  systemctl start "$BACKUP_UNIT"
  systemctl is-failed --quiet "$BACKUP_UNIT" && die "initial base backup failed"
  log "continuous WAL archive and daily base backup are active"
}

verify_action() {
  [ "$(sudo -u postgres psql -Atqc 'show archive_mode')" = on ] || die "archive_mode is not on"
  systemctl is-enabled --quiet platinum-postgres-basebackup.timer || die "base-backup timer disabled"
  [ -x "$WALG_WRAPPER" ] || die "WAL-G wrapper missing"

  exec 9>"$LOCK_FILE"
  flock -n 9 || die "a PostgreSQL backup or restore drill is already running"

  local run_id restore_name restore_dir restore_log started_ms backup_started_ms backup_sec
  local restore_started_ms restore_sec archive_started_ms archive_lag_ms pre_count post_count
  run_id="$(date -u +%Y%m%d%H%M%S)-$$"
  restore_name="pt_pitr_${run_id//-/_}"
  restore_dir=$(mktemp -d /var/lib/postgresql/pt-pitr-verify.XXXXXX)
  restore_log="$restore_dir.restore.log"
  PITR_RUN_ID="$run_id"
  PITR_RESTORE_DIR="$restore_dir"
  PITR_RESTORE_LOG="$restore_log"
  chown postgres:postgres "$restore_dir"
  started_ms=$(date +%s%3N)

  trap cleanup_verify EXIT

  sudo -u postgres psql -d "$DB_NAME" -v ON_ERROR_STOP=1 -qAt <<'SQL'
create schema if not exists pt_bench;
create table if not exists pt_bench.pitr_markers (
  run_id text not null,
  phase text not null,
  inserted_at timestamptz not null default clock_timestamp(),
  primary key (run_id, phase)
);
SQL

  backup_started_ms=$(date +%s%3N)
  sudo -u postgres "$WALG_WRAPPER" backup-push "$PG_DATA" >/dev/null
  backup_sec=$(( $(date +%s%3N) - backup_started_ms ))

  sudo -u postgres psql -d "$DB_NAME" -v ON_ERROR_STOP=1 -qAtc \
    "insert into pt_bench.pitr_markers(run_id, phase) values ('$run_id', 'pre')"
  sudo -u postgres psql -d "$DB_NAME" -v ON_ERROR_STOP=1 -qAtc \
    "select pg_create_restore_point('$restore_name')" >/dev/null
  sleep 1
  sudo -u postgres psql -d "$DB_NAME" -v ON_ERROR_STOP=1 -qAtc \
    "insert into pt_bench.pitr_markers(run_id, phase) values ('$run_id', 'post')"
  archive_started_ms=$(date +%s%3N)
  wait_for_archive
  archive_lag_ms=$(( $(date +%s%3N) - archive_started_ms ))

  restore_started_ms=$(date +%s%3N)
  sudo -u postgres "$WALG_WRAPPER" backup-fetch "$restore_dir" LATEST >/dev/null
  cat > "$restore_dir/postgresql.conf" <<EOF
data_directory = '$restore_dir'
listen_addresses = ''
port = 55432
unix_socket_directories = '$restore_dir'
unix_socket_permissions = 0700
max_connections = 20
shared_buffers = '128MB'
restore_command = '${WALG_WRAPPER} wal-fetch "%f" "%p"'
recovery_target_name = '$restore_name'
recovery_target_action = 'promote'
hot_standby = off
EOF
  cat > "$restore_dir/pg_hba.conf" <<'EOF'
local all all peer
EOF
  touch "$restore_dir/recovery.signal"
  chown -R postgres:postgres "$restore_dir"
  sudo -u postgres /usr/lib/postgresql/$PG_VERSION/bin/pg_ctl -D "$restore_dir" \
    -l "$restore_log" -w -t 180 start >/dev/null
  local ready_deadline=$((SECONDS + 30))
  while [ "$SECONDS" -lt "$ready_deadline" ]; do
    sudo -u postgres /usr/lib/postgresql/$PG_VERSION/bin/pg_isready \
      -h "$restore_dir" -p 55432 -q && break
    sleep 0.2
  done
  sudo -u postgres /usr/lib/postgresql/$PG_VERSION/bin/pg_isready \
    -h "$restore_dir" -p 55432 -q || die "restored cluster did not promote within 30s"
  restore_sec=$(( $(date +%s%3N) - restore_started_ms ))

  pre_count=$(sudo -u postgres psql -h "$restore_dir" -p 55432 -d "$DB_NAME" -Atqc \
    "select count(*) from pt_bench.pitr_markers where run_id='$run_id' and phase='pre'")
  post_count=$(sudo -u postgres psql -h "$restore_dir" -p 55432 -d "$DB_NAME" -Atqc \
    "select count(*) from pt_bench.pitr_markers where run_id='$run_id' and phase='post'")
  [ "$pre_count" = 1 ] || die "restored cluster lost the pre-target marker"
  [ "$post_count" = 0 ] || die "restored cluster crossed the named recovery target"

  jq -n \
    --arg startedAt "$(date -u -d "@$((started_ms / 1000))" +%Y-%m-%dT%H:%M:%SZ)" \
    --arg restorePoint "$restore_name" \
    --argjson backupSec "$(awk -v ms="$backup_sec" 'BEGIN { printf "%.3f", ms/1000 }')" \
    --argjson archiveLagSec "$(awk -v ms="$archive_lag_ms" 'BEGIN { printf "%.3f", ms/1000 }')" \
    --argjson rtoSec "$(awk -v ms="$restore_sec" 'BEGIN { printf "%.3f", ms/1000 }')" \
    '{benchVersion:15,layer:"L3-durability",case:"e3-postgres-pitr",lane:"agent1",startedAt:$startedAt,restorePoint:$restorePoint,baseBackupSec:$backupSec,archiveLagSec:$archiveLagSec,rtoSec:$rtoSec,rpoSec:0,preTargetMarkerVerified:true,postTargetMarkerExcluded:true,invariantHeld:true,notes:["restore ran in a disposable second PostgreSQL data directory and Unix socket","RPO=0 for the benchmark-owned transaction stream: the named restore point retained the committed pre-target marker and excluded the later corruption surrogate"]}'
}

if [ "$ACTION" = install ]; then install_action; else verify_action; fi
