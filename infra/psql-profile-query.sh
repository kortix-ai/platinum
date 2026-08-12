#!/usr/bin/env bash
# Execute one read/write verifier query against the active lane database. SQL
# arrives on stdin; credentials remain in the root-only profile and process env.
set -euo pipefail

if [ "$(id -u)" -ne 0 ]; then
  echo "psql-profile-query must run as root" >&2
  exit 1
fi

database_url="$(grep -m1 '^DATABASE_URL=' /etc/platinum.env | cut -d= -f2- | tr -d '"')"
[ -n "$database_url" ] || { echo "DATABASE_URL is missing" >&2; exit 1; }

mapfile -d '' -t dbparts < <(
  TARGET_URL="$database_url" python3 - <<'PY'
import os
import sys
from urllib.parse import unquote, urlparse

parsed = urlparse(os.environ["TARGET_URL"])
values = [
    parsed.hostname or "",
    str(parsed.port or 5432),
    unquote(parsed.username or ""),
    unquote(parsed.password or ""),
    (parsed.path or "/").lstrip("/"),
    "require" if parsed.hostname not in {"127.0.0.1", "localhost", "::1"} else "prefer",
]
sys.stdout.buffer.write(b"\0".join(value.encode() for value in values) + b"\0")
PY
)
unset database_url

export PGHOST="${dbparts[0]}" PGPORT="${dbparts[1]}" PGUSER="${dbparts[2]}"
export PGPASSWORD="${dbparts[3]}" PGDATABASE="${dbparts[4]}" PGSSLMODE="${dbparts[5]}"
unset dbparts
exec psql -v ON_ERROR_STOP=1 -A -t -F '|'
