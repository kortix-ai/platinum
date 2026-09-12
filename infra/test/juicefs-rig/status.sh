#!/usr/bin/env bash
set -euo pipefail

readonly PROJECT='pt-juicefs-rig-20260828'
RIG_ROOT=$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
STATE="$RIG_ROOT/.state"
# shellcheck source=lib.sh
source "$RIG_ROOT/lib.sh"

die() { echo "juicefs-rig status: $*" >&2; exit 64; }
[[ "$RIG_ROOT" == */infra/test/juicefs-rig ]] || die 'refusing to run outside infra/test/juicefs-rig'
[[ -f "$STATE/rig-id" && ! -L "$STATE/rig-id" && "$(<"$STATE/rig-id")" == "$PROJECT" ]] || die 'fixed rig state marker is absent or mismatched'
compose() { juicefs_rig_compose --project-name "$PROJECT" --project-directory "$RIG_ROOT" -f "$RIG_ROOT/compose.yaml" "$@"; }

compose ps
for client in client-a client-b client-ro; do
  compose exec -T "$client" sh -eu -c 'mountpoint -q /mnt/jfs; juicefs version | grep -Fq 1.4.1'
done
compose exec -T postgres sh -eu -c 'test -r /var/lib/postgresql/juicefs-rig-tls/server.key; psql --username "$POSTGRES_USER" --dbname postgres --tuples-only --no-align -c "SHOW ssl" | grep -qx on; psql --username "$POSTGRES_USER" --dbname postgres --tuples-only --no-align -c "SELECT count(*) FROM pg_database WHERE datname IN ('\''juicefs_dev'\'', '\''platinum_rig'\'')" | grep -qx 2; test "$JFS_DB_USER" != "$CP_DB_USER"'
compose exec -T minio sh -eu -c 'curl --fail --silent http://localhost:9000/minio/health/live >/dev/null'
printf 'juicefs-rig status: healthy (%s)\n' "$(<"$STATE/platform")"
