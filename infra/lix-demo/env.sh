#!/usr/bin/env bash
# Shared settings for the EXPERIMENTAL Lix volume demo rig.
# Sourced by start.sh / stop.sh / reset.sh / seed.sh / check.sh.
#
# NO SECRET VALUE LIVES IN THIS FILE. The rig's secrets are generated on first
# start into .run/cp.env (mode 0600), which .gitignore excludes.
set -euo pipefail

LIXD_HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LIXD_ROOT="$(cd "$LIXD_HERE/../.." && pwd)"
export LIXD_HERE LIXD_ROOT

# Ports. This machine hosts several unrelated stacks; these two are reserved for
# the Lix evaluation and collide with none of them (see README.md).
export LIXD_CP_PORT="${LIXD_CP_PORT:-3092}"
export LIXD_WEB_PORT="${LIXD_WEB_PORT:-3093}"
# lixvold, the daemon that owns every Lix repository. Loopback only.
export LIXD_DAEMON_PORT="${LIXD_DAEMON_PORT:-3094}"

export LIXD_DB="${LIXD_DB:-pt_uv_lix}"
# The local default superuser is this machine's login user.
export LIXD_DB_URL="${LIXD_DB_URL:-postgres://$(whoami)@localhost:5432/${LIXD_DB}}"

# The control plane refuses to boot below the 1.4.2 Bun floor.
export LIXD_BUN="${LIXD_BUN:-/private/tmp/claude-501/-Users-allenabraham999-platinum/8d6cc3a1-1bda-47ae-a48f-481b754c6f02/scratchpad/bun142/bin/bun}"

# Everything this rig writes at runtime.
export LIXD_RUN="${LIXD_RUN:-$LIXD_HERE/.run}"
export LIXD_ENV_FILE="$LIXD_RUN/cp.env"
export LIXD_KEY_FILE="$LIXD_RUN/api-key"
export LIXD_ORG_FILE="$LIXD_RUN/org-id"
export LIXD_VOLUME_FILE="$LIXD_RUN/volume-id"
# The demo's own data directory. reset.sh deletes THIS and nothing else.
export LIXD_DATA_DIR="${LIXD_DATA_DIR:-$LIXD_RUN/data}"

# macOS per-user TMPDIR has been observed root-owned and unwritable, which kills
# the control plane at boot inside a mkdtemp before it ever binds.
export TMPDIR="${LIXD_TMPDIR:-/tmp}"

lixd_pids_on_port() { lsof -nP -iTCP:"$1" -sTCP:LISTEN -t 2>/dev/null || true; }
lixd_pid_cwd() { lsof -a -p "$1" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p' | head -1; }

lixd_require_bun() {
  [ -x "$LIXD_BUN" ] || { echo "bun not found at $LIXD_BUN (set LIXD_BUN=…)" >&2; return 1; }
  local v; v="$("$LIXD_BUN" --version)"
  case "$v" in 1.4.*|1.5.*|2.*) ;; *) echo "bun $v is below the 1.4.2 floor" >&2; return 1;; esac
}

# A port that is already bound is a REFUSAL, never something to work around.
# The control plane sets SO_REUSEPORT, so a second instance would silently
# co-bind and split traffic instead of failing.
lixd_require_free_port() {
  local port="$1" label="$2" pids
  pids="$(lixd_pids_on_port "$port")"
  [ -z "$pids" ] && return 0
  echo "REFUSED: $label port :$port is already in use by pid(s) $(echo "$pids" | tr '\n' ' ')." >&2
  echo "         This rig never adopts or kills a process it did not start. Free the port, or" >&2
  echo "         re-run with LIXD_${label}_PORT set to an unused one." >&2
  return 1
}
