#!/usr/bin/env bash
# Shared settings for the unified-volumes local development environment.
# Sourced by up.sh / down.sh / reset.sh / check.sh. No secrets live here —
# they live in apps/api/.env.local, which is gitignored.
set -euo pipefail

UV_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
export UV_ROOT

# Ports were chosen to avoid every listener observed on this machine:
#   3000 suna web · 3002 legacy rig CP · 3031/3035/3075 misc · 3062 another rig CP
#   3074 storage-billing rig CP · 3092/3093 reserved for the Lix evaluation
export UV_CP_PORT="${UV_CP_PORT:-3082}"
export UV_WEB_PORT="${UV_WEB_PORT:-3083}"

export UV_DB="${UV_DB:-pt_unified_volumes}"
export UV_DB_URL="${UV_DB_URL:-postgres://$(whoami)@localhost:5432/${UV_DB}}"

# The control plane refuses to boot below this Bun floor (streamed HTTP responses
# are unbounded when a client stops reading on older builds).
export UV_BUN="${UV_BUN:-/private/tmp/claude-501/-Users-allenabraham999-platinum/8d6cc3a1-1bda-47ae-a48f-481b754c6f02/scratchpad/bun142/bin/bun}"

export UV_CP_LOG="${UV_CP_LOG:-/tmp/uv-cp.log}"
export UV_WEB_LOG="${UV_WEB_LOG:-/tmp/uv-web.log}"

# macOS per-user TMPDIR has been observed root-owned and unwritable, which kills
# the CP at boot inside a mkdtemp before it ever binds. Pin it somewhere writable.
export TMPDIR="${TMPDIR_OVERRIDE:-/tmp}"

uv_pid_on_port() { lsof -nP -iTCP:"$1" -sTCP:LISTEN -t 2>/dev/null | head -1 || true; }

uv_require_bun() {
  [ -x "$UV_BUN" ] || { echo "bun not found at $UV_BUN" >&2; return 1; }
  local v; v="$("$UV_BUN" --version)"
  case "$v" in 1.4.*|1.5.*|2.*) ;; *) echo "bun $v is below the 1.4.2 floor" >&2; return 1;; esac
}
