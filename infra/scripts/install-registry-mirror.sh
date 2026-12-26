#!/usr/bin/env bash
# THE DOCKER HUB MIRROR ON THIS HOST (infra/registry-mirror/).
#
# A pull-through cache of Docker Hub (Distribution registry 3.x, proxy mode)
# for the runner VMs on this host, listening on the sandbox bridge
# (10.42.0.1:5000). Every host roll runs this (deploy-hosts.sh), as runner VMs
# land on any host; so does install-runner-cache.sh with PT_REGISTRY_MIRROR=1.
#
#   install-registry-mirror.sh              install or update, then (re)start it
#   install-registry-mirror.sh --refresh    binary + units + restart (a host roll)
#   install-registry-mirror.sh --firewall   the host input rule only (the unit's ExecStartPre)
#
# Optional, in the environment or already in /etc/platinum/registry-mirror.env
# (infra/registry-mirror.env.example):
#   REGISTRY_PROXY_USERNAME / REGISTRY_PROXY_PASSWORD   a Docker Hub account with
#     no private repository access; unset: anonymous pulls.
#
# Runner templates use it when built with PT_DOCKER_MIRROR=http://10.42.0.1:5000
# on the control plane (apps/api/src/runners/images/options.ts): the same
# address on every host, plain HTTP on the bridge, so no CA is needed. The
# registry refuses every write in proxy mode (manifest and blob Put, Create and
# Delete answer "unsupported"), so a VM can pull but never push or delete.
#
# Upkeep (infra/systemd/platinum-registry-*): proxy.ttl is 0, so the disk is
# bounded by a daily cap job (platinum-registry-cap.timer, mirror-cap.sh) that
# garbage-collects (platinum-registry-gc.service, registry stopped for the
# run) when tags have gone unpulled for 48 h or the mirror is over its cap,
# and a 15-minute sweep of layer links whose blob is gone, which holds the cap
# as well: any VM on the host can pull through the mirror
# (platinum-registry-sweep.timer).
#
# Guests reach the port only through two input chains, and both are opened:
#   - pt_guest_in (host-agent): PT_GUEST_HOST_TCP_PORTS in host.env gets 5000.
#     The agent reads it at start: restart it once after the first install.
#   - the host's own input chain (01-bootstrap.sh), where it exists: one tagged
#     rule for the bridge subnet, re-asserted on every start of the unit.
set -euo pipefail

MODE="${1:-install}"
REPO_DIR="${PT_REPO_DIR:-/opt/platinum}"
NFT="${PT_NFT_BIN:-nft}"
HOST_ENV="${PT_HOST_ENV:-/etc/platinum/host.env}"
MIRROR_ENV="${PT_REGISTRY_MIRROR_ENV:-/etc/platinum/registry-mirror.env}"
LISTEN_ENV="${PT_REGISTRY_MIRROR_LISTEN_ENV:-/etc/platinum/registry-mirror.listen.env}"
DATA_DIR="/var/platinum/data/registry-mirror"
UNIT_DIR="${PT_SYSTEMD_DIR:-/etc/systemd/system}"
SYSTEMCTL="${PT_SYSTEMCTL_BIN:-systemctl}"
BIN="${PT_REGISTRY_BIN:-/usr/local/bin/registry}"
# The port given now, else the one this host was installed with.
PORT="${PT_REGISTRY_MIRROR_PORT:-$(sed -n 's/^REGISTRY_HTTP_ADDR=.*://p' "$LISTEN_ENV" 2>/dev/null | tail -1 || true)}"
PORT="${PORT:-5000}"
BRIDGE="pt-br0"
BRIDGE_IP="10.42.0.1"
SUBNET="10.42.0.0/16"
TAG="pt-registry-mirror"
UNITS=(platinum-registry-mirror.service platinum-registry-gc.service
       platinum-registry-cap.service platinum-registry-cap.timer
       platinum-registry-sweep.service platinum-registry-sweep.timer)
# github.com/distribution/distribution releases: the tarball and its published sha256.
REGISTRY_VERSION="3.1.2"
registry_sha256() {
  case "$1" in
    amd64) echo 40df2224d410f72ae425c3371873b078bbdbda3b8b612be9571f0e6751f3acc8 ;;
    arm64) echo 09d26f88d2c0f161bd1b8bfc6c123571cc3d291dcca8af5477b3cacc4ec95e73 ;;
  esac
}
log() { echo "install-registry-mirror: $*"; }

if ! [[ "$PORT" =~ ^[0-9]{2,5}$ ]] || (( PORT < 1024 || PORT > 65535 || PORT == 18048 )); then
  echo "install-registry-mirror: PT_REGISTRY_MIRROR_PORT must be 1024-65535 (excluding 18048), got '$PORT'" >&2; exit 2
fi

# The host's input chain: accept new connections from the guest subnet on the
# bridge to the mirror port, ahead of the chain's closing drop. No chain:
# inbound is not filtered by it here, nothing to open.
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
}

# The registry binary, pinned by version and sha256. Kept when it already is that version.
binary() {
  if [ -x "$BIN" ] && "$BIN" --version 2>/dev/null | grep -q "v$REGISTRY_VERSION\b"; then
    log "registry $REGISTRY_VERSION already at $BIN"; return 0
  fi
  local arch
  case "$(uname -m)" in
    x86_64) arch=amd64 ;;
    aarch64|arm64) arch=arm64 ;;
    *) echo "install-registry-mirror: no pinned registry build for $(uname -m)" >&2; exit 3 ;;
  esac
  local tmp; tmp="$(mktemp -d)"
  # shellcheck disable=SC2064
  trap "rm -rf '$tmp'" RETURN
  local tgz="registry_${REGISTRY_VERSION}_linux_${arch}.tar.gz"
  curl -fsSL --retry 3 -o "$tmp/$tgz" "https://github.com/distribution/distribution/releases/download/v${REGISTRY_VERSION}/${tgz}"
  echo "$(registry_sha256 "$arch")  $tmp/$tgz" | sha256sum -c --quiet - || {
    echo "install-registry-mirror: $tgz does not match its pinned sha256" >&2; exit 3; }
  tar -xzf "$tmp/$tgz" -C "$tmp" registry
  install -m 0755 "$tmp/registry" "$BIN"
  log "registry $REGISTRY_VERSION installed at $BIN"
}

env_files() {
  install -d -m 0750 "$(dirname "$MIRROR_ENV")"
  touch "$MIRROR_ENV"; chmod 0600 "$MIRROR_ENV"; chown root:root "$MIRROR_ENV" 2>/dev/null || true
  local k
  for k in REGISTRY_PROXY_USERNAME REGISTRY_PROXY_PASSWORD; do
    [ -n "${!k:-}" ] || continue
    case "${!k}" in *$'\n'*|*$'\r'*) echo "install-registry-mirror: $k contains newline" >&2; exit 2 ;; esac
    sed -i "/^$k=/d" "$MIRROR_ENV"
    echo "$k=${!k}" >> "$MIRROR_ENV"
  done
  grep -q '^REGISTRY_PROXY_USERNAME=.' "$MIRROR_ENV" \
    || log "WARN: no Docker Hub account in $MIRROR_ENV: the mirror pulls anonymously (per-IP rate limit)"
  if [ "$PORT" = 5000 ]; then
    rm -f "$LISTEN_ENV"
  else
    echo "REGISTRY_HTTP_ADDR=$BRIDGE_IP:$PORT" > "$LISTEN_ENV"; chmod 0644 "$LISTEN_ENV"
  fi
  install -d -o platinum -g platinum -m 0750 "$DATA_DIR"
}

units() {
  local u
  for u in "${UNITS[@]}"; do install -m 0644 "$REPO_DIR/infra/systemd/$u" "$UNIT_DIR/"; done
  "$SYSTEMCTL" daemon-reload
}

case "$MODE" in
  --firewall) firewall ;;
  --refresh)
    binary; units
    "$SYSTEMCTL" reset-failed platinum-registry-mirror 2>/dev/null || true
    "$SYSTEMCTL" restart platinum-registry-mirror
    log "refreshed and restarted" ;;
  install)
    binary; env_files; guest_ports; units
    "$SYSTEMCTL" enable platinum-registry-mirror platinum-registry-cap.timer platinum-registry-sweep.timer
    # One that gave up under an earlier unit starts again too.
    "$SYSTEMCTL" reset-failed platinum-registry-mirror 2>/dev/null || true
    "$SYSTEMCTL" restart platinum-registry-mirror
    "$SYSTEMCTL" start platinum-registry-cap.timer platinum-registry-sweep.timer
    log "installed; health: curl -s http://$BRIDGE_IP:$PORT/v2/ ; templates: PT_DOCKER_MIRROR=http://$BRIDGE_IP:$PORT" ;;
  *) echo "usage: install-registry-mirror.sh [--refresh|--firewall]" >&2; exit 2 ;;
esac
