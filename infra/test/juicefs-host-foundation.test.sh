#!/usr/bin/env bash
set -euo pipefail
repo=$(cd "$(dirname "$0")/../.." && pwd)

grep -q 'install-juicefs.sh' "$repo/infra/scripts/host-install.sh"
grep -q 'apply-host-juicefs-env.sh' "$repo/infra/scripts/host-install.sh"
grep -Eq 'install -m 0755 .*juicefs-with-meta-password\.sh .*/opt/platinum/infra/scripts/' "$repo/infra/scripts/host-install.sh"
! grep -q 'source /etc/platinum/juicefs.env' "$repo/infra/scripts/install-juicefs.sh"
! grep -q '> /etc/platinum/juicefs.env' "$repo/infra/scripts/host-install.sh"
grep -q 'installer requires a deployment environment' "$repo/infra/scripts/install-juicefs.sh"
grep -q 'install-juicefs-runtime.sh' "$repo/infra/scripts/install-juicefs.sh"
grep -q 'UPSTREAM_COMMIT=0b90c7db5a929ae6adc5faad948d108efd2c99f9' "$repo/infra/juicefs-runtime/runtime.lock"
grep -q 'PATCH_SHA256=' "$repo/infra/juicefs-runtime/runtime.lock"
grep -q 'GO_IMAGE=golang:1.25.7-bookworm@sha256:' "$repo/infra/juicefs-runtime/runtime.lock"
grep -q 'sha256sum' "$repo/infra/scripts/install-juicefs-runtime.sh"
grep -q 'platinum-juicefs-control-v1' "$repo/infra/scripts/install-juicefs-runtime.sh"
grep -q -- '--platform linux/amd64' "$repo/infra/build-juicefs-runtime.sh"
grep -q 'juicefs platinum-control --capabilities' "$repo/infra/build-juicefs-runtime.sh"
! grep -q 'juicefs format --force' "$repo/infra/scripts/juicefs-bootstrap.sh"
grep -q 'flock -w 45' "$repo/infra/scripts/juicefs-bootstrap.sh"
grep -q 'META_PASSWORD_FILE' "$repo/infra/scripts/juicefs-bootstrap.sh"
grep -q 'META_PASSWORD' "$repo/infra/scripts/juicefs-with-meta-password.sh"
! grep -q 'META_PASSWORD_FILE=' "$repo/infra/scripts/juicefs-bootstrap.sh"
! grep -q 'META_PASSWORD_FILE=' "$repo/infra/scripts/juicefs-mount.sh"
grep -q 'ACCESS_KEY="\$PT_JUICEFS_S3_ACCESS_KEY"' "$repo/infra/scripts/juicefs-bootstrap.sh"
! grep -q -- '--access-key\|--secret-key' "$repo/infra/scripts/juicefs-bootstrap.sh"
grep -q 'PT_JUICEFS_BOOTSTRAP_OWNER' "$repo/infra/scripts/juicefs-bootstrap.sh"
grep -q 'juicefs-identity.sh' "$repo/infra/scripts/juicefs-bootstrap.sh"
grep -q 'physical object prefix must equal filesystem name' "$repo/infra/scripts/juicefs-bootstrap.sh"
grep -q 'expected_bucket="${endpoint}/${PT_JUICEFS_S3_BUCKET}"' "$repo/infra/scripts/juicefs-bootstrap.sh"
grep -q 'PT_JUICEFS_S3_PREFIX must equal PT_JUICEFS_FILESYSTEM_NAME' "$repo/infra/scripts/apply-host-juicefs-env.sh"
if grep -Fq 'expected_bucket="${endpoint}/${PT_JUICEFS_S3_BUCKET}/${prefix}"' "$repo/infra/scripts/juicefs-bootstrap.sh"; then
  echo 'host bootstrap still passes an unenforced bucket-path prefix to JuiceFS CE' >&2
  exit 1
fi
grep -q 'juicefs-safe-log.sh' "$repo/infra/scripts/juicefs-mount.sh"
grep -q 'PIPESTATUS' "$repo/infra/scripts/juicefs-mount.sh"
grep -q -- '--heartbeat 1' "$repo/infra/scripts/juicefs-mount.sh"
grep -Fq '"rmr", "--skip-trash"' "$repo/hosts/host-agent/cmd/host-agent/juicefs_confinement_linux.go"

# JuiceFS Trash retention is DECLARED, not inherited. `juicefs format` used to
# be called without --trash-days, so every deleted tenant byte was retained for
# JuiceFS CE's built-in default in a filesystem-wide `.trash` that sits outside
# every volume's directory quota, counted by nothing.
grep -Fq ': "${PT_JUICEFS_TRASH_DAYS:=1}"' "$repo/infra/scripts/juicefs-bootstrap.sh"
grep -Fq -- '--trash-days "$PT_JUICEFS_TRASH_DAYS"' "$repo/infra/scripts/juicefs-bootstrap.sh"
grep -q 'PT_JUICEFS_TRASH_DAYS must be an integer between 0 and 30' "$repo/infra/scripts/juicefs-bootstrap.sh"
grep -q 'PT_JUICEFS_TRASH_DAYS must be an integer between 0 and 30' "$repo/infra/env.sh"
grep -q 'PT_JUICEFS_TRASH_DAYS' "$repo/infra/scripts/apply-host-juicefs-env.sh"
# Changing retention rewrites a format record every org and every volume share,
# and lowering it to zero empties the existing trash for all of them at once.
# It must never ride in as a side effect of a host reboot.
grep -q 'PT_JUICEFS_TRASH_DAYS_APPLY:=0' "$repo/infra/scripts/juicefs-bootstrap.sh"
grep -q '\[ "\$PT_JUICEFS_TRASH_DAYS_APPLY" != 1 \] || \[ "\$PT_JUICEFS_BOOTSTRAP_OWNER" != 1 \]' "$repo/infra/scripts/juicefs-bootstrap.sh"
# The shared carrier must never carry the apply gate: it is an operator action
# on the bootstrap owner, not fleet configuration.
grep -q 'PT_JUICEFS_TRASH_DAYS_APPLY must not be set in the shared carrier' "$repo/infra/env.sh"
# A divergent retention is a policy problem, not a reason to refuse to mount.
# reconcile_trash_days must never be able to fail the bootstrap.
if grep -n 'reconcile_trash_days' "$repo/infra/scripts/juicefs-bootstrap.sh" | grep -q 'exit'; then
  echo 'trash retention reconciliation can abort the JuiceFS bootstrap' >&2
  exit 1
fi
# Retention is policy, never storage identity: putting it in the fingerprint
# would cordon the whole fleet the moment an operator edited one number.
if grep -q 'trash' "$repo/infra/scripts/juicefs-identity.sh"; then
  echo 'trash retention leaked into the JuiceFS bootstrap identity' >&2
  exit 1
fi
bash -n "$repo/infra/scripts/juicefs-bootstrap.sh"
bash -n "$repo/infra/scripts/apply-host-juicefs-env.sh"
grep -q 'restore-staging-' "$repo/hosts/host-agent/cmd/host-agent/juicefs_volumes.go"
grep -q 'juicefsVersionInternalPath' "$repo/hosts/host-agent/cmd/host-agent/juicefs_volumes.go"
source "$repo/infra/scripts/juicefs-identity.sh"
meta_a=$(juicefs_metadata_identity 'postgres://juicefs_role:old-password@DB.DEV.INTERNAL:5432/juicefs_dev?sslmode=verify-full&sslrootcert=/etc/platinum/juicefs-meta-ca.pem&max_open_conns=4&max_idle_conns=1&max_life_time=3600')
meta_b=$(juicefs_metadata_identity 'postgres://juicefs_role:new-password@db.dev.internal/juicefs_dev?max_life_time=3600&max_idle_conns=1&sslmode=verify-full&sslrootcert=/etc/platinum/juicefs-meta-ca.pem&max_open_conns=4')
[ "$meta_a" = 'postgres://juicefs_role@db.dev.internal/juicefs_dev?sslmode=verify-full&sslrootcert=/etc/platinum/juicefs-meta-ca.pem&max_open_conns=4&max_idle_conns=1&max_life_time=3600' ]
[ "$meta_a" = "$meta_b" ]
[ "$(juicefs_metadata_identity 'postgres://other_role:password@db.dev.internal/juicefs_dev?sslmode=verify-full&sslrootcert=/etc/platinum/juicefs-meta-ca.pem&max_open_conns=4&max_idle_conns=1&max_life_time=3600')" != "$meta_a" ]
[ "$(juicefs_bootstrap_fingerprint 'postgres://juicefs_role:opaque@db.dev.internal:5432/juicefs_dev?sslmode=verify-full&sslrootcert=/etc/platinum/juicefs-meta-ca.pem&max_open_conns=4&max_idle_conns=1&max_life_time=3600' platinum-dev 'https://s3.fr-par.scw.cloud/' fr-par pt-dev-juicefs platinum-dev 6959097001d10501ac7d54c0bdb8db61420f658f2922cc26e46d536119a31126)" != '' ]
if juicefs_metadata_identity 'postgres://juicefs_role@db.dev.internal/juicefs_dev?sslmode=verify-full&sslrootcert=/etc/platinum/juicefs-meta-ca.pem&max_open_conns=5&max_idle_conns=1&max_life_time=3600' >/dev/null; then
  echo 'over-budget metadata pool was accepted' >&2
  exit 1
fi
if juicefs_metadata_identity 'postgres://juicefs_role@db.dev.internal/juicefs_dev?sslmode=verify-full&sslrootcert=/etc/platinum/juicefs-meta-ca.pem&max_open_conns=1&max_idle_conns=2&max_life_time=3600' >/dev/null; then
  echo 'metadata idle pool above open pool was accepted' >&2
  exit 1
fi
if juicefs_metadata_identity 'postgres://juicefs_role@db.dev.internal/juicefs_dev?sslmode=verify-full&sslrootcert=/etc/platinum/juicefs-meta-ca.pem&max_open_conns=4&max_idle_conns=1&max_life_time=3600&application_name=forbidden' >/dev/null; then
  echo 'metadata identity accepted an unsafe extra query parameter' >&2
  exit 1
fi
if juicefs_metadata_identity 'postgresql://juicefs_role@db.dev.internal/juicefs_dev?sslmode=verify-full&sslrootcert=/etc/platinum/juicefs-meta-ca.pem&max_open_conns=4&max_idle_conns=1&max_life_time=3600' >/dev/null; then
  echo 'metadata identity accepted unsupported postgresql URI scheme' >&2
  exit 1
fi
password_file=$(mktemp)
printf '%s' 'p@ss.[*]$safe' >"$password_file"
chmod 600 "$password_file"
# CE accepts only META_PASSWORD, but the durable systemd environment must hold
# only this root-only file reference. The wrapper execs the child, never places
# the password in argv, and drops the carrier path before the child starts.
wrapper_env=$(PT_JUICEFS_META_PASSWORD_FILE="$password_file" PT_JUICEFS_META_URL=private-meta \
  bash "$repo/infra/scripts/juicefs-with-meta-password.sh" bash -c 'printf "args=%s\\n" "$*"; env' -- safe-argument)
grep -Fq 'META_PASSWORD=p@ss.[*]$safe' <<<"$wrapper_env"
grep -Fq 'args=safe-argument' <<<"$wrapper_env"
if grep -Fq 'PT_JUICEFS_META_PASSWORD_FILE=' <<<"$wrapper_env" || grep -Fq 'PT_JUICEFS_META_URL=' <<<"$wrapper_env"; then
  echo 'JuiceFS password wrapper leaked carrier state into its CE child' >&2
  exit 1
fi
redacted=$(PT_JUICEFS_META_URL='postgres://juicefs_role@db.dev.internal/juicefs_dev?sslmode=require&max_open_conns=4&max_idle_conns=1&max_life_time=3600' \
  PT_JUICEFS_META_PASSWORD_FILE="$password_file" PT_JUICEFS_S3_ENDPOINT='https://s3.example.test' PT_JUICEFS_S3_REGION='fr-par' PT_JUICEFS_S3_BUCKET='bucket-safe' PT_JUICEFS_S3_PREFIX='platinum-dev' \
  PT_JUICEFS_S3_ACCESS_KEY='AK.[*]safe' PT_JUICEFS_S3_SECRET_KEY='SK$[safe]' \
  PT_JUICEFS_MOUNT_ROOT='/var/lib/platinum/juicefs/dev' PT_JUICEFS_CACHE_DIR='/var/lib/platinum/juicefs/cache/dev' PT_JUICEFS_LOG_DIR='/var/lib/platinum/juicefs/log/dev' PT_JUICEFS_FILESYSTEM_NAME='platinum-dev' PT_JUICEFS_FILESYSTEM_UUID='550e8400-e29b-41d4-a716-446655440000' \
  bash "$repo/infra/scripts/juicefs-safe-log.sh" <<'EOF'
Meta address: postgres://juicefs_role@db.dev.internal/juicefs_dev?sslmode=require&max_open_conns=4&max_idle_conns=1&max_life_time=3600 endpoint=https://s3.example.test bucket=bucket-safe prefix=platinum-dev key=AK.[*]safe secret=SK$[safe] password=p@ss.[*]$safe root=/var/lib/platinum/juicefs/dev cache=/var/lib/platinum/juicefs/cache/dev log=/var/lib/platinum/juicefs/log/dev fs=platinum-dev uuid=550e8400-e29b-41d4-a716-446655440000
EOF
)
rm -f -- "$password_file"
for forbidden in 'postgres://juicefs_role@db.dev.internal' 'https://s3.example.test' 'bucket-safe' 'platinum-dev' 'AK.[*]safe' 'SK$[safe]' 'p@ss.[*]$safe' '/var/lib/platinum/juicefs/dev' '/var/lib/platinum/juicefs/cache/dev' '/var/lib/platinum/juicefs/log/dev' 'platinum-dev' '550e8400-e29b-41d4-a716-446655440000'; do
  if grep -Fq "$forbidden" <<<"$redacted"; then
    echo 'JuiceFS safe log leaked a root-only coordinate or credential' >&2
    exit 1
  fi
done
grep -Fq '[juicefs-redacted]' <<<"$redacted"
multiline_password=$(mktemp)
printf '%s\n%s\n' 'line.one[secret]' 'line-two$secret' >"$multiline_password"
chmod 600 "$multiline_password"
multiline_redacted=$(PT_JUICEFS_META_PASSWORD_FILE="$multiline_password" \
  PT_JUICEFS_S3_SECRET_KEY='secret.^$*+?[](){}|\' \
  bash "$repo/infra/scripts/juicefs-safe-log.sh" <<'EOF'
first=line.one[secret]
second=line-two$secret
metachar=secret.^$*+?[](){}|\
EOF
)
rm -f -- "$multiline_password"
for forbidden in 'line.one[secret]' 'line-two$secret' 'secret.^$*+?[](){}|\'; do
  if grep -Fq "$forbidden" <<<"$multiline_redacted"; then
    echo 'JuiceFS safe log leaked a multiline or metacharacter secret fragment' >&2
    exit 1
  fi
done
grep -q 'juicefs umount' "$repo/infra/scripts/juicefs-umount.sh"
! grep -q 'umount --force\|umount -f\|umount -l' "$repo/infra/scripts/juicefs-umount.sh"
grep -q 'TimeoutStopSec=45s' "$repo/infra/systemd/platinum-juicefs-mount.service"
grep -q 'SendSIGKILL=no' "$repo/infra/systemd/platinum-juicefs-mount.service"
# The mount unit PUBLISHES a host-wide FUSE mount, so it must run in the host
# mount namespace. systemd gives a unit a private namespace, propagated
# MS_SLAVE, as soon as ANY of these is set — the mount then succeeds and is
# invisible to PID 1, virtiofsd and every sandbox while the unit reports
# active. This guard previously REQUIRED ProtectProc=invisible, i.e. it
# demanded the exact directive that made the feature inert.
for directive in PrivateTmp ProtectSystem ProtectHome ProtectProc ReadWritePaths; do
  if grep -Eq "^[[:space:]]*${directive}=" "$repo/infra/systemd/platinum-juicefs-mount.service"; then
    echo "platinum-juicefs-mount.service sets ${directive}=, which puts the publisher in a private mount namespace" >&2
    exit 1
  fi
done
# The units that do NOT publish a mount keep their full sandboxing.
grep -Eq '^[[:space:]]*ProtectSystem=' "$repo/infra/systemd/platinum-juicefs-bootstrap.service"
grep -Eq '^[[:space:]]*ProtectSystem=' "$repo/infra/systemd/platinum-juicefs-health.service"
grep -q 'juicefs-health' "$repo/infra/systemd/platinum-juicefs-health.timer"
grep -q 'rotate 7' "$repo/infra/systemd/platinum-juicefs.logrotate"
grep -q 'copytruncate' "$repo/infra/systemd/platinum-juicefs.logrotate"
grep -q 'su root root' "$repo/infra/systemd/platinum-juicefs.logrotate"
# PT_JUICEFS_LOG_DIR is a mandatory per-environment subdirectory, so the mount
# log the unit actually writes lives one level below the log root. Match the
# real path against the shipped globs rather than reading the file's text: a
# glob that misses it lets a crash-looping mount fill the root filesystem.
logrotate_globs=$(sed -n '1p' "$repo/infra/systemd/platinum-juicefs.logrotate")
logrotate_covers() {
  local candidate=$1 glob
  for glob in $logrotate_globs; do
    [ "$glob" = '{' ] && continue
    # shellcheck disable=SC2053
    case "$candidate" in $glob) return 0;; esac
  done
  return 1
}
logrotate_covers /var/lib/platinum/juicefs/log/dev/mount.log || {
  echo 'logrotate does not cover the JuiceFS mount log the unit writes' >&2
  exit 1
}
logrotate_covers /var/lib/platinum/juicefs/attachments/att-1/virtiofsd.log || {
  echo 'logrotate does not cover per-attachment virtiofsd logs' >&2
  exit 1
}
grep -q 'PT_HOST_JUICEFS_ENV_FILE' "$repo/infra/deploy-hosts.sh"

# The canonical installer must never shell-source the root-only EnvironmentFile.
# A valid carrier secret containing command substitution is inert text while it
# extracts only the two literal Development gate values.
installer_dir=$(mktemp -d)
installer_carrier="$installer_dir/juicefs.env"
installer_marker="$installer_dir/should-not-exist"
installer_copy="$installer_dir/install-juicefs.sh"
installer_runtime="$installer_dir/install-juicefs-runtime.sh"
installer_runtime_args="$installer_dir/install-juicefs-runtime.args"
installer_target="$installer_dir/installed-juicefs"
installer_archive="$installer_dir/juicefs.tar.gz"
mkdir -p "$installer_dir/bin"
mkdir -p "$installer_dir/good"
cat >"$installer_dir/good/juicefs" <<'EOF'
#!/usr/bin/env bash
if [ "${1:-}" = version ]; then printf '%s\n' 'JuiceFS version 1.4.1'; else printf '%s\n' 'verified-client'; fi
EOF
chmod 0755 "$installer_dir/good/juicefs"
(cd "$installer_dir/good" && tar -czf "$installer_archive" juicefs)
installer_archive_sha=$(shasum -a 256 "$installer_archive" | awk '{print $1}')
installer_binary_sha=$(shasum -a 256 "$installer_dir/good/juicefs" | awk '{print $1}')
# Start with an executable that self-reports 1.4.1 but has a different digest.
# The canonical installer delegates actual installation to the pinned runtime
# verifier; it must not inspect this legacy version output or source carrier
# credentials while deciding whether the Development gate is open.
cat >"$installer_target" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' 'JuiceFS version 1.4.1'
EOF
chmod 0755 "$installer_target"
sed -e "s|/etc/platinum/juicefs.env|$installer_carrier|g" \
    -e "s|/opt/platinum/infra/scripts/install-juicefs-runtime.sh|$installer_runtime|g" \
    -e "s|/usr/local/bin/juicefs|$installer_target|g" \
    -e "s|01ee09a21a9351a465e09906f113845e1c6a19bea70f530e5e2b2125b2dd3b82|$installer_archive_sha|" \
    -e "s|1e111b642668992e04d62377e218a24e263f76af12370facb9097353e5b8d208|$installer_binary_sha|" \
  "$repo/infra/scripts/install-juicefs.sh" >"$installer_copy"
cat >"$installer_dir/bin/curl" <<'EOF'
#!/usr/bin/env bash
[ "${1:-}" = -fsSLo ] || exit 1
cp "$PT_TEST_JUICEFS_ARCHIVE" "$2"
EOF
cat >"$installer_dir/bin/dpkg" <<'EOF'
#!/usr/bin/env bash
[ "${1:-}" = --print-architecture ] && { printf '%s\n' amd64; exit 0; }
exit 1
EOF
# The production installer deliberately assigns root:root. macOS test hosts do
# not provide a root group, so strip only ownership flags in this isolated fake
# while retaining the Linux production source assertion and all checksum logic.
cat >"$installer_dir/bin/install" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
args=()
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o|-g)
      shift
      [ "$#" -gt 0 ] || exit 2
      shift
      ;;
    *) args+=("$1"); shift ;;
  esac
done
/usr/bin/install "${args[@]}"
EOF
chmod 0755 "$installer_dir/bin/curl" "$installer_dir/bin/dpkg" "$installer_dir/bin/install"
cat >"$installer_runtime" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$@" >"$PT_TEST_RUNTIME_ARGS"
cp "$PT_TEST_RUNTIME_BINARY" "$PT_TEST_RUNTIME_TARGET"
EOF
chmod 0755 "$installer_runtime"
{
  printf 'PT_JUICEFS_VOLUMES_ENABLED=1\n'
  printf 'PT_JUICEFS_ENVIRONMENT=development\n'
  printf 'PT_JUICEFS_S3_SECRET_KEY=$(touch %s)\n' "$installer_marker"
} >"$installer_carrier"
PT_TEST_JUICEFS_ARCHIVE="$installer_archive" PT_TEST_RUNTIME_ARGS="$installer_runtime_args" PT_TEST_RUNTIME_BINARY="$installer_dir/good/juicefs" PT_TEST_RUNTIME_TARGET="$installer_target" env -u PT_JUICEFS_VOLUMES_ENABLED -u PT_JUICEFS_ENVIRONMENT PATH="$installer_dir/bin:$PATH" \
  bash "$installer_copy"
test ! -e "$installer_marker"
"$installer_target" | grep -Fxq verified-client
grep -Fxq /opt/platinum/dist/juicefs "$installer_runtime_args"
grep -Fxq /opt/platinum/dist/juicefs.sha256 "$installer_runtime_args"
rm -rf -- "$installer_dir"

carrier=$(mktemp)
trap 'rm -f -- "$carrier"' EXIT
printf 'PT_JUICEFS_VOLUMES_ENABLED=0\n' >"$carrier"
bash "$repo/infra/scripts/apply-host-juicefs-env.sh" --validate "$carrier"
if printf 'PT_JUICEFS_VOLUMES_ENABLED=1\n' >"$carrier"; then
  if bash "$repo/infra/scripts/apply-host-juicefs-env.sh" --validate "$carrier" >/dev/null 2>&1; then
    echo 'partial enabled JuiceFS carrier unexpectedly accepted' >&2
    exit 1
  fi
fi

# Fresh install and existing-host roll share the same narrow AppArmor helper.
# Exercise marker replacement and the parser reload with a fake profile, never
# the machine's actual AppArmor state.
apparmor_root=$(mktemp -d)
parser_log=$(mktemp)
parser="$apparmor_root/apparmor_parser"
mkdir -p "$apparmor_root/local"
printf '# test fusermount profile\n' >"$apparmor_root/fusermount3"
cat >"$parser" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$PT_TEST_APPARMOR_LOG"
EOF
chmod 0755 "$parser"
PT_TEST_APPARMOR_LOG="$parser_log" PT_JUICEFS_APPARMOR_ROOT="$apparmor_root" PT_JUICEFS_APPARMOR_PARSER="$parser" \
  PT_JUICEFS_VOLUMES_ENABLED=1 PT_JUICEFS_ENVIRONMENT=development DATA_ROOT=/var/platinum/data \
  bash "$repo/infra/scripts/configure-fusermount-apparmor.sh"
grep -Fq '/var/lib/platinum/juicefs/dev/' "$apparmor_root/local/fusermount3"
grep -Fq -- "-r $apparmor_root/fusermount3" "$parser_log"
PT_TEST_APPARMOR_LOG="$parser_log" PT_JUICEFS_APPARMOR_ROOT="$apparmor_root" PT_JUICEFS_APPARMOR_PARSER="$parser" \
  PT_JUICEFS_VOLUMES_ENABLED=0 DATA_ROOT=/var/platinum/data \
  bash "$repo/infra/scripts/configure-fusermount-apparmor.sh"
if grep -Fq '/var/lib/platinum/juicefs/dev/' "$apparmor_root/local/fusermount3"; then
  echo 'disabled/non-Development AppArmor output retained a JuiceFS rule' >&2
  exit 1
fi
for spec in 'staging staging' 'production prod'; do
  read -r environment lane <<< "$spec"
  PT_TEST_APPARMOR_LOG="$parser_log" PT_JUICEFS_APPARMOR_ROOT="$apparmor_root" PT_JUICEFS_APPARMOR_PARSER="$parser" \
    PT_JUICEFS_VOLUMES_ENABLED=1 PT_JUICEFS_ENVIRONMENT="$environment" DATA_ROOT=/var/platinum/data \
    bash "$repo/infra/scripts/configure-fusermount-apparmor.sh"
  grep -Fq "/var/lib/platinum/juicefs/$lane/" "$apparmor_root/local/fusermount3"
  ! grep -Fq '/var/lib/platinum/juicefs/dev/' "$apparmor_root/local/fusermount3"
done
rm -rf -- "$apparmor_root"
rm -f -- "$parser_log"

# The bootstrap launcher must keep the script's own diagnosis. cmd.Run() with a
# nil Stdout/Stderr discards both, which turned every careful refusal in
# juicefs-bootstrap.sh into a bare "JuiceFS command failed" with nothing to act
# on -- and that is the only channel the operator has for a format that refuses.
grep -q 'cmd.Stdout, cmd.Stderr = &scriptOutput, &scriptOutput' "$repo/hosts/host-agent/cmd/host-agent/juicefs_volumes.go"
