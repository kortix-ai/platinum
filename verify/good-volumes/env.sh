#!/usr/bin/env bash
# Shared settings for the good-volumes rig. Sourced by every script here.
# Nothing secret lives in this file: secrets are in .rig.env (gitignored and
# listed in .git/info/exclude), written once by mkenv.sh.
set -euo pipefail

GV_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
GV_ROOT="$(cd "$GV_DIR/../.." && pwd)"
export GV_DIR GV_ROOT

export GV_CP_PORT="${GV_CP_PORT:-3092}"
export GV_WEB_PORT="${GV_WEB_PORT:-3093}"
export GV_DB="${GV_DB:-pt_good_volumes}"
export GV_DB_URL="${GV_DB_URL:-postgres://$(whoami)@127.0.0.1:5432/${GV_DB}}"

# The Mac's tailnet address: hosts reach the CP here.
export GV_MAC_TS="${GV_MAC_TS:-100.90.243.126}"
export GV_CP_URL_FLEET="http://${GV_MAC_TS}:${GV_CP_PORT}"
export GV_CP="${GV_CP:-http://localhost:${GV_CP_PORT}}"

# Fleet (tailnet). midday only hosts the L2 block cache.
export GV_HOSTS="${GV_HOSTS:-100.85.91.114 100.84.113.65}"
export GV_L2_HOST="${GV_L2_HOST:-100.110.106.21}"
export GV_SSH_KEY="${GV_SSH_KEY:-$HOME/.ssh/id_ed25519}"
GV_SSH_OPTS=(-i "$GV_SSH_KEY" -o ConnectTimeout=10 -o BatchMode=yes -o ServerAliveInterval=15 -o ServerAliveCountMax=40)

# Volume object storage. Keys land at <bucket>/<prefix>/vol/... (contract s.3).
export GV_S3_ENDPOINT="${GV_S3_ENDPOINT:-s3.fr-par.scw.cloud}"
export GV_S3_REGION="${GV_S3_REGION:-fr-par}"
export GV_S3_BUCKET="${GV_S3_BUCKET:-platinum-storage-bench-disposable}"
export GV_S3_PREFIX="${GV_S3_PREFIX:-gv}"

# The rig template: a copy of the fleet's seqtest-ubuntu rootfs (Ubuntu, present on both hosts) with this branch's
# invm-agent written in (deploy-hosts.sh builds it on each host).
export GV_TEMPLATE_NAME="${GV_TEMPLATE_NAME:-gv-base}"
export GV_TEMPLATE_ID="${GV_TEMPLATE_ID:-tpl_gvbase}"
export GV_TEMPLATE_SRC="${GV_TEMPLATE_SRC:-/var/platinum/data/templates/beapgmlbat7ityy9tgbzywhujqyudop7__seqtest-ubuntu/rootfs.ext4}"
export GV_TEMPLATE_DIR="${GV_TEMPLATE_DIR:-/var/platinum/data/templates/gv__gv-base}"

# The CP refuses to boot below Bun 1.4.2.
export GV_BUN="${GV_BUN:-$HOME/.cache/platinum-rig/bin/bun}"

export GV_STATE="$GV_DIR/.state"
mkdir -p "$GV_STATE"
export GV_CP_LOG="${GV_CP_LOG:-$GV_STATE/cp.log}"
export GV_WEB_LOG="${GV_WEB_LOG:-$GV_STATE/web.log}"

# The per-user macOS TMPDIR has been seen root-owned, which kills the CP inside
# a mkdtemp before it binds.
export TMPDIR="${GV_TMPDIR:-/tmp}"

gv_pid_on_port() { lsof -nP -iTCP:"$1" -sTCP:LISTEN -t 2>/dev/null | head -1 || true; }
gv_listeners() { lsof -nP -iTCP:"$1" -sTCP:LISTEN -t 2>/dev/null | wc -l | tr -d ' '; }

gv_require_bun() {
  [ -x "$GV_BUN" ] || { echo "bun not found at $GV_BUN (need >= 1.4.2; set GV_BUN)" >&2; return 1; }
  local v; v="$("$GV_BUN" --version)"
  case "$v" in 1.4.*|1.5.*|1.[6-9].*|2.*) ;; *) echo "bun $v is below the 1.4.2 floor" >&2; return 1;; esac
}

gv_require_env() {
  [ -f "$GV_DIR/.rig.env" ] || { echo "missing $GV_DIR/.rig.env: run ./mkenv.sh" >&2; return 1; }
}

# Reads one key from .rig.env without sourcing it (values may be unquoted).
gv_env_get() { sed -n "s/^$1=//p" "$GV_DIR/.rig.env" | tail -1; }

gv_ssh() { local h="$1"; shift; ssh "${GV_SSH_OPTS[@]}" "ubuntu@$h" "$@"; }
