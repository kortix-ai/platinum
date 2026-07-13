#!/usr/bin/env bash
# Emergency, one-host-safe repair for the HTTP data plane. This deliberately
# does not sync source, restart host-agent, or touch any running microVM.

set -euo pipefail

[ "$#" -gt 0 ] || { echo "usage: $0 <host-ip> [host-ip...]"; exit 2; }

for host in "$@"; do
  echo "repairing edge proxy on $host"
  ssh "$host" '
    set -euo pipefail
    sudo systemctl reset-failed platinum-edge-proxy || true
    sudo systemctl restart platinum-edge-proxy
    for i in $(seq 1 20); do
      if sudo systemctl is-active --quiet platinum-edge-proxy \
        && sudo ss -ltn | grep -qE ":80[[:space:]]"; then
        break
      fi
      sleep 1
    done
    sudo systemctl is-active --quiet platinum-edge-proxy
    sudo ss -ltn | grep -qE ":80[[:space:]]"
    code=$(curl -sS -o /dev/null -w "%{http_code}" --connect-timeout 2 http://127.0.0.1/)
    case "$code" in
      2*|3*|4*) ;;
      *) echo "edge loopback health failed: HTTP $code"; exit 1;;
    esac
    echo "edge proxy active, listening on :80, loopback HTTP $code"
  '
done
