#!/usr/bin/env bash
# Execute one JuiceFS CE command with its metadata password supplied through
# the documented META_PASSWORD environment variable.  The long-lived systemd
# environment retains only a root-only password-file path; this short-lived
# wrapper reads it immediately before exec so neither argv nor systemctl's
# Environment= snapshot contains the secret.
set -euo pipefail

: "${PT_JUICEFS_META_PASSWORD_FILE:?}"
[ "$#" -gt 0 ] || { echo 'usage: juicefs-with-meta-password.sh COMMAND [ARGS...]' >&2; exit 2; }
[ -f "$PT_JUICEFS_META_PASSWORD_FILE" ] && [ ! -L "$PT_JUICEFS_META_PASSWORD_FILE" ] || exit 2
password_mode=$(stat -c '%a' "$PT_JUICEFS_META_PASSWORD_FILE" 2>/dev/null || stat -f '%Lp' "$PT_JUICEFS_META_PASSWORD_FILE")
test "$password_mode" = 600

# The carrier writer rejects CR/LF, so a byte-for-byte read is safe for the
# CE environment interface.  Do not use command arguments (including `env
# META_PASSWORD=...`): they are visible in process listings during exec.
IFS= read -r -d '' meta_password <"$PT_JUICEFS_META_PASSWORD_FILE" || true
[ -n "$meta_password" ] && [[ "$meta_password" != *$'\r'* && "$meta_password" != *$'\n'* ]] \
  || { echo 'JuiceFS metadata password file is empty or malformed' >&2; exit 2; }
export META_PASSWORD="$meta_password"
unset meta_password
# The child needs the standard JuiceFS object-store variables but none of the
# root carrier coordinates.  This keeps accidental child environment dumps
# from carrying the password-file location or the full PT_JUICEFS_* surface.
unset PT_JUICEFS_META_PASSWORD_FILE PT_JUICEFS_META_URL PT_JUICEFS_S3_ENDPOINT \
  PT_JUICEFS_S3_REGION PT_JUICEFS_S3_BUCKET PT_JUICEFS_S3_PREFIX \
  PT_JUICEFS_S3_ACCESS_KEY PT_JUICEFS_S3_SECRET_KEY PT_JUICEFS_S3_PROJECT_ID \
  PT_JUICEFS_MOUNT_ROOT PT_JUICEFS_CACHE_DIR PT_JUICEFS_CACHE_SIZE_MIB \
  PT_JUICEFS_FREE_SPACE_RATIO PT_JUICEFS_LOG_DIR PT_JUICEFS_FILESYSTEM_NAME \
  PT_JUICEFS_FILESYSTEM_UUID PT_JUICEFS_META_TLS_CA_SHA256
exec "$@"
