#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
fixture="$(mktemp -d)"
trap 'rm -rf -- "$fixture"' EXIT
mkdir -p "$fixture/infra" "$fixture/apps/api/node_modules/.bin"
cp "$ROOT/infra/env.sh" "$fixture/infra/env.sh"
touch "$fixture/apps/api/.env.dev" "$fixture/apps/api/.env.staging" "$fixture/apps/api/.env.prod"
cat >"$fixture/apps/api/node_modules/.bin/dotenvx" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$PT_TEST_ENV_JSON"
EOF
chmod +x "$fixture/apps/api/node_modules/.bin/dotenvx"

run() { PT_ENV_NO_ARMOR=1 PT_TEST_ENV_JSON="$1" "$fixture/infra/env.sh" host-juicefs "$2" "$3"; }

disabled='{"PT_JUICEFS_VOLUMES_ENABLED":"0","DUMMY":"x"}'
out="$fixture/disabled.env"
run "$disabled" dev "$out"
test "$(cat "$out")" = 'PT_JUICEFS_VOLUMES_ENABLED=0'
mode="$(stat -c '%a' "$out" 2>/dev/null || stat -f '%Lp' "$out")"
test "$mode" = 600

full='{"PT_JUICEFS_VOLUMES_ENABLED":"1","PT_JUICEFS_ENVIRONMENT":"development","PT_JUICEFS_META_URL":"postgres://juicefs_role@db/juicefs_dev?sslmode=verify-full&sslrootcert=/etc/platinum/juicefs-meta-ca.pem&max_open_conns=4&max_idle_conns=1&max_life_time=3600","PT_JUICEFS_META_PASSWORD":"fixture","PT_JUICEFS_META_TLS_CA_BASE64":"Y2E=","PT_JUICEFS_META_TLS_CA_SHA256":"6959097001d10501ac7d54c0bdb8db61420f658f2922cc26e46d536119a31126","PT_JUICEFS_S3_ENDPOINT":"https://s3.example.test","PT_JUICEFS_S3_REGION":"fr-par","PT_JUICEFS_S3_PROJECT_ID":"11111111-1111-1111-1111-111111111111","PT_JUICEFS_S3_BUCKET":"pt-dev-jfs","PT_JUICEFS_S3_PREFIX":"platinum-dev","PT_JUICEFS_S3_ACCESS_KEY":"fixture","PT_JUICEFS_S3_SECRET_KEY":"fixture","PT_JUICEFS_MOUNT_ROOT":"/var/lib/platinum/juicefs/dev","PT_JUICEFS_CACHE_DIR":"/var/lib/platinum/juicefs/cache/dev","PT_JUICEFS_CACHE_SIZE_MIB":"4096","PT_JUICEFS_FREE_SPACE_RATIO":"0.1","PT_JUICEFS_LOG_DIR":"/var/lib/platinum/juicefs/log/dev","PT_JUICEFS_FILESYSTEM_NAME":"platinum-dev","PT_JUICEFS_BOOTSTRAP_OWNER":"0"}'
out="$fixture/full.env"
run "$full" dev "$out"
grep -qx 'PT_JUICEFS_BOOTSTRAP_OWNER=0' "$out"
grep -qx 'PT_JUICEFS_ENVIRONMENT=development' "$out"
! grep -q 'PT_JUICEFS_BOOTSTRAP_OWNER=1' "$out"
bash "$ROOT/infra/scripts/apply-host-juicefs-env.sh" --validate "$out"
bad_tls="$fixture/bad-tls.env"
sed 's#sslmode=verify-full#sslmode=require#' "$out" >"$bad_tls"
if bash "$ROOT/infra/scripts/apply-host-juicefs-env.sh" --validate "$bad_tls" >/dev/null 2>&1; then
  echo 'unauthenticated metadata TLS carrier unexpectedly passed validation' >&2
  exit 1
fi
bad_ca="$fixture/bad-ca.env"
sed 's#^PT_JUICEFS_META_TLS_CA_SHA256=.*#PT_JUICEFS_META_TLS_CA_SHA256=not-a-hash#' "$out" >"$bad_ca"
if bash "$ROOT/infra/scripts/apply-host-juicefs-env.sh" --validate "$bad_ca" >/dev/null 2>&1; then
  echo 'invalid metadata CA identity unexpectedly passed validation' >&2
  exit 1
fi
bad_cache_bound="$fixture/bad-cache-bound.env"
sed 's#^PT_JUICEFS_CACHE_SIZE_MIB=.*#PT_JUICEFS_CACHE_SIZE_MIB=8192#' "$out" >"$bad_cache_bound"
if bash "$ROOT/infra/scripts/apply-host-juicefs-env.sh" --validate "$bad_cache_bound" >/dev/null 2>&1; then
  echo 'unbounded JuiceFS cache carrier unexpectedly passed validation' >&2
  exit 1
fi
bad_floor="$fixture/bad-floor.env"
sed 's#^PT_JUICEFS_FREE_SPACE_RATIO=.*#PT_JUICEFS_FREE_SPACE_RATIO=0.01#' "$out" >"$bad_floor"
if bash "$ROOT/infra/scripts/apply-host-juicefs-env.sh" --validate "$bad_floor" >/dev/null 2>&1; then
  echo 'unsafe JuiceFS cache free-space floor unexpectedly passed validation' >&2
  exit 1
fi
bad_name="$fixture/bad-name.env"
sed 's#^PT_JUICEFS_S3_PREFIX=.*#PT_JUICEFS_S3_PREFIX=Platinum_dev#; s#^PT_JUICEFS_FILESYSTEM_NAME=.*#PT_JUICEFS_FILESYSTEM_NAME=Platinum_dev#' "$out" >"$bad_name"
if bash "$ROOT/infra/scripts/apply-host-juicefs-env.sh" --validate "$bad_name" >/dev/null 2>&1; then
  echo 'invalid JuiceFS CE filesystem name unexpectedly passed carrier validation' >&2
  exit 1
fi
bad_project="$fixture/bad-project.env"
sed 's#^PT_JUICEFS_S3_PROJECT_ID=.*#PT_JUICEFS_S3_PROJECT_ID=not-a-project#' "$out" >"$bad_project"
if bash "$ROOT/infra/scripts/apply-host-juicefs-env.sh" --validate "$bad_project" >/dev/null 2>&1; then
  echo 'invalid JuiceFS Scaleway project identity unexpectedly passed carrier validation' >&2
  exit 1
fi
host_env="$fixture/host.env"
printf 'PT_S3_BUCKET=pt-dev-jfs\n' >"$host_env"
if PT_JUICEFS_HOST_ENV_FILE="$host_env" bash "$ROOT/infra/scripts/apply-host-juicefs-env.sh" --validate "$out" >/dev/null 2>&1; then
  echo 'JuiceFS carrier unexpectedly accepted the CAS bucket from host.env' >&2
  exit 1
fi
printf 'PT_VOLUME_S3_BUCKET=pt-dev-jfs\n' >"$host_env"
if PT_JUICEFS_HOST_ENV_FILE="$host_env" bash "$ROOT/infra/scripts/apply-host-juicefs-env.sh" --validate "$out" >/dev/null 2>&1; then
  echo 'JuiceFS carrier unexpectedly accepted the object-FUSE bucket from host.env' >&2
  exit 1
fi
wrong_prefix="$fixture/wrong-prefix.env"
sed 's#^PT_JUICEFS_S3_PREFIX=.*#PT_JUICEFS_S3_PREFIX=not-the-filesystem-name#' "$out" >"$wrong_prefix"
if bash "$ROOT/infra/scripts/apply-host-juicefs-env.sh" --validate "$wrong_prefix" >/dev/null 2>&1; then
  echo 'fake JuiceFS bucket-path prefix unexpectedly passed carrier validation' >&2
  exit 1
fi
overlap_cas="${full%?},\"PT_S3_ENDPOINT\":\"https://s3.example.test\",\"PT_S3_BUCKET\":\"pt-dev-jfs\",\"PT_S3_PREFIX\":\"platinum-dev/cas\"}"
if run "$overlap_cas" dev "$fixture/overlap-cas.env" >/dev/null 2>&1; then
  echo 'JuiceFS carrier renderer accepted a physical namespace overlapping CAS' >&2
  exit 1
fi
overlap_volume="${full%?},\"PT_VOLUME_S3_ENDPOINT\":\"https://s3.example.test\",\"PT_VOLUME_S3_BUCKET\":\"pt-dev-jfs\",\"PT_VOLUME_S3_PREFIX\":\"platinum-dev/workspaces\"}"
if run "$overlap_volume" dev "$fixture/overlap-volume.env" >/dev/null 2>&1; then
  echo 'JuiceFS carrier renderer accepted a physical namespace overlapping object-FUSE volumes' >&2
  exit 1
fi
bad_root="$fixture/bad-root.env"
sed 's#^PT_JUICEFS_MOUNT_ROOT=.*#PT_JUICEFS_MOUNT_ROOT=/tmp/not-juicefs#' "$out" >"$bad_root"
if bash "$ROOT/infra/scripts/apply-host-juicefs-env.sh" --validate "$bad_root" >/dev/null 2>&1; then
  echo 'noncanonical JuiceFS mount root unexpectedly accepted by carrier validator' >&2
  exit 1
fi
bad_pool="$fixture/bad-pool.env"
sed 's/max_open_conns=4&max_idle_conns=1/max_open_conns=5\&max_idle_conns=1/' "$out" >"$bad_pool"
if bash "$ROOT/infra/scripts/apply-host-juicefs-env.sh" --validate "$bad_pool" >/dev/null 2>&1; then
  echo 'over-budget JuiceFS metadata pool unexpectedly accepted by carrier validator' >&2
  exit 1
fi
bad_idle="$fixture/bad-idle.env"
sed 's/max_open_conns=4&max_idle_conns=1/max_open_conns=1\&max_idle_conns=2/' "$out" >"$bad_idle"
if bash "$ROOT/infra/scripts/apply-host-juicefs-env.sh" --validate "$bad_idle" >/dev/null 2>&1; then
  echo 'JuiceFS metadata idle pool above open pool unexpectedly accepted' >&2
  exit 1
fi

# The carrier becomes a systemd EnvironmentFile after validation. Hostile
# syntax must be rejected as data and never execute while validating it.
marker="$fixture/hostile-value-executed"
hostile="$fixture/hostile.env"
hostile_value="\$(touch $marker)"
awk -v v="$hostile_value" 'BEGIN { replaced=0 } /^PT_JUICEFS_S3_SECRET_KEY=/ { print "PT_JUICEFS_S3_SECRET_KEY=" v; replaced=1; next } { print } END { exit replaced ? 0 : 1 }' "$out" >"$hostile"
if bash "$ROOT/infra/scripts/apply-host-juicefs-env.sh" --validate "$hostile" >/dev/null 2>&1; then
  echo 'shell-substitution carrier value unexpectedly accepted' >&2
  exit 1
fi
test ! -e "$marker"
for hostile_value in 'quoted"value' 'back\\slash' 'percent%value' 'space value' 'hash#value'; do
  awk -v v="$hostile_value" 'BEGIN { replaced=0 } /^PT_JUICEFS_S3_ACCESS_KEY=/ { print "PT_JUICEFS_S3_ACCESS_KEY=" v; replaced=1; next } { print } END { exit replaced ? 0 : 1 }' "$out" >"$hostile"
  if bash "$ROOT/infra/scripts/apply-host-juicefs-env.sh" --validate "$hostile" >/dev/null 2>&1; then
    echo 'unsafe systemd EnvironmentFile carrier value unexpectedly accepted' >&2
    exit 1
  fi
done

partial='{"PT_JUICEFS_VOLUMES_ENABLED":"1","PT_JUICEFS_ENVIRONMENT":"development"}'
if run "$partial" dev "$fixture/partial.env" >/dev/null 2>&1; then
  echo 'partial JuiceFS carrier unexpectedly rendered' >&2
  exit 1
fi
if run "$full" staging "$fixture/nondev.env" >/dev/null 2>&1; then
  echo 'non-Development JuiceFS carrier unexpectedly rendered' >&2
  exit 1
fi

# ---------------------------------------------------------------------------
# Metadata backup carrier keys. Without these the backup can never be turned on
# through the supported path: the renderer drops unknown keys and the carrier
# validator refuses them outright, so a feature flag that is not plumbed here is
# a feature that exists only in git.
# ---------------------------------------------------------------------------
with_backup=$(printf '%s' "$full" | sed 's/}$/,"PT_JUICEFS_META_BACKUP_ENABLED":"1","PT_JUICEFS_META_BACKUP_PREFIX":"platinum-dev-meta-backups","PT_JUICEFS_META_BACKUP_RETENTION_DAYS":"30","PT_JUICEFS_META_BACKUP_RETENTION_MIN":"14"}/')
backup_out="$fixture/backup.env"
run "$with_backup" dev "$backup_out"
grep -qx 'PT_JUICEFS_META_BACKUP_ENABLED=1' "$backup_out"
grep -qx 'PT_JUICEFS_META_BACKUP_PREFIX=platinum-dev-meta-backups' "$backup_out"
grep -qx 'PT_JUICEFS_META_BACKUP_RETENTION_DAYS=30' "$backup_out"
grep -qx 'PT_JUICEFS_META_BACKUP_RETENTION_MIN=14' "$backup_out"
bash "$ROOT/infra/scripts/apply-host-juicefs-env.sh" --validate "$backup_out"

# Which host takes the authoritative dump is a per-host designation, exactly
# like PT_JUICEFS_BOOTSTRAP_OWNER. A fleet-wide carrier that named an owner
# would make every host take the same dump.
owner_in_shared=$(printf '%s' "$full" | sed 's/}$/,"PT_JUICEFS_META_BACKUP_OWNER":"1"}/')
if run "$owner_in_shared" dev "$fixture/owner.env" >/dev/null 2>&1; then
  echo 'metadata backup owner unexpectedly accepted in the shared carrier' >&2
  exit 1
fi

# A backup inside the namespace it describes shares that namespace's blast
# radius, which is the entire reason it is written somewhere else.
nested=$(printf '%s' "$full" | sed 's/}$/,"PT_JUICEFS_META_BACKUP_ENABLED":"1","PT_JUICEFS_META_BACKUP_PREFIX":"platinum-dev\/meta-backups"}/')
if run "$nested" dev "$fixture/nested.env" >/dev/null 2>&1; then
  echo 'metadata backup prefix nested inside the object-data prefix unexpectedly rendered' >&2
  exit 1
fi

# And a retention floor of zero would let a filesystem whose backups stopped
# delete its own last good dump.
no_floor=$(printf '%s' "$full" | sed 's/}$/,"PT_JUICEFS_META_BACKUP_ENABLED":"1","PT_JUICEFS_META_BACKUP_PREFIX":"platinum-dev-meta-backups","PT_JUICEFS_META_BACKUP_RETENTION_MIN":"0"}/')
if run "$no_floor" dev "$fixture/nofloor.env" >/dev/null 2>&1; then
  echo 'metadata backup retention floor of zero unexpectedly rendered' >&2
  exit 1
fi

# The same renderer and on-host validator must accept each exact lane and
# reject a carrier with another lane's DB or mount root.
for spec in 'staging staging' 'prod production'; do
  read -r profile environment <<< "$spec"
  lane_json=$(printf '%s' "$full" | sed "s/development/$environment/g; s/juicefs_dev/juicefs_$profile/g; s@juicefs/dev@juicefs/$profile@g")
  run "$lane_json" "$profile" "$fixture/$profile.env"
  bash "$ROOT/infra/scripts/apply-host-juicefs-env.sh" --validate "$fixture/$profile.env"
  for mismatch in db root; do
    if [ "$mismatch" = db ]; then
      bad=$(printf '%s' "$lane_json" | sed "s/juicefs_$profile?/juicefs_dev?/g")
    else
      bad=$(printf '%s' "$lane_json" | sed "s@juicefs/$profile@juicefs/dev@g")
    fi
    if run "$bad" "$profile" "$fixture/bad-lane.env" >/dev/null 2>&1; then
      echo "accepted cross-lane $mismatch" >&2; exit 1
    fi
  done
  if run "$lane_json" dev "$fixture/bad-profile.env" >/dev/null 2>&1; then
    echo 'accepted cross-lane profile' >&2; exit 1
  fi
done
printf 'host-juicefs-env-render: pass\n'
