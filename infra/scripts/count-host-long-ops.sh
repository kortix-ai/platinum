#!/usr/bin/env bash
# Count host operations that a host-agent restart would interrupt.
#
# Match the executable column first, then its argv. Searching every command line
# with pgrep -f is unsafe here: deploy-hosts sends its whole multiline rollout
# program through `ssh ... sh -c`, so that parent command contains the detector's
# own tar/template/podman patterns and can look busy while the host is idle.

set -euo pipefail

if [ "${1:-}" = "--stdin" ]; then
  process_table=/dev/stdin
else
  process_table="$(mktemp)"
  trap 'rm -f "$process_table"' EXIT
  LC_ALL=C ps -eo comm=,args= > "$process_table"
fi

awk '
  {
    comm = $1
    args = $0
    sub(/^[^[:space:]]+[[:space:]]+/, "", args)

    if (comm == "tar" && args ~ /\.tar\.zst([[:space:]]|$)/) {
      busy++
      next
    }
    if (comm == "podman" && args ~ /(^|[[:space:]])(build|pull)([[:space:]]|$)/) {
      busy++
      next
    }
    if ((comm == "bash" || comm == "sh" || comm ~ /^template-from-/) &&
        args ~ /(^|\/)template-from-docker\.sh([[:space:]]|$)/) {
      busy++
    }
  }
  END { print busy + 0 }
' "$process_table"
