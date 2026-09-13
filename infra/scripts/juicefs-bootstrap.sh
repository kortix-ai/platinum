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

# JuiceFS Trash retention, declared rather than inherited.
#
# `juicefs format` defaults TrashDays to 1 and this script never passed the
# flag, so every deleted tenant byte was retained for a day that nobody chose,
# in a filesystem-wide `.trash` that sits outside every volume's directory
# quota. The host agent's own deletes all use `rmr --skip-trash`; a tenant `rm`
# inside a guest cannot. The full reasoning for the value, and for why zero was
# considered and left to an operator rather than taken here, is in
# hosts/host-agent/cmd/host-agent/juicefs_trash.go. Keep the two in step.
#
# One day is the shipped value. The ceiling is thirty because the reservoir
# scales linearly with retention and a tenant controls the fill rate.
: "${PT_JUICEFS_TRASH_DAYS:=1}"
[[ "$PT_JUICEFS_TRASH_DAYS" =~ ^(0|[1-9]|[12][0-9]|30)$ ]] || { echo 'PT_JUICEFS_TRASH_DAYS must be an integer between 0 and 30' >&2; exit 2; }
# Changing retention rewrites one field of a filesystem-wide format record that
# every organization and every volume shares, and lowering it to zero EMPTIES
# the existing trash for all of them at once. That must never be a side effect
# of a host reboot, so an already-formatted filesystem is only RE-configured
# when an operator asks for it explicitly, on the designated bootstrap owner.
# Without the flag a divergence is reported loudly and the host continues:
# a mismatched retention is a policy problem, not a reason to refuse to mount.
: "${PT_JUICEFS_TRASH_DAYS_APPLY:=0}"
case "$PT_JUICEFS_TRASH_DAYS_APPLY" in 0|1) ;; *) echo 'PT_JUICEFS_TRASH_DAYS_APPLY must be 0 or 1' >&2; exit 2;; esac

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
	# trashDays is recorded but deliberately NOT part of configFingerprint. The
	# fingerprint is the storage-identity contract the control plane fences the
	# fleet on; a retention policy has no bearing on whether two hosts are
	# looking at the same filesystem, and folding it in would cordon every host
	# the moment an operator edited one number.
	printf '{"identityVersion":2,"name":"%s","uuid":"%s","storage":"s3","configFingerprint":"%s","trashDays":%s,"declaredTrashDays":%s,"updatedAt":"%s"}\n' \
		"$actual_name" "$actual_uuid" \
		"$expected_fp" \
		"$(jq -r '.TrashDays // -1' "$result")" "$PT_JUICEFS_TRASH_DAYS" \
    "$(date -u +%FT%TZ)" >"$state_root/bootstrap.json.tmp"
  chmod 0600 "$state_root/bootstrap.json.tmp"
  mv "$state_root/bootstrap.json.tmp" "$state_root/bootstrap.json"
}

# reconcile_trash_days never fails the bootstrap. It reports, and it applies
# only under the explicit operator flag on the designated owner. `--yes` is
# required because this runs non-interactively and `juicefs config` prompts
# before a change to 0; the human gate has been moved to the apply flag above,
# which is the only place a person can set it.
reconcile_trash_days() {
	local live
	live=$(jq -r '.TrashDays // empty' "$result" 2>/dev/null || true)
	[ -n "$live" ] || { echo 'JuiceFS filesystem did not report a trash retention' >&2; return 0; }
	[ "$live" != "$PT_JUICEFS_TRASH_DAYS" ] || return 0
	if [ "$PT_JUICEFS_TRASH_DAYS_APPLY" != 1 ] || [ "$PT_JUICEFS_BOOTSTRAP_OWNER" != 1 ]; then
		echo "JuiceFS trash retention is ${live} days but this fleet declares ${PT_JUICEFS_TRASH_DAYS}; not applied (set PT_JUICEFS_TRASH_DAYS_APPLY=1 on the bootstrap owner)" >&2
		return 0
	fi
	# Lowering an EXISTING retention to zero is not a configuration change: it
	# empties the current trash for every organization on the filesystem, on the
	# spot, with no undo and no notice to anyone whose files are in it. A boot
	# script must never be able to do that, however many flags are set. Formatting
	# a NEW filesystem with zero is fine and stays supported above — there is
	# nothing there to destroy.
	if [ "$PT_JUICEFS_TRASH_DAYS" = 0 ]; then
		echo "refusing to lower JuiceFS trash retention from ${live} to 0 automatically: that purges the existing trash for every organization at once. Run juicefs config --trash-days 0 by hand, deliberately." >&2
		return 0
	fi
	echo "applying declared JuiceFS trash retention: ${live} -> ${PT_JUICEFS_TRASH_DAYS} days (filesystem-wide)" >&2
	if ! run_juicefs config "$PT_JUICEFS_META_URL" --trash-days "$PT_JUICEFS_TRASH_DAYS" --yes >/dev/null 2>&1; then
		echo 'JuiceFS trash retention change failed' >&2
		return 0
	fi
	read_config || return 0
	live=$(jq -r '.TrashDays // empty' "$result" 2>/dev/null || true)
	[ "$live" = "$PT_JUICEFS_TRASH_DAYS" ] || echo 'JuiceFS trash retention did not converge to the declared value' >&2
	verify_config || true
}

if read_config; then
	verify_config || { echo 'existing JuiceFS filesystem identity is incompatible' >&2; exit 1; }
	reconcile_trash_days
	exit 0
fi

# Only the control-plane-selected Development bootstrap owner may create an
# absent filesystem. flock only serializes one machine; this explicit flag is
# what prevents two freshly provisioned hosts from racing across the network.
[ "$PT_JUICEFS_BOOTSTRAP_OWNER" = 1 ] || { echo 'JuiceFS filesystem is absent; this host is not the designated bootstrap owner' >&2; exit 1; }
# --trash-days is passed explicitly so a fresh filesystem is born with the
# declared retention rather than JuiceFS CE's built-in default.
if ! run_juicefs format --storage s3 --bucket "$expected_bucket" \
	--trash-days "$PT_JUICEFS_TRASH_DAYS" \
	"$PT_JUICEFS_META_URL" "$PT_JUICEFS_FILESYSTEM_NAME" >"$result" 2>&1; then
  # A concurrent host may have formatted while this host was waiting. Re-read
  # and accept only the exact expected filesystem; never retry with --force.
  if read_config && verify_config; then
    reconcile_trash_days
    exit 0
  fi
  echo 'JuiceFS format failed and no compatible filesystem was found' >&2
  exit 1
fi
read_config && verify_config || { echo 'formatted JuiceFS filesystem failed identity verification' >&2; exit 1; }
reconcile_trash_days
