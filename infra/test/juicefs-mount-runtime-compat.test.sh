#!/usr/bin/env bash
set -euo pipefail
repo=$(cd "$(dirname "$0")/../.." && pwd)
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
mkdir -p "$work/bin" "$work/mount" "$work/cache" "$work/log" "$work/run" "$work/state"
cat >"$work/bin/stat" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' 600
EOF
cat >"$work/bin/sha256sum" <<'EOF'
#!/usr/bin/env bash
printf '%s  %s\n' "$PT_JUICEFS_META_TLS_CA_SHA256" "$1"
EOF
cat >"$work/bin/install" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
dirs=()
while [ "$#" -gt 0 ]; do case "$1" in -d) shift;; -m|-o|-g) shift; shift;; *) dirs+=("$1"); shift;; esac; done
mkdir -p "${dirs[@]}"
EOF
cat >"$work/bin/python3" <<'EOF'
#!/usr/bin/env bash
cat >/dev/null
[ "${PT_TEST_RUNTIME_KIND:-ce}" = runtime ]
EOF
cat >"$work/bin/juicefs-with-meta-password.sh" <<'EOF'
#!/usr/bin/env bash
exec "$@"
EOF
cat >"$work/bin/juicefs-safe-log.sh" <<'EOF'
#!/usr/bin/env bash
cat
EOF
cat >"$work/bin/juicefs" <<'EOF'
#!/usr/bin/env bash
if [ "${1:-}" = platinum-control ]; then case "${PT_TEST_RUNTIME_KIND:-ce}" in ce) exit 2;; malformed) printf '%s' 'not-json'; exit 0;; runtime) printf '%s' '{"protocolVersion":1,"runtimeAbi":"platinum-juicefs-control-v1","sourceCommit":"0b90c7db5a929ae6adc5faad948d108efd2c99f9"}'; exit 0;; esac; fi
printf '%s\n' "$*" >>"$PT_TEST_MOUNT_ARGS"
EOF
chmod 0755 "$work/bin"/*
sed -e "s|/usr/local/bin/juicefs|$work/bin/juicefs|g" -e "s|/opt/platinum/infra/scripts/juicefs-with-meta-password.sh|$work/bin/juicefs-with-meta-password.sh|g" -e "s|/opt/platinum/infra/scripts/juicefs-safe-log.sh|$work/bin/juicefs-safe-log.sh|g" -e "s|/etc/platinum/juicefs-meta-ca.pem|$work/ca.pem|g" -e "s|/run/platinum/juicefs|$work/run|g" -e "s|/var/lib/platinum/juicefs|$work/state|g" "$repo/infra/scripts/juicefs-mount.sh" >"$work/juicefs-mount.sh"
chmod 0755 "$work/juicefs-mount.sh"
touch "$work/ca.pem" "$work/password"
run_mount() { env PATH="$work/bin:$PATH" PT_JUICEFS_VOLUMES_ENABLED=1 PT_JUICEFS_META_URL=meta PT_JUICEFS_META_PASSWORD_FILE="$work/password" PT_JUICEFS_META_TLS_CA_SHA256=test-ca PT_JUICEFS_MOUNT_ROOT="$work/mount" PT_JUICEFS_CACHE_DIR="$work/cache" PT_JUICEFS_CACHE_SIZE_MIB=1 PT_JUICEFS_FREE_SPACE_RATIO=0.1 PT_JUICEFS_LOG_DIR="$work/log" PT_JUICEFS_S3_ACCESS_KEY=key PT_JUICEFS_S3_SECRET_KEY=secret PT_JUICEFS_S3_REGION=region PT_TEST_MOUNT_ARGS="$work/mount.args" PT_TEST_RUNTIME_KIND="${1:-ce}" "$work/juicefs-mount.sh"; }
# This is the helper that a preserve rsync roll puts on a CE host. Its ensuing
# systemd restart must omit the private flag rather than making CE unavailable.
run_mount
grep -Fq 'mount --no-agent' "$work/mount.args"
! grep -Fq -- '--platinum-control-socket' "$work/mount.args"
if run_mount malformed >/dev/null 2>&1; then echo 'malformed runtime capabilities silently fell back to CE' >&2; exit 1; fi
# A durable runtime seal is different: CE cannot honor it, so restart fails
# closed instead of reopening writers.
touch "$work/state/control.state.json"
if run_mount >/dev/null 2>&1; then echo 'CE helper reopened durable runtime fence' >&2; exit 1; fi
rm -f "$work/state/control.state.json"
ln -s "$work/missing-state" "$work/state/control.state.json"
if run_mount >/dev/null 2>&1; then echo 'CE helper ignored dangling durable runtime fence' >&2; exit 1; fi

# ── storage-node read-through (--bucket) ────────────────────────────────────
# A host with no PT_JUICEFS_S3_READ_VIA_* keys must produce EXACTLY the command
# line it produced before the override existed. That is what lets a fleet where
# only some hosts have a storage node near them keep mounting unchanged, so it
# is asserted against a literal rather than against "no --bucket".
rm -f "$work/state/control.state.json"
touch "$work/node-ca.pem"
mount_with() {
  local args_file="$1"; shift
  env PATH="$work/bin:$PATH" PT_JUICEFS_VOLUMES_ENABLED=1 PT_JUICEFS_META_URL=meta \
    PT_JUICEFS_META_PASSWORD_FILE="$work/password" PT_JUICEFS_META_TLS_CA_SHA256=test-ca \
    PT_JUICEFS_MOUNT_ROOT="$work/mount" PT_JUICEFS_CACHE_DIR="$work/cache" \
    PT_JUICEFS_CACHE_SIZE_MIB=1 PT_JUICEFS_FREE_SPACE_RATIO=0.1 PT_JUICEFS_LOG_DIR="$work/log" \
    PT_JUICEFS_S3_ACCESS_KEY=key PT_JUICEFS_S3_SECRET_KEY=secret PT_JUICEFS_S3_REGION=region \
    PT_JUICEFS_S3_BUCKET=pt-dev-jfs PT_TEST_MOUNT_ARGS="$args_file" PT_TEST_RUNTIME_KIND=ce \
    "$@" "$work/juicefs-mount.sh"
}
tail_args="--cache-dir $work/cache --cache-mode 0600 --cache-size 1 --heartbeat 1 --free-space-ratio 0.1 --attr-cache 1 --entry-cache 1 --dir-entry-cache 1 --open-cache 0 --metrics 127.0.0.1:9567 meta $work/mount"

mount_with "$work/plain.args"
[ "$(cat "$work/plain.args")" = "mount --no-agent $tail_args" ] || {
  echo 'a host with no storage node no longer produces the untouched mount command' >&2
  echo "got: $(cat "$work/plain.args")" >&2
  exit 1
}

# With the keys, the bucket override is the NODE endpoint followed by the REAL
# bucket name, so the path-style key the node sees is /<bucket>/<fsname>/...
# --check-storage rides along so an unreachable node fails the mount instead of
# producing a filesystem that EIOs on its first read.
mount_with "$work/node.args" \
  PT_JUICEFS_S3_READ_VIA=https://100.110.106.21:18450 \
  PT_JUICEFS_S3_READ_VIA_ACCESS_KEY=PTSTORLOCAL \
  PT_JUICEFS_S3_READ_VIA_SECRET_KEY=localsecret \
  PT_JUICEFS_S3_READ_VIA_CA_FILE="$work/node-ca.pem"
[ "$(cat "$work/node.args")" = "mount --no-agent --bucket https://100.110.106.21:18450/pt-dev-jfs --check-storage $tail_args" ] || {
  echo 'the storage-node read-through did not produce the expected --bucket override' >&2
  echo "got: $(cat "$work/node.args")" >&2
  exit 1
}

# The mount helper re-asserts the endpoint shape, because /etc/platinum can be
# hand-edited on a box and a plaintext endpoint would make the pinned CA moot.
for bad in http://100.110.106.21:18450 https://10.0.0.5:18450 https://100.110.106.21; do
  if mount_with "$work/bad.args" \
    PT_JUICEFS_S3_READ_VIA="$bad" \
    PT_JUICEFS_S3_READ_VIA_ACCESS_KEY=PTSTORLOCAL \
    PT_JUICEFS_S3_READ_VIA_SECRET_KEY=localsecret \
    PT_JUICEFS_S3_READ_VIA_CA_FILE="$work/node-ca.pem" >/dev/null 2>&1
  then
    echo "the mount helper accepted an unusable read-through endpoint: $bad" >&2
    exit 1
  fi
done

# ── the carrier validator ───────────────────────────────────────────────────
carrier="$work/juicefs.env"
write_carrier() {
  cat >"$carrier" <<'CARRIER'
PT_JUICEFS_VOLUMES_ENABLED=1
PT_JUICEFS_ENVIRONMENT=development
PT_JUICEFS_BOOTSTRAP_OWNER=0
PT_JUICEFS_META_URL=postgres://juicefs_role@db/juicefs_dev?sslmode=verify-full&sslrootcert=/etc/platinum/juicefs-meta-ca.pem&max_open_conns=4&max_idle_conns=1&max_life_time=3600
PT_JUICEFS_META_PASSWORD=fixture
PT_JUICEFS_META_TLS_CA_BASE64=Y2E=
PT_JUICEFS_META_TLS_CA_SHA256=6959097001d10501ac7d54c0bdb8db61420f658f2922cc26e46d536119a31126
PT_JUICEFS_S3_ENDPOINT=https://s3.example.test
PT_JUICEFS_S3_REGION=fr-par
PT_JUICEFS_S3_PROJECT_ID=11111111-1111-1111-1111-111111111111
PT_JUICEFS_S3_BUCKET=pt-dev-jfs
PT_JUICEFS_S3_PREFIX=platinum-dev
PT_JUICEFS_S3_ACCESS_KEY=fixture
PT_JUICEFS_S3_SECRET_KEY=fixture
PT_JUICEFS_MOUNT_ROOT=/var/lib/platinum/juicefs/dev
PT_JUICEFS_CACHE_DIR=/var/lib/platinum/juicefs/cache/dev
PT_JUICEFS_CACHE_SIZE_MIB=4096
PT_JUICEFS_FREE_SPACE_RATIO=0.1
PT_JUICEFS_LOG_DIR=/var/lib/platinum/juicefs/log/dev
PT_JUICEFS_FILESYSTEM_NAME=platinum-dev
CARRIER
  for line in "$@"; do printf '%s\n' "$line" >>"$carrier"; done
}
validate() { "$repo/infra/scripts/apply-host-juicefs-env.sh" --validate "$carrier"; }

write_carrier
validate >/dev/null 2>&1 || { echo 'the untouched carrier fixture no longer validates' >&2; exit 1; }

# All four, tailnet, https, absolute CA path: accepted.
write_carrier \
  'PT_JUICEFS_S3_READ_VIA=https://100.110.106.21:18450' \
  'PT_JUICEFS_S3_READ_VIA_ACCESS_KEY=PTSTORLOCAL' \
  'PT_JUICEFS_S3_READ_VIA_SECRET_KEY=localsecret' \
  'PT_JUICEFS_S3_READ_VIA_CA_FILE=/etc/platinum/storage-node-ca.pem'
validate >/dev/null 2>&1 || { echo 'a well-formed storage-node read-through carrier was refused' >&2; exit 1; }

# All-or-none. Any proper subset is a configuration error, not a mode.
for partial in \
  'PT_JUICEFS_S3_READ_VIA=https://100.110.106.21:18450' \
  'PT_JUICEFS_S3_READ_VIA_CA_FILE=/etc/platinum/storage-node-ca.pem'
do
  write_carrier "$partial"
  if validate >/dev/null 2>&1; then
    echo "the validator accepted a partial read-through carrier: $partial" >&2
    exit 1
  fi
done

# The endpoint is tailnet-only and TLS-only, and the CA path is absolute.
for bad_pair in \
  'PT_JUICEFS_S3_READ_VIA=http://100.110.106.21:18450|PT_JUICEFS_S3_READ_VIA_CA_FILE=/etc/platinum/storage-node-ca.pem' \
  'PT_JUICEFS_S3_READ_VIA=https://10.0.0.5:18450|PT_JUICEFS_S3_READ_VIA_CA_FILE=/etc/platinum/storage-node-ca.pem' \
  'PT_JUICEFS_S3_READ_VIA=https://100.128.0.1:18450|PT_JUICEFS_S3_READ_VIA_CA_FILE=/etc/platinum/storage-node-ca.pem' \
  'PT_JUICEFS_S3_READ_VIA=https://s3.example.test:18450|PT_JUICEFS_S3_READ_VIA_CA_FILE=/etc/platinum/storage-node-ca.pem' \
  'PT_JUICEFS_S3_READ_VIA=https://100.110.106.21:18450|PT_JUICEFS_S3_READ_VIA_CA_FILE=etc/platinum/storage-node-ca.pem'
do
  write_carrier "${bad_pair%%|*}" 'PT_JUICEFS_S3_READ_VIA_ACCESS_KEY=PTSTORLOCAL' \
    'PT_JUICEFS_S3_READ_VIA_SECRET_KEY=localsecret' "${bad_pair##*|}"
  if validate >/dev/null 2>&1; then
    echo "the validator accepted an unusable read-through carrier: ${bad_pair}" >&2
    exit 1
  fi
done
