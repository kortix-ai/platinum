#!/usr/bin/env bash
# Emergency, one-host-safe repair for the HTTP data plane. This deliberately
# does not sync source, restart host-agent, or touch any running microVM.

set -euo pipefail

[ "$#" -gt 0 ] || { echo "usage: $0 <host-ip> [host-ip...]"; exit 2; }

for host in "$@"; do
  echo "repairing edge proxy on $host"
  ssh "$host" '
    set -euo pipefail
    diagnose() {
      sudo systemctl show platinum-edge-proxy \
        -p ActiveState -p SubState -p Result -p ExecMainCode -p ExecMainStatus \
        --no-pager || true
      sudo journalctl -u platinum-edge-proxy -n 60 --no-pager 2>&1 \
        | sed -E "s#(postgres(ql)?://)[^ @]+@#\\1REDACTED@#g; s#(Bearer )[A-Za-z0-9._-]+#\\1REDACTED#g" \
        || true
    }
    # deploy-hosts.sh syncs the edge source but historically did not refresh
    # its dependencies. Install the checked-in lockfile before restarting so a
    # newly-added import cannot turn a routine service restart into a crash loop.
    # The synced edge source may need a newer Bun than the host has (a roll
    # that stopped at a gate). Install it first; a no-op when already current.
    sudo bash /opt/platinum/infra/scripts/install-host-bun.sh
    sudo install -d -o platinum -g platinum /opt/platinum/apps/edge/node_modules
    sudo -u platinum /usr/local/bin/bun install \
      --cwd /opt/platinum/apps/edge --frozen-lockfile
    sudo systemctl reset-failed platinum-edge-proxy || true
    sudo systemctl restart platinum-edge-proxy
    for i in $(seq 1 20); do
      if sudo systemctl is-active --quiet platinum-edge-proxy \
        && sudo ss -ltn | grep -qE ":80[[:space:]]"; then
        break
      fi
      sleep 1
    done
    if ! sudo systemctl is-active --quiet platinum-edge-proxy; then
      echo "edge proxy unit is not active"
      diagnose
      exit 11
    fi
    if ! sudo ss -ltn | grep -qE ":80[[:space:]]"; then
      echo "edge proxy is active but not listening on :80"
      diagnose
      exit 12
    fi
    code=$(curl -sS -o /dev/null -w "%{http_code}" --connect-timeout 2 http://127.0.0.1/)
    case "$code" in
      2*|3*|4*) ;;
      *) echo "edge loopback health failed: HTTP $code"; exit 1;;
    esac
    echo "edge proxy active, listening on :80, loopback HTTP $code"
  '
done
