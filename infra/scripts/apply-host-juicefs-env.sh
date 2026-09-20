#!/usr/bin/env bash
# Atomically install the complete lane-specific JuiceFS host carrier. Input is
# root-only plaintext rendered from the encrypted deployment profile; values
# are intentionally never printed. This script accepts no partial enabled
# configuration, so an upgrade cannot mix two metadata/object namespaces.
set -euo pipefail

mode=apply
[ "${1:-}" = --validate ] && { mode=validate; shift; }
input="${1:?usage: apply-host-juicefs-env.sh [--validate] CARRIER [DEST]}"
dest="${2:-/etc/platinum/juicefs.env}"
[ -f "$input" ] && [ ! -L "$input" ] || { echo 'JuiceFS carrier must be a regular file' >&2; exit 2; }

required=(PT_JUICEFS_VOLUMES_ENABLED PT_JUICEFS_ENVIRONMENT PT_JUICEFS_BOOTSTRAP_OWNER PT_JUICEFS_META_URL PT_JUICEFS_META_PASSWORD PT_JUICEFS_META_TLS_CA_BASE64 PT_JUICEFS_META_TLS_CA_SHA256 PT_JUICEFS_S3_ENDPOINT PT_JUICEFS_S3_REGION PT_JUICEFS_S3_BUCKET PT_JUICEFS_S3_PREFIX PT_JUICEFS_S3_PROJECT_ID PT_JUICEFS_S3_ACCESS_KEY PT_JUICEFS_S3_SECRET_KEY PT_JUICEFS_MOUNT_ROOT PT_JUICEFS_CACHE_DIR PT_JUICEFS_CACHE_SIZE_MIB PT_JUICEFS_FREE_SPACE_RATIO PT_JUICEFS_LOG_DIR PT_JUICEFS_FILESYSTEM_NAME)
# PT_JUICEFS_TRASH_DAYS and its apply gate are OPTIONAL, not required: a
# carrier that omits them gets the declared default (1 day) from
# juicefs-bootstrap.sh and the host agent, which agree on it. They are allowed
# here so that choosing a different retention, or asking for one to be applied
# to an already-formatted filesystem, is a configuration change rather than a
# code change. See hosts/host-agent/cmd/host-agent/juicefs_trash.go.
# The metadata-backup keys are OPTIONAL for the same reason: a carrier that
# omits them leaves platinum-juicefs-meta-backup.sh inert (it exits 0 unless
# PT_JUICEFS_META_BACKUP_ENABLED=1), and the destination defaults to a sibling
# of the object-data prefix. They are allowed here so that enabling the backup,
# nominating its owner host, or moving it to a separate bucket is configuration
# rather than a code change.
# The storage-node read-through keys are OPTIONAL and ALL-OR-NONE: a host with
# none of them mounts exactly as it does today, and a host with all four sends
# this mount's object traffic through a storage node on the tailnet. They are
# per-host rather than fleet-wide because `--bucket` is fixed at mount time —
# only some hosts have a node near them, and changing the answer costs a
# remount. See infra/scripts/juicefs-mount.sh for the blast radius.
allowed=("${required[@]}" PT_JUICEFS_FILESYSTEM_UUID PT_JUICEFS_GIT_WORKSPACES_ENABLED PT_JUICEFS_TRASH_DAYS PT_JUICEFS_TRASH_DAYS_APPLY \
  PT_JUICEFS_META_BACKUP_ENABLED PT_JUICEFS_META_BACKUP_OWNER PT_JUICEFS_META_BACKUP_BUCKET PT_JUICEFS_META_BACKUP_PREFIX \
  PT_JUICEFS_META_BACKUP_RETENTION_DAYS PT_JUICEFS_META_BACKUP_RETENTION_MIN \
  PT_JUICEFS_S3_READ_VIA PT_JUICEFS_S3_READ_VIA_ACCESS_KEY PT_JUICEFS_S3_READ_VIA_SECRET_KEY PT_JUICEFS_S3_READ_VIA_CA_FILE)
read_via_keys=(PT_JUICEFS_S3_READ_VIA PT_JUICEFS_S3_READ_VIA_ACCESS_KEY PT_JUICEFS_S3_READ_VIA_SECRET_KEY PT_JUICEFS_S3_READ_VIA_CA_FILE)
meta_backup_keys=(PT_JUICEFS_META_BACKUP_ENABLED PT_JUICEFS_META_BACKUP_OWNER PT_JUICEFS_META_BACKUP_BUCKET PT_JUICEFS_META_BACKUP_PREFIX \
  PT_JUICEFS_META_BACKUP_RETENTION_DAYS PT_JUICEFS_META_BACKUP_RETENTION_MIN)

# `/etc/platinum/juicefs.env` is parsed by systemd EnvironmentFile, not a
# shell. Keep every value written there in an unquoted provider-safe grammar so
# systemd's quote/backslash/percent handling cannot transform a credential or
# coordinate. The metadata password is the sole exception: it is moved to its
# own root-only file and never written to the EnvironmentFile.
validate_systemd_value() {
  key=$1 val=$2
  if [ "$key" = PT_JUICEFS_META_PASSWORD ]; then
    case "$val" in *$'\r'*|*$'\n'*) return 1;; esac
    return 0
  fi
  case "$val" in *[[:space:]]*) return 1;; esac
  for forbidden in '\' '"' "'" '`' '$' '%' '#'; do
    case "$val" in *"$forbidden"*) return 1;; esac
  done
  case "$key" in
    PT_JUICEFS_VOLUMES_ENABLED|PT_JUICEFS_BOOTSTRAP_OWNER|PT_JUICEFS_GIT_WORKSPACES_ENABLED) [[ "$val" =~ ^[01]$ ]] ;;
    PT_JUICEFS_ENVIRONMENT) [[ "$val" =~ ^(development|staging|production)$ ]] ;;
    PT_JUICEFS_META_URL) [[ "$val" =~ ^postgres://[A-Za-z0-9._-]+@[A-Za-z0-9.-]+(:[0-9]{1,5})?/juicefs_(dev|staging|prod)\?sslmode=(verify-ca|verify-full)\&sslrootcert=/etc/platinum/juicefs-meta-ca.pem\&max_open_conns=[1-4]\&max_idle_conns=[0-4]\&max_life_time=[1-9][0-9]*$ ]] ;;
    PT_JUICEFS_META_TLS_CA_BASE64) [[ "$val" =~ ^[A-Za-z0-9+/]+={0,2}$ ]] ;;
    PT_JUICEFS_META_TLS_CA_SHA256) [[ "$val" =~ ^[0-9a-f]{64}$ ]] ;;
    PT_JUICEFS_S3_ENDPOINT) [[ "$val" =~ ^https?://[A-Za-z0-9.-]+(:[0-9]{1,5})?$ ]] ;;
    PT_JUICEFS_S3_REGION) [[ "$val" =~ ^[A-Za-z0-9._-]+$ ]] ;;
    PT_JUICEFS_S3_PROJECT_ID) [[ "$val" =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]] ;;
    PT_JUICEFS_FILESYSTEM_NAME) [[ "$val" =~ ^[a-z0-9]([a-z0-9-]{1,61}[a-z0-9])$ ]] ;;
    PT_JUICEFS_S3_BUCKET) [[ "$val" =~ ^[A-Za-z0-9][A-Za-z0-9.-]{1,253}$ ]] ;;
    PT_JUICEFS_S3_PREFIX) [[ "$val" =~ ^[A-Za-z0-9._/-]+$ ]] && [[ "$val" != /* ]] && [[ "$val" != */ ]] && [[ "$val" != *//* ]] ;;
    PT_JUICEFS_S3_ACCESS_KEY|PT_JUICEFS_S3_SECRET_KEY) [[ "$val" =~ ^[A-Za-z0-9+/=_-]+$ ]] ;;
    # Tailnet-only, TLS-only, explicit port. A storage node terminates an S3
    # endpoint for other machines on a self-signed leaf; `http://` would make
    # the pinned CA meaningless, and an address outside 100.64.0.0/10 is one
    # this fleet has no private path to. The port is explicit because the agent
    # runs unprivileged and cannot bind 443.
    PT_JUICEFS_S3_READ_VIA) [[ "$val" =~ ^https://100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\.[0-9]+\.[0-9]+:[0-9]{4,5}$ ]] ;;
    PT_JUICEFS_S3_READ_VIA_ACCESS_KEY|PT_JUICEFS_S3_READ_VIA_SECRET_KEY) [[ "$val" =~ ^[A-Za-z0-9+/=_-]+$ ]] ;;
    # Absolute, no `//`, no trailing slash: the mount helper hands it to the Go
    # client as SSL_CERT_FILE and a relative path would resolve against
    # whatever directory systemd happened to start the unit in.
    PT_JUICEFS_S3_READ_VIA_CA_FILE) [[ "$val" =~ ^(/[A-Za-z0-9._-]+)+$ ]] ;;
    PT_JUICEFS_MOUNT_ROOT) [[ "$val" =~ ^/var/lib/platinum/juicefs/(dev|staging|prod)$ ]] ;;
    PT_JUICEFS_CACHE_DIR) [[ "$val" =~ ^/var/lib/platinum/juicefs/cache/[A-Za-z0-9._-]+$ ]] ;;
    PT_JUICEFS_LOG_DIR) [[ "$val" =~ ^/var/lib/platinum/juicefs/log/[A-Za-z0-9._-]+$ ]] ;;
    PT_JUICEFS_CACHE_SIZE_MIB) [[ "$val" =~ ^(1024|[1-3][0-9]{3}|4096)$ ]] ;;
    PT_JUICEFS_FREE_SPACE_RATIO) [[ "$val" =~ ^0\.(0[5-9]|[1-4][0-9]?|5|50)$ ]] ;;
    PT_JUICEFS_FILESYSTEM_UUID) [[ "$val" =~ ^[0-9A-Fa-f-]{36}$ ]] ;;
    # 0-30. The ceiling is not cosmetic: retained bytes are outside every
    # volume quota and a tenant controls the fill rate, so the reservoir is
    # (write bandwidth x retention) and nothing else bounds it.
    PT_JUICEFS_TRASH_DAYS) [[ "$val" =~ ^(0|[1-9]|[12][0-9]|30)$ ]] ;;
    PT_JUICEFS_TRASH_DAYS_APPLY) [[ "$val" =~ ^[01]$ ]] ;;
    PT_JUICEFS_META_BACKUP_ENABLED|PT_JUICEFS_META_BACKUP_OWNER) [[ "$val" =~ ^[01]$ ]] ;;
    PT_JUICEFS_META_BACKUP_BUCKET) [[ "$val" =~ ^[A-Za-z0-9][A-Za-z0-9.-]{1,253}$ ]] ;;
    PT_JUICEFS_META_BACKUP_PREFIX) [[ "$val" =~ ^[A-Za-z0-9._/-]+$ ]] && [[ "$val" != /* ]] && [[ "$val" != */ ]] && [[ "$val" != *//* ]] ;;
    # No leading zeros: `[ 010 -le 3650 ]` is an octal comparison, so a padded
    # value would be validated as a different number than the script reads.
    PT_JUICEFS_META_BACKUP_RETENTION_DAYS) [[ "$val" =~ ^(0|[1-9][0-9]{0,3})$ ]] && [ "$val" -le 3650 ] ;;
    PT_JUICEFS_META_BACKUP_RETENTION_MIN) [[ "$val" =~ ^[1-9][0-9]{0,3}$ ]] && [ "$val" -le 1000 ] ;;
    *) return 1 ;;
  esac
}
while IFS= read -r line || [ -n "$line" ]; do
  [ -z "$line" ] && continue
  [[ "$line" == *=* ]] || { echo 'invalid JuiceFS carrier line' >&2; exit 2; }
  key=${line%%=*}; val=${line#*=}; known=0
  for allowed_key in "${allowed[@]}"; do [ "$key" = "$allowed_key" ] && known=1; done
  [ "$known" = 1 ] || { echo "unsupported JuiceFS carrier key: $key" >&2; exit 2; }
  [ "$(grep -c "^${key}=" "$input")" -eq 1 ] || { echo "duplicate JuiceFS carrier key: $key" >&2; exit 2; }
  case "$val" in *$'\n'*|*$'\r'*) echo "unsafe JuiceFS carrier value: $key" >&2; exit 2;; esac
	validate_systemd_value "$key" "$val" || { echo "unsafe JuiceFS carrier value: $key" >&2; exit 2; }
done < "$input"
has_key() { grep -q "^${1}=" "$input"; }
value_of() { sed -n "s/^${1}=//p" "$input"; }
# Object-store key namespaces compare as path segments, so `a` must collide
# with `a/b` but not with `ab`.  Both sides are stripped of leading/trailing
# slashes first; an empty prefix means the whole bucket and therefore overlaps
# everything.
trim_namespace() { printf '%s' "$1" | sed -e 's#^/*##' -e 's#/*$##'; }
namespaces_overlap() {
  local a=$1 b=$2
  # An AND-OR list whose last command fails would abort the script under
  # `set -e`, so every early exit here is an explicit `if`.
  if [ -z "$a" ] || [ -z "$b" ]; then return 0; fi
  if [ "$a" = "$b" ]; then return 0; fi
  case "$a" in "$b"/*) return 0;; esac
  case "$b" in "$a"/*) return 0;; esac
  return 1
}
# Never source host.env: it contains credentials on some host types.  We need
# only these non-secret namespace coordinates to prevent a fresh install from
# attaching JuiceFS to a CAS or legacy object-FUSE bucket.  An explicit path is
# accepted solely for root-owned provisioning/tests; the normal apply path
# reads the host's existing carrier.
host_env=${PT_JUICEFS_HOST_ENV_FILE:-}
# `--validate` used to skip this block entirely, so a carrier validated
# anywhere but the target host reported PASS and then aborted the roll at
# apply time on a namespace collision it could have caught. Validate now reads
# the same file whenever it exists; off-host it still degrades to a skip, so
# the pass is only as strong as where you ran it.
if [ -z "$host_env" ] && { [ "$mode" = apply ] || [ -f /etc/platinum/host.env ]; }; then
  host_env=/etc/platinum/host.env
fi
host_value_of() {
  local key=$1 matches
  matches=$(grep -c "^${key}=" "$host_env" 2>/dev/null || true)
  [ "$matches" -le 1 ] || { echo "duplicate host namespace key: $key" >&2; exit 2; }
  [ "$matches" -eq 1 ] || return 0
  sed -n "s/^${key}=//p" "$host_env"
}

enabled=$(value_of PT_JUICEFS_VOLUMES_ENABLED)
if [ "$enabled" = 0 ]; then
  [ "$(grep -c '=' "$input")" -eq 1 ] || { echo 'disabled JuiceFS carrier must contain only PT_JUICEFS_VOLUMES_ENABLED=0' >&2; exit 2; }
elif [ "$enabled" = 1 ]; then
  for key in "${required[@]}"; do has_key "$key" || { echo "missing JuiceFS carrier key: $key" >&2; exit 2; }; done
  case "$(value_of PT_JUICEFS_ENVIRONMENT)" in
    development) lane=dev;; staging) lane=staging;; production) lane=prod;;
    *) echo 'invalid JuiceFS environment' >&2; exit 2;;
  esac
  [[ "$(value_of PT_JUICEFS_META_URL)" == */juicefs_${lane}\?* ]] || { echo 'JuiceFS metadata database does not match deployment lane' >&2; exit 2; }
  meta_url=$(value_of PT_JUICEFS_META_URL)
  [[ "$meta_url" =~ max_open_conns=([1-4]) ]] && meta_open=${BASH_REMATCH[1]} || { echo 'PT_JUICEFS_META_URL max_open_conns must be 1-4' >&2; exit 2; }
  [[ "$meta_url" =~ max_idle_conns=([0-4]) ]] && meta_idle=${BASH_REMATCH[1]} || { echo 'PT_JUICEFS_META_URL max_idle_conns must be 0-4' >&2; exit 2; }
  (( 10#$meta_idle <= 10#$meta_open )) || { echo 'PT_JUICEFS_META_URL max_idle_conns must not exceed max_open_conns' >&2; exit 2; }
  case "$(value_of PT_JUICEFS_BOOTSTRAP_OWNER)" in 0|1) ;; *) echo 'PT_JUICEFS_BOOTSTRAP_OWNER must be 0 or 1' >&2; exit 2;; esac
  # This disposable Development rig has one AppArmor-reviewed host-only mount
  # location. Accepting an arbitrary root here would defer failure until mount
  # time (or, worse, make policy and capability disagree across hosts).
  [ "$(value_of PT_JUICEFS_MOUNT_ROOT)" = "/var/lib/platinum/juicefs/$lane" ] || { echo 'PT_JUICEFS_MOUNT_ROOT must be the canonical deployment mount root' >&2; exit 2; }
  case "$(value_of PT_JUICEFS_CACHE_DIR)" in /var/lib/platinum/juicefs/cache/*) ;; *) echo 'PT_JUICEFS_CACHE_DIR must stay under the dedicated JuiceFS cache root' >&2; exit 2;; esac
  case "$(value_of PT_JUICEFS_LOG_DIR)" in /var/lib/platinum/juicefs/log/*) ;; *) echo 'PT_JUICEFS_LOG_DIR must stay under the dedicated JuiceFS log root' >&2; exit 2;; esac
  # CE 1.4.1 applies the formatted filesystem name as the physical S3 object
  # prefix. A bucket URL suffix is ignored by the driver, so accept only the
  # explicit one-to-one representation of that real namespace.
  [ "$(value_of PT_JUICEFS_S3_PREFIX)" = "$(value_of PT_JUICEFS_FILESYSTEM_NAME)" ] || { echo 'PT_JUICEFS_S3_PREFIX must equal PT_JUICEFS_FILESYSTEM_NAME for JuiceFS CE' >&2; exit 2; }
  read_via_present=0
  for key in "${read_via_keys[@]}"; do if has_key "$key"; then read_via_present=$((read_via_present + 1)); fi; done
  if [ "$read_via_present" -ne 0 ] && [ "$read_via_present" -ne "${#read_via_keys[@]}" ]; then
    echo "PT_JUICEFS_S3_READ_VIA_* is all-or-none: supply ${read_via_keys[*]} together, or none of them" >&2
    exit 2
  fi
  filesystem_name=$(value_of PT_JUICEFS_FILESYSTEM_NAME)
  [[ "$filesystem_name" =~ ^[a-z0-9]([a-z0-9-]{1,61}[a-z0-9])$ ]] || {
    echo 'PT_JUICEFS_FILESYSTEM_NAME must be 3-63 lowercase letters, digits, or hyphens' >&2; exit 2;
  }
  if [ -n "$host_env" ]; then
    [ -f "$host_env" ] && [ ! -L "$host_env" ] || { echo 'host namespace carrier must be a regular file' >&2; exit 2; }
    # A shared bucket is allowed; an overlapping key namespace is not. The
    # driver only ever addresses objects under its own prefix, so prefix
    # disjointness — not bucket disjointness — is what actually isolates the
    # blast radius. Requiring a third bucket blocked every fleet that already
    # spends both of its buckets on CAS and the object-FUSE volumes, and it
    # disagreed with `infra/env.sh`, which has always allowed a shared bucket
    # with non-overlapping prefixes. Endpoints are deliberately NOT compared:
    # the carrier spells one with a scheme and host.env spells one without, so
    # an endpoint comparison would read "different store" and skip the check.
    juicefs_bucket=$(value_of PT_JUICEFS_S3_BUCKET)
    juicefs_prefix=$(trim_namespace "$(value_of PT_JUICEFS_S3_PREFIX)")
    # The metadata backup is only a separate blast radius if its namespace is
    # separate. A backup written under the data prefix dies with the data.
    if has_key PT_JUICEFS_META_BACKUP_PREFIX; then
      meta_backup_bucket=$juicefs_bucket
      has_key PT_JUICEFS_META_BACKUP_BUCKET && meta_backup_bucket=$(value_of PT_JUICEFS_META_BACKUP_BUCKET)
      meta_backup_prefix=$(trim_namespace "$(value_of PT_JUICEFS_META_BACKUP_PREFIX)")
      if [ "$meta_backup_bucket" = "$juicefs_bucket" ] && namespaces_overlap "$meta_backup_prefix" "$juicefs_prefix"; then
        echo 'PT_JUICEFS_META_BACKUP_PREFIX must not overlap PT_JUICEFS_S3_PREFIX in the shared bucket' >&2
        exit 2
      fi
      for existing_key in PT_S3 PT_VOLUME_S3; do
        existing_bucket=$(host_value_of "${existing_key}_BUCKET")
        [ -n "$existing_bucket" ] || continue
        [ "$existing_bucket" = "$meta_backup_bucket" ] || continue
        existing_prefix=$(trim_namespace "$(host_value_of "${existing_key}_PREFIX")")
        if namespaces_overlap "$meta_backup_prefix" "$existing_prefix"; then
          echo "PT_JUICEFS_META_BACKUP_PREFIX must not overlap ${existing_key}_PREFIX in the shared bucket" >&2
          exit 2
        fi
      done
    fi
    for existing_key in PT_S3 PT_VOLUME_S3; do
      existing_bucket=$(host_value_of "${existing_key}_BUCKET")
      [ -n "$existing_bucket" ] || continue
      [ "$existing_bucket" = "$juicefs_bucket" ] || continue
      existing_prefix=$(trim_namespace "$(host_value_of "${existing_key}_PREFIX")")
      if namespaces_overlap "$juicefs_prefix" "$existing_prefix"; then
        echo "PT_JUICEFS_S3_PREFIX must not overlap ${existing_key}_PREFIX in the shared bucket" >&2
        exit 2
      fi
    done
  fi
else
  echo 'PT_JUICEFS_VOLUMES_ENABLED must be 0 or 1' >&2; exit 2
fi
[ "$mode" = validate ] && exit 0

install -d -m 0700 -o root -g root /etc/platinum
if [ "$enabled" = 0 ]; then
  printf 'PT_JUICEFS_VOLUMES_ENABLED=0\n' >"$dest.tmp"
else
  umask 077
  # Validate the complete new CA before changing either root-only metadata
  # file. A corrupt carrier therefore leaves the active password/CA pair
  # untouched until the final two renames and EnvironmentFile replacement.
  base64 -d < <(printf '%s' "$(value_of PT_JUICEFS_META_TLS_CA_BASE64)") >/etc/platinum/juicefs-meta-ca.pem.tmp
  actual_ca_sha256=$(sha256sum /etc/platinum/juicefs-meta-ca.pem.tmp | awk '{print $1}')
  [ "$actual_ca_sha256" = "$(value_of PT_JUICEFS_META_TLS_CA_SHA256)" ] || { rm -f /etc/platinum/juicefs-meta-ca.pem.tmp; echo 'JuiceFS metadata CA digest mismatch' >&2; exit 2; }
  chmod 0600 /etc/platinum/juicefs-meta-ca.pem.tmp
  printf '%s' "$(value_of PT_JUICEFS_META_PASSWORD)" >/etc/platinum/juicefs-meta-password.tmp
  chmod 0600 /etc/platinum/juicefs-meta-password.tmp
  mv /etc/platinum/juicefs-meta-ca.pem.tmp /etc/platinum/juicefs-meta-ca.pem
  mv /etc/platinum/juicefs-meta-password.tmp /etc/platinum/juicefs-meta-password
  {
    for key in "${required[@]}"; do
      [ "$key" = PT_JUICEFS_META_PASSWORD ] || [ "$key" = PT_JUICEFS_META_TLS_CA_BASE64 ] && continue
      printf '%s=%s\n' "$key" "$(value_of "$key")"
    done
    printf 'PT_JUICEFS_META_PASSWORD_FILE=/etc/platinum/juicefs-meta-password\n'
    has_key PT_JUICEFS_FILESYSTEM_UUID && printf 'PT_JUICEFS_FILESYSTEM_UUID=%s\n' "$(value_of PT_JUICEFS_FILESYSTEM_UUID)"
    if has_key PT_JUICEFS_GIT_WORKSPACES_ENABLED; then
      case "$(value_of PT_JUICEFS_GIT_WORKSPACES_ENABLED)" in 0|1) ;; *) echo 'PT_JUICEFS_GIT_WORKSPACES_ENABLED must be 0 or 1' >&2; exit 2;; esac
      printf 'PT_JUICEFS_GIT_WORKSPACES_ENABLED=%s\n' "$(value_of PT_JUICEFS_GIT_WORKSPACES_ENABLED)"
    fi
    # `if`, not `has_key ... && printf`: this is the LAST statement in the
    # redirected group, and an AND-OR list whose final iteration finds no key
    # would make the whole group exit non-zero under `set -e`.
    for key in "${meta_backup_keys[@]}" "${read_via_keys[@]}"; do
      if has_key "$key"; then printf '%s=%s\n' "$key" "$(value_of "$key")"; fi
    done
  } >"$dest.tmp"
fi
chmod 0600 "$dest.tmp"
mv "$dest.tmp" "$dest"
