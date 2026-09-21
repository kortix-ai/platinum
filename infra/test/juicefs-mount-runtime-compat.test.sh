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
