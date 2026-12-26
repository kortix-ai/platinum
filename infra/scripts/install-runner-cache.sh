#!/usr/bin/env bash
# THE RUNNER CACHE ON THIS HOST (apps/runner-cache, docs/internal/runner-cache.md).
#
# The actions/cache service for the runner VMs on this host, listening on the
# sandbox bridge (10.42.0.1:7470). Only hosts that run runner VMs need it.
#
#   install-runner-cache.sh              install or update, then (re)start it
#   install-runner-cache.sh --refresh    deps + unit + restart (a host roll, deploy-hosts.sh)
#   install-runner-cache.sh --firewall   the host input rule only (the unit's ExecStartPre)
#
# With PT_REGISTRY_MIRROR=1 an install also sets up the Docker Hub mirror for
# the same VMs (install-registry-mirror.sh, 10.42.0.1:5000); a refresh
# refreshes it wherever it is enabled. With PT_APT_PROXY=1 an install also
# sets up the apt proxy (install-apt-proxy.sh, 10.42.0.1:3142).
#
# Install needs, in the environment or already in /etc/platinum/runner-cache.env:
#   PT_RUNNER_CACHE_JWKS_URL (+ _JWT_ISSUER, _JWT_AUDIENCE)  how a runtime token is verified
# A missing URL key is generated once. The control plane URL and this host's
# key come from the edge's rendered env (render-edge-env.sh), as for the edge.
#
# Guests reach the port only through two input chains, and both are opened:
#   - pt_guest_in (host-agent): PT_GUEST_HOST_TCP_PORTS in host.env gets 7470.
#     The agent reads it at start: restart it once after the first install.
#   - the host's own input chain (01-bootstrap.sh), where it exists: one tagged
#     rule for the bridge subnet, re-asserted on every start of the unit.
set -euo pipefail

MODE="${1:-install}"
REPO_DIR="${PT_REPO_DIR:-/opt/platinum}"
APP_DIR="$REPO_DIR/apps/runner-cache"
BUN="${PT_HOST_BUN_BIN:-/usr/local/bin/bun}"
NFT="${PT_NFT_BIN:-nft}"
HOST_ENV="${PT_HOST_ENV:-/etc/platinum/host.env}"
CACHE_ENV="${PT_RUNNER_CACHE_ENV:-/etc/platinum/runner-cache.env}"
UNIT_DIR="${PT_SYSTEMD_DIR:-/etc/systemd/system}"
SYSTEMCTL="${PT_SYSTEMCTL_BIN:-systemctl}"
PORT="${PT_RUNNER_CACHE_PORT:-7470}"
BRIDGE="pt-br0"
SUBNET="10.42.0.0/16"
TAG="pt-runner-cache"
log() { echo "install-runner-cache: $*"; }

if ! [[ "$PORT" =~ ^[0-9]{2,5}$ ]] || (( PORT < 1024 || PORT > 65535 || PORT == 18048 )); then
  echo "install-runner-cache: PT_RUNNER_CACHE_PORT must be 1024-65535 (excluding 18048), got '$PORT'" >&2; exit 2
fi

# The host's input chain: accept new connections from the guest subnet on the
# bridge to the cache port, ahead of the chain's closing drop. No chain: inbound
# is not filtered by it here, nothing to open.
firewall() {
  local listing
  if ! listing="$("$NFT" -a list chain inet platinum_filter input 2>/dev/null)"; then
    log "no inet platinum_filter input chain: nothing to open"; return 0
  fi
  if grep -F "comment \"$TAG\"" <<<"$listing" | grep -Fq "tcp dport $PORT "; then
    log "input already accepts tcp $PORT from $SUBNET on $BRIDGE"; return 0
  fi
  # A stale rule (another port) goes first.
  while read -r handle; do
    [ -n "$handle" ] && "$NFT" delete rule inet platinum_filter input handle "$handle"
  done < <(grep -F "comment \"$TAG\"" <<<"$listing" | sed -n 's/.*# handle \([0-9][0-9]*\).*/\1/p')
  local last_direct
  last_direct="$(grep -F 'comment "pt-direct-limit' <<<"$listing" | sed -n 's/.*# handle \([0-9][0-9]*\).*/\1/p' | tail -1 || true)"
  if [ -n "$last_direct" ]; then
    "$NFT" add rule inet platinum_filter input position "$last_direct" iifname "$BRIDGE" ip saddr "$SUBNET" tcp dport "$PORT" ct state new accept comment "\"$TAG\""
  else
    "$NFT" insert rule inet platinum_filter input iifname "$BRIDGE" ip saddr "$SUBNET" tcp dport "$PORT" ct state new accept comment "\"$TAG\""
  fi
  log "input now accepts tcp $PORT from $SUBNET on $BRIDGE"
}

# pt_guest_in: the port joins PT_GUEST_HOST_TCP_PORTS, whatever else is there.
guest_ports() {
  [ -f "$HOST_ENV" ] || { log "no $HOST_ENV: not a Platinum host?"; return 1; }
  local cur
  cur="$(sed -n 's/^PT_GUEST_HOST_TCP_PORTS=//p' "$HOST_ENV" | tail -1)"
  if tr ',' '\n' <<<"$cur" | tr -d ' ' | grep -qx "$PORT"; then
    log "host.env already offers tcp $PORT to guests"; return 0
  fi
  local next="${cur:+$cur,}$PORT"
  if grep -q '^PT_GUEST_HOST_TCP_PORTS=' "$HOST_ENV"; then
    sed -i "s/^PT_GUEST_HOST_TCP_PORTS=.*/PT_GUEST_HOST_TCP_PORTS=$next/" "$HOST_ENV"
  else
    echo "PT_GUEST_HOST_TCP_PORTS=$next" >> "$HOST_ENV"
  fi
  log "host.env PT_GUEST_HOST_TCP_PORTS=$next: restart platinum-host-agent once for its guest input chain to offer it"
  # The VM is identified by its address: that is only as good as anti-spoof.
  local l2
  l2="$(sed -n 's/^PT_L2_ISOLATION=//p' "$HOST_ENV" | tail -1)"
  [ "$l2" = "enforce" ] || log "WARN: PT_L2_ISOLATION is '${l2:-unset}', not enforce: guest addresses are not pinned to their TAPs on this host (the cache still requires the job's own runtime token)"
}

deps() {
  [ -x "$BUN" ] || { echo "install-runner-cache: $BUN missing (infra/scripts/install-host-bun.sh)" >&2; exit 3; }
  install -d -o platinum -g platinum "$APP_DIR/node_modules"
  chown -hR platinum:platinum "$APP_DIR/node_modules"
  sudo -u platinum "$BUN" install --cwd "$APP_DIR" --frozen-lockfile --production
}

env_file() {
  install -d -m 0750 "$(dirname "$CACHE_ENV")"
  touch "$CACHE_ENV"; chmod 0600 "$CACHE_ENV"; chown root:root "$CACHE_ENV" 2>/dev/null || true
  set_key() {
    case "$2" in *$'\n'*|*$'\r'*) echo "install-runner-cache: $1 contains newline" >&2; exit 2 ;; esac
    grep -q "^$1=" "$CACHE_ENV" || echo "$1=$2" >> "$CACHE_ENV"
  }
  if ! grep -q '^PT_RUNNER_CACHE_URL_KEY=' "$CACHE_ENV"; then
    set_key PT_RUNNER_CACHE_URL_KEY "$(openssl rand -base64 32)"
  fi
  local k
  for k in PT_RUNNER_CACHE_JWKS_URL PT_RUNNER_CACHE_JWT_ISSUER PT_RUNNER_CACHE_JWT_AUDIENCE; do
    [ -n "${!k:-}" ] && set_key "$k" "${!k}"
  done
  grep -q '^PT_RUNNER_CACHE_JWKS_URL=' "$CACHE_ENV" || grep -q '^PT_RUNNER_CACHE_TEST_JWT_SECRET=' "$CACHE_ENV" || {
    echo "install-runner-cache: $CACHE_ENV has no PT_RUNNER_CACHE_JWKS_URL: set it (docs/internal/runner-cache.md)" >&2; exit 4; }
  install -d -o platinum -g platinum -m 0750 "$(sed -n 's/^PT_RUNNER_CACHE_DIR=//p' "$CACHE_ENV" | tail -1 | grep . || echo /var/platinum/data/runner-cache)"
}

unit() {
  install -m 0644 "$REPO_DIR/infra/systemd/platinum-runner-cache.service" "$UNIT_DIR/"
  "$SYSTEMCTL" daemon-reload
}

# The Docker Hub mirror beside the cache (install-registry-mirror.sh): opt-in
# with PT_REGISTRY_MIRROR=1 at install; a refresh refreshes it where it is enabled.
MIRROR_SCRIPT="$REPO_DIR/infra/scripts/install-registry-mirror.sh"
registry_mirror() {
  case "$1" in
    install) [ "${PT_REGISTRY_MIRROR:-0}" = 1 ] || return 0
             log "PT_REGISTRY_MIRROR=1: installing the Docker Hub mirror"
             bash "$MIRROR_SCRIPT" ;;
    refresh) "$SYSTEMCTL" is-enabled --quiet platinum-registry-mirror.service 2>/dev/null || return 0
             bash "$MIRROR_SCRIPT" --refresh ;;
  esac
}

# The apt proxy beside the cache (install-apt-proxy.sh): opt-in with
# PT_APT_PROXY=1 at install. apt-cacher-ng is a distribution package, so a
# refresh has nothing to roll.
apt_proxy() {
  [ "${PT_APT_PROXY:-0}" = 1 ] || return 0
  log "PT_APT_PROXY=1: installing the apt proxy"
  bash "$REPO_DIR/infra/scripts/install-apt-proxy.sh"
}

case "$MODE" in
  --firewall) firewall ;;
  --refresh)
    deps; unit
    "$SYSTEMCTL" reset-failed platinum-runner-cache 2>/dev/null || true
    "$SYSTEMCTL" restart platinum-runner-cache
    log "refreshed and restarted"
    registry_mirror refresh ;;
  install)
    deps; env_file; guest_ports; unit
    "$SYSTEMCTL" enable platinum-runner-cache
    "$SYSTEMCTL" restart platinum-runner-cache
    log "installed; health: curl -s http://10.42.0.1:$PORT/healthz"
    registry_mirror install
    apt_proxy ;;
  *) echo "usage: install-runner-cache.sh [--refresh|--firewall]" >&2; exit 2 ;;
esac
