#!/usr/bin/env bash
# Install the one approved JuiceFS CE client used by Platinum Development.
# Kept separate so a fresh host and an existing-host roll share the exact same
# immutable artifact and checksum verification.
set -euo pipefail
# Existing-host rolls invoke this root-only helper directly; a fresh installer
# passes the same variables in its process environment. Never make the binary
# installation an implicit staging/production side effect.
if [ -z "${PT_JUICEFS_VOLUMES_ENABLED:-}" ] && [ -r /etc/platinum/juicefs.env ]; then
  # This carrier also contains object-store credentials. It is an
  # EnvironmentFile, not shell source: never `.` it here, even as root. Read
  # only the two literal installer gate values and leave every credential as
  # inert text (including `$()`, backticks, spaces, and shell metacharacters).
  carrier_value() {
    key=$1
    awk -v key="$key" '
      index($0, key "=") == 1 {
        if (seen++) exit 3
        value = substr($0, length(key) + 2)
      }
      END { if (seen != 1) exit 2; print value }
    ' /etc/platinum/juicefs.env
  }
  PT_JUICEFS_VOLUMES_ENABLED=$(carrier_value PT_JUICEFS_VOLUMES_ENABLED) || {
    echo 'JuiceFS installer carrier enabled gate is invalid' >&2; exit 2;
  }
  PT_JUICEFS_ENVIRONMENT=$(carrier_value PT_JUICEFS_ENVIRONMENT) || {
    echo 'JuiceFS installer carrier environment gate is invalid' >&2; exit 2;
  }
fi
[ "${PT_JUICEFS_VOLUMES_ENABLED:-0}" = 1 ] && [[ "${PT_JUICEFS_ENVIRONMENT:-}" =~ ^(development|staging|production)$ ]] \
  || { echo 'JuiceFS installer requires a deployment environment and an enabled carrier' >&2; exit 2; }
exec /opt/platinum/infra/scripts/install-juicefs-runtime.sh /opt/platinum/dist/juicefs /opt/platinum/dist/juicefs.sha256
