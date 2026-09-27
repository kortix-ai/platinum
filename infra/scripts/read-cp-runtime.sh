#!/usr/bin/env bash
# Read the active process, not /etc/platinum.env: a regional node overrides the
# lane database in node.env, and a staged environment file can precede its swap.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
target="${1:?control-plane SSH target required}"
mode="${2:?metadata or query required}"
case "$mode" in metadata|query) ;; *) echo 'read-cp-runtime: invalid mode' >&2; exit 2;; esac
CP_HOSTS="cp=$target" CP_ALIAS= python3 "$ROOT/infra/scripts/select-cp-targets.py" >/dev/null
# Only committed program text enters the SSH command. SQL travels over stdin;
# remote secrets enter psql through its environment, never its argument list.
program=$(python3 -c 'from pathlib import Path; import sys; print(Path(sys.argv[1]).read_bytes().hex())' "$ROOT/infra/scripts/cp-runtime-read.py")
"${SSH_BIN:-ssh}" -o BatchMode=yes -o ConnectTimeout=15 "$target" \
  "sudo -n python3 -c 'exec(bytes.fromhex(\"$program\"))' '$mode'"
