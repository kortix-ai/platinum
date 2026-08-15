#!/usr/bin/env bash
# Roll cache-agent to already-enrolled regional cache nodes. This preserves the
# node-scoped credential, grant keyring, TLS material, capacity drop-in, and all
# disposable cache data. Initial enrollment remains install-cache-node.sh's job.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO_ROOT"

log() { printf '\033[36m▶ %s\033[0m\n' "$*"; }
ok() { printf '\033[32m✓ %s\033[0m\n' "$*"; }
die() { printf '\033[31m✗ %s\033[0m\n' "$*" >&2; exit 1; }

FLEET_FILE="$REPO_ROOT/infra/cache-nodes.fleet"
if [ "$#" -gt 0 ]; then
  NODES=("$@")
elif [ -n "${PT_CACHE_NODE_FLEET:-}" ]; then
  read -r -a NODES <<< "$PT_CACHE_NODE_FLEET"
elif [ -f "$FLEET_FILE" ]; then
  NODES=()
  while IFS= read -r line; do
    line="${line%%#*}"
    line="$(printf '%s' "$line" | xargs)"
    [ -n "$line" ] && NODES+=("$line")
  done < "$FLEET_FILE"
else
  die 'no cache nodes supplied; pass SSH aliases/IPs, set PT_CACHE_NODE_FLEET, or create infra/cache-nodes.fleet'
fi
[ "${#NODES[@]}" -gt 0 ] || die 'cache-node fleet is empty'

[ -x dist/cache-agent ] || die 'dist/cache-agent is missing; run infra/build-host-binaries.sh'
file dist/cache-agent | grep -q 'ELF.*x86-64' || die 'dist/cache-agent is not linux/amd64'
head_sha="$(git rev-parse --short=12 HEAD)"
want="git:${head_sha}"
[ -z "$(git status --porcelain | head -1)" ] || want="${want}-dirty"
got="$(strings dist/cache-agent 2>/dev/null | grep -oE 'git:[0-9a-f]{12}(-dirty)?' | head -1 || true)"
if [ "${PT_ALLOW_STALE_DIST:-0}" != 1 ] && [ "$got" != "$want" ]; then
  die "dist/cache-agent is stale (${got:-unknown}); rebuild it for $want"
fi
if command -v sha256sum >/dev/null 2>&1; then
  binary_sha="$(sha256sum dist/cache-agent | awk '{print $1}')"
else
  binary_sha="$(shasum -a 256 dist/cache-agent | awk '{print $1}')"
fi

log "rolling ${#NODES[@]} cache node(s) one at a time: ${NODES[*]}"
for node in "${NODES[@]}"; do
  log "$node: staging cache-agent"
  remote_stage="/tmp/platinum-cache-roll-${head_sha}"
  ssh -o BatchMode=yes "$node" "install -d -m 0700 '$remote_stage'"
  rsync -aq \
    dist/cache-agent \
    infra/systemd/platinum-cache-agent.service \
    infra/systemd/platinum-cache-agent-alert.service \
    infra/scripts/onfailure-alert.sh \
    "$node:$remote_stage/"

  ssh -o BatchMode=yes "$node" "sudo -n bash -s -- '$remote_stage' '$want' '$binary_sha'" <<'REMOTE'
set -euo pipefail
stage="$1"
want="$2"
want_sha="$3"
cleanup() { rm -rf -- "$stage"; }
trap cleanup EXIT

test -f /etc/platinum/cache-agent.env
test -f /etc/platinum/cache-node-api-key
test -f /var/lib/platinum-cache-agent/cache-grant-public-keys.json
test -f /etc/systemd/system/platinum-cache-agent.service.d/20-storage.conf

install -d -m 0755 /usr/local/libexec
install -m 0755 "$stage/cache-agent" /usr/local/bin/platinum-cache-agent
install -m 0644 "$stage/platinum-cache-agent.service" /etc/systemd/system/platinum-cache-agent.service
install -m 0644 "$stage/platinum-cache-agent-alert.service" /etc/systemd/system/platinum-cache-agent-alert.service
install -m 0755 "$stage/onfailure-alert.sh" /usr/local/libexec/platinum-onfailure-alert
systemctl daemon-reload
systemctl reset-failed platinum-cache-agent.service || true
systemctl restart platinum-cache-agent.service

ready=0
for _ in $(seq 1 300); do
  if curl --fail --silent --show-error --max-time 2 http://127.0.0.1:9092/readyz >/dev/null 2>&1; then
    ready=1
    break
  fi
  state="$(systemctl is-active platinum-cache-agent.service 2>/dev/null || true)"
  case "$state" in failed|inactive|deactivating) break ;; esac
  sleep 1
done
[ "$ready" -eq 1 ] || { systemctl status platinum-cache-agent.service --no-pager --full || true; exit 20; }
systemctl is-active --quiet platinum-cache-agent.service

effective_max="$(systemctl show platinum-cache-agent.service -p MemoryMax --value)"
case "$effective_max" in ''|infinity|max|0) echo "cache-agent has no effective MemoryMax" >&2; exit 21 ;; esac
on_failure="$(systemctl show platinum-cache-agent.service -p OnFailure --value)"
case "$on_failure" in *platinum-cache-agent-alert.service*) ;; *) echo "cache-agent OnFailure is not installed" >&2; exit 22 ;; esac
running_sha="$(sha256sum /usr/local/bin/platinum-cache-agent | awk '{print $1}')"
[ "$running_sha" = "$want_sha" ] || { echo "installed binary sha256 $running_sha does not match $want_sha ($want)" >&2; exit 23; }
REMOTE
  ok "$node: active, ready, memory-bounded, alert-wired, version=$want"
done

ok 'cache-node roll complete'
