#!/usr/bin/env bash
# Root-only, idempotent bootstrap for the Development JuiceFS filesystem.
# It never uses --force: concurrent fresh hosts either win format or re-read
# and verify the winner's immutable filesystem identity.
set -euo pipefail

: "${PT_JUICEFS_VOLUMES_ENABLED:=0}"
[ "$PT_JUICEFS_VOLUMES_ENABLED" = 1 ] || exit 0
: "${PT_JUICEFS_META_URL:?}"
: "${PT_JUICEFS_META_PASSWORD_FILE:?}"
: "${PT_JUICEFS_META_TLS_CA_SHA256:?}"
: "${PT_JUICEFS_S3_ENDPOINT:?}"
: "${PT_JUICEFS_S3_REGION:?}"
: "${PT_JUICEFS_S3_BUCKET:?}"
: "${PT_JUICEFS_S3_PREFIX:?}"
: "${PT_JUICEFS_S3_ACCESS_KEY:?}"
: "${PT_JUICEFS_S3_SECRET_KEY:?}"
: "${PT_JUICEFS_FILESYSTEM_NAME:?}"
: "${PT_JUICEFS_BOOTSTRAP_OWNER:?PT_JUICEFS_BOOTSTRAP_OWNER must be explicitly 0 or 1}"
case "$PT_JUICEFS_BOOTSTRAP_OWNER" in 0|1) ;; *) echo 'invalid JuiceFS bootstrap owner flag' >&2; exit 2;; esac

[ -f "$PT_JUICEFS_META_PASSWORD_FILE" ] && [ ! -L "$PT_JUICEFS_META_PASSWORD_FILE" ] || exit 2
test "$(stat -c '%a' "$PT_JUICEFS_META_PASSWORD_FILE")" = 600
[ -f /etc/platinum/juicefs-meta-ca.pem ] && [ ! -L /etc/platinum/juicefs-meta-ca.pem ] || exit 2
test "$(stat -c '%a' /etc/platinum/juicefs-meta-ca.pem)" = 600
[ "$(sha256sum /etc/platinum/juicefs-meta-ca.pem | awk '{print $1}')" = "$PT_JUICEFS_META_TLS_CA_SHA256" ] || { echo 'JuiceFS metadata CA file mismatches carrier identity' >&2; exit 2; }
# JuiceFS CE documents ACCESS_KEY/SECRET_KEY (rather than command arguments)
# for object credentials. They are inherited only by this root-only process and
# never appear in ps, journald, a host command, or the bootstrap identity file.
export ACCESS_KEY="$PT_JUICEFS_S3_ACCESS_KEY"
export SECRET_KEY="$PT_JUICEFS_S3_SECRET_KEY"
export AWS_REGION="$PT_JUICEFS_S3_REGION"
export AWS_DEFAULT_REGION="$PT_JUICEFS_S3_REGION"

state_root=/var/lib/platinum/juicefs
install -d -m 0700 -o root -g root "$state_root"
lock="$state_root/bootstrap.lock"
exec 9>"$lock"
flock -w 45 9 || { echo 'JuiceFS bootstrap lock timeout' >&2; exit 1; }

result=$(mktemp "$state_root/config.XXXXXX")
trap 'rm -f -- "$result"' EXIT
script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=juicefs-identity.sh
. "$script_dir/juicefs-identity.sh"
meta_identity=$(juicefs_metadata_identity "$PT_JUICEFS_META_URL") || { echo 'JuiceFS metadata URL is not an allowed non-secret TLS identity' >&2; exit 2; }
endpoint=$(juicefs_canonical_endpoint "$PT_JUICEFS_S3_ENDPOINT") || { echo 'JuiceFS endpoint must be a canonical HTTP(S) origin' >&2; exit 2; }
prefix=${PT_JUICEFS_S3_PREFIX#/}
prefix=${prefix%/}
[ -n "$prefix" ] || { echo 'JuiceFS prefix is required' >&2; exit 2; }
[ -n "${PT_JUICEFS_FILESYSTEM_NAME:-}" ] && [[ "$PT_JUICEFS_FILESYSTEM_NAME" =~ ^[a-z0-9]([a-z0-9-]{1,61}[a-z0-9])$ ]] || {
  echo 'JuiceFS filesystem name must be 3-63 lowercase letters, digits, or hyphens' >&2; exit 2;
}
[ "$prefix" = "$PT_JUICEFS_FILESYSTEM_NAME" ] || { echo 'JuiceFS CE physical object prefix must equal filesystem name' >&2; exit 2; }
for existing_bucket in "${PT_S3_BUCKET:-}" "${PT_VOLUME_S3_BUCKET:-}"; do
  [ -z "$existing_bucket" ] || [ "$existing_bucket" != "$PT_JUICEFS_S3_BUCKET" ] || {
    echo 'JuiceFS bucket must differ from CAS and object-FUSE buckets' >&2; exit 2;
  }
done
# JuiceFS CE's S3/MinIO storage driver accepts only endpoint/bucket here. It
# prefixes physical object keys with the formatted filesystem name itself; a
# third path segment is not a supported namespace boundary.
expected_bucket="${endpoint}/${PT_JUICEFS_S3_BUCKET}"
expected_fp=$(juicefs_bootstrap_fingerprint "$PT_JUICEFS_META_URL" "$PT_JUICEFS_FILESYSTEM_NAME" "$PT_JUICEFS_S3_ENDPOINT" "$PT_JUICEFS_S3_REGION" "$PT_JUICEFS_S3_BUCKET" "$PT_JUICEFS_S3_PREFIX" "$PT_JUICEFS_META_TLS_CA_SHA256") || { echo 'JuiceFS bootstrap identity is unsafe' >&2; exit 2; }
run_juicefs() { "$script_dir/juicefs-with-meta-password.sh" /usr/local/bin/juicefs "$@"; }
read_config() { run_juicefs config "$PT_JUICEFS_META_URL" >"$result" 2>/dev/null; }
verify_config() {
	local actual_name actual_uuid actual_storage actual_bucket existing_fp existing_identity_version
	actual_name=$(jq -r '.Name // empty' "$result")
	actual_uuid=$(jq -r '.UUID // empty' "$result")
	actual_storage=$(jq -r '.Storage // empty' "$result")
	actual_bucket=$(jq -r '.Bucket // empty' "$result")
	[ "$actual_name" = "$PT_JUICEFS_FILESYSTEM_NAME" ] || return 1
	[ "$actual_storage" = s3 ] || return 1
	if [ "${actual_bucket%/}" = "${expected_bucket%/}/${prefix}" ]; then
		echo 'legacy JuiceFS bucket-path identity requires an explicit stopped-mount Development migration' >&2
		return 1
	fi
	[ "${actual_bucket%/}" = "${expected_bucket%/}" ] || return 1
	[ -n "$actual_uuid" ] || return 1
	[ -z "${PT_JUICEFS_FILESYSTEM_UUID:-}" ] || [ "$actual_uuid" = "$PT_JUICEFS_FILESYSTEM_UUID" ] || return 1
	if [ -f "$state_root/bootstrap.json" ]; then
		existing_fp=$(jq -r '.configFingerprint // empty' "$state_root/bootstrap.json" 2>/dev/null || true)
		existing_identity_version=$(jq -r '.identityVersion // 0' "$state_root/bootstrap.json" 2>/dev/null || true)
		# An identity written by this canonicalizer must match exactly. The only
		# migration exemption is an unversioned early Development state: it has
		# already passed the exact live name/storage/bucket verification above and
		# is rewritten once using the password-rotation-safe identity below.
		[ -z "$existing_fp" ] || [ "$existing_fp" = "$expected_fp" ] || [ "$existing_identity_version" = 0 ] || return 1
	fi
	printf '{"identityVersion":2,"name":"%s","uuid":"%s","storage":"s3","configFingerprint":"%s","updatedAt":"%s"}\n' \
		"$actual_name" "$actual_uuid" \
		"$expected_fp" \
    "$(date -u +%FT%TZ)" >"$state_root/bootstrap.json.tmp"
  chmod 0600 "$state_root/bootstrap.json.tmp"
  mv "$state_root/bootstrap.json.tmp" "$state_root/bootstrap.json"
}

if read_config; then
	verify_config || { echo 'existing JuiceFS filesystem identity is incompatible' >&2; exit 1; }
	exit 0
fi

# Only the control-plane-selected Development bootstrap owner may create an
# absent filesystem. flock only serializes one machine; this explicit flag is
# what prevents two freshly provisioned hosts from racing across the network.
[ "$PT_JUICEFS_BOOTSTRAP_OWNER" = 1 ] || { echo 'JuiceFS filesystem is absent; this host is not the designated bootstrap owner' >&2; exit 1; }
if ! run_juicefs format --storage s3 --bucket "$expected_bucket" \
	"$PT_JUICEFS_META_URL" "$PT_JUICEFS_FILESYSTEM_NAME" >"$result" 2>&1; then
  # A concurrent host may have formatted while this host was waiting. Re-read
  # and accept only the exact expected filesystem; never retry with --force.
  read_config && verify_config && exit 0
  echo 'JuiceFS format failed and no compatible filesystem was found' >&2
  exit 1
fi
read_config && verify_config || { echo 'formatted JuiceFS filesystem failed identity verification' >&2; exit 1; }
