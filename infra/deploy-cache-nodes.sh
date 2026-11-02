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

# Roll one node. Every step carries an explicit `|| return 1`: this function is
# called from an `if !`, which disables errexit for its whole body, so a bare
# failing command here would be stepped over rather than aborting the node.
roll_node() {
  local node="$1" remote_stage
  log "$node: staging cache-agent"
  remote_stage="/tmp/platinum-cache-roll-${head_sha}"
  ssh -o BatchMode=yes "$node" "install -d -m 0700 '$remote_stage'" || return 1
  rsync -aq \
    dist/cache-agent \
    infra/systemd/platinum-cache-agent.service \
    infra/systemd/platinum-cache-agent-alert.service \
    infra/scripts/onfailure-alert.sh \
    infra/scripts/install-cache-node.sh \
    "$node:$remote_stage/" || return 1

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

# Refresh the memory envelope from the box this is actually running on.
#
# MemoryHigh/MemoryMax are computed once, at install time, into 20-storage.conf.
# Nothing ever recomputed them, so a node kept whatever its original install
# derived no matter how the derivation or the hardware changed. storage-l2-node
# sat at MemoryHigh=8.34 GB on a 125 GB box and reclaimed ~33 times a second
# against its own soft limit, on the write path, with 109 GB unused.
#
# The derivation has exactly one home: install-cache-node.sh, sourced here for
# its functions only (its main is guarded by BASH_SOURCE). Only the two limit
# lines are rewritten; the mount conditions and ReadWritePaths in the same
# drop-in belong to the data root, which this script has no business deciding.
# GOMEMLIMIT in the env file is refreshed the same way below: it used to follow
# the clamped index estimate, and a node installed before that changed would
# otherwise keep the old 7.88 GB limit forever.
dropin=/etc/systemd/system/platinum-cache-agent.service.d/20-storage.conf
# shellcheck source=/dev/null
source "$stage/install-cache-node.sh"
derive_memory_limits
cur_high="$(awk -F= '/^MemoryHigh=/ { print $2; exit }' "$dropin")"
cur_max="$(awk -F= '/^MemoryMax=/ { print $2; exit }' "$dropin")"
if [ "$cur_high" != "$PROCESS_MEMORY_HIGH_BYTES" ] || [ "$cur_max" != "$PROCESS_MEMORY_MAX_BYTES" ]; then
  dropin_new="$(mktemp)"
  sed -e "s/^MemoryHigh=.*/MemoryHigh=$PROCESS_MEMORY_HIGH_BYTES/" \
      -e "s/^MemoryMax=.*/MemoryMax=$PROCESS_MEMORY_MAX_BYTES/" "$dropin" > "$dropin_new"
  grep -q "^MemoryHigh=$PROCESS_MEMORY_HIGH_BYTES$" "$dropin_new"
  grep -q "^MemoryMax=$PROCESS_MEMORY_MAX_BYTES$" "$dropin_new"
  install -m 0644 -o root -g root "$dropin_new" "$dropin"
  rm -f "$dropin_new"
  echo "memory envelope refreshed: MemoryHigh $cur_high -> $PROCESS_MEMORY_HIGH_BYTES, MemoryMax $cur_max -> $PROCESS_MEMORY_MAX_BYTES"
fi
envfile=/etc/platinum/cache-agent.env
cur_go="$(awk -F= '/^GOMEMLIMIT=/ { print $2; exit }' "$envfile")"
if [ "$cur_go" != "${GO_MEMORY_LIMIT_BYTES}B" ]; then
  env_new="$(mktemp)"
  sed -e "s/^GOMEMLIMIT=.*/GOMEMLIMIT=${GO_MEMORY_LIMIT_BYTES}B/" "$envfile" > "$env_new"
  grep -q "^GOMEMLIMIT=${GO_MEMORY_LIMIT_BYTES}B$" "$env_new"
  install -m "$(stat -c %a "$envfile")" -o "$(stat -c %U "$envfile")" -g "$(stat -c %G "$envfile")" "$env_new" "$envfile"
  rm -f "$env_new"
  echo "GOMEMLIMIT refreshed: $cur_go -> ${GO_MEMORY_LIMIT_BYTES}B"
fi

install -d -m 0755 /usr/local/libexec
install -m 0755 "$stage/cache-agent" /usr/local/bin/platinum-cache-agent
install -m 0644 "$stage/platinum-cache-agent.service" /etc/systemd/system/platinum-cache-agent.service
install -m 0644 "$stage/platinum-cache-agent-alert.service" /etc/systemd/system/platinum-cache-agent-alert.service
install -m 0755 "$stage/onfailure-alert.sh" /usr/local/libexec/platinum-onfailure-alert
systemctl daemon-reload
systemctl reset-failed platinum-cache-agent.service || true
systemctl restart platinum-cache-agent.service

# Wait for readiness on PROGRESS, not on wall-clock.
#
# The old wait was `seq 1 300`: 300 seconds, then exit. That number is a
# guess about how long a cold index scan takes, and the scan is one stat per
# cached object — it grows with the cache. A node holding more files than the
# guess allowed for would be abandoned mid-scan, healthy, by a deploy that
# then aborted the whole fleet loop on `set -e` and silently skipped every
# node after it.
#
# So: a scan that is still counting files is still working, however long it
# takes, and the deploy waits. A scan that has not counted a new file in two
# minutes is stuck, and the deploy says so immediately instead of burning the
# rest of its budget. The wall-clock ceiling remains as a backstop only, and
# is now large enough not to be the thing that fires.
#
# It fails CLOSED on a malformed or unreachable /startupz: an unparseable body
# yields no progress, and no progress for the stall window ends the wait.
# --- readiness wait: begin (extracted verbatim by infra/test/deploy-cache-nodes.test.sh) ---
ready=0
stall_reason=""
scan_deadline=$(( $(date +%s) + 1800 ))
stall_seconds=120
last_files=""
last_progress_at="$(date +%s)"
complete=0
while :; do
  if curl --fail --silent --max-time 2 http://127.0.0.1:9092/readyz >/dev/null 2>&1; then
    ready=1
    break
  fi
  state="$(systemctl is-active platinum-cache-agent.service 2>/dev/null || true)"
  case "$state" in failed|inactive|deactivating) stall_reason="unit went $state" ; break ;; esac

  now="$(date +%s)"
  if [ "$now" -ge "$scan_deadline" ]; then
    stall_reason="still not ready after 1800s (files_seen=${last_files:-unknown})"
    break
  fi

  startupz="$(curl --fail --silent --max-time 2 http://127.0.0.1:9092/startupz 2>/dev/null || true)"
  files="$(printf '%s' "$startupz" | sed -n 's/.*"FilesSeen"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\).*/\1/p' | head -1)"
  case "$startupz" in *'"Complete":true'*) complete=1 ;; esac
  if [ -n "$files" ] && [ "$files" != "$last_files" ]; then
    last_files="$files"
    last_progress_at="$now"
  fi
  # Once the scan has COMPLETED, FilesSeen stops moving by design and the node
  # is waiting on its first control-plane heartbeat. Only the ceiling applies
  # from there, or a node that is merely draining would be called stuck.
  if [ "$complete" -eq 0 ] && [ $(( now - last_progress_at )) -ge "$stall_seconds" ]; then
    stall_reason="no index-scan progress for ${stall_seconds}s (files_seen=${last_files:-none reported})"
    break
  fi
  sleep 2
done
if [ "$ready" -ne 1 ]; then
  echo "cache-agent did not become ready: ${stall_reason:-unknown}" >&2
  systemctl status platinum-cache-agent.service --no-pager --full || true
  exit 20
fi
# --- readiness wait: end ---
systemctl is-active --quiet platinum-cache-agent.service

effective_max="$(systemctl show platinum-cache-agent.service -p MemoryMax --value)"
case "$effective_max" in ''|infinity|max|0) echo "cache-agent has no effective MemoryMax" >&2; exit 21 ;; esac
on_failure="$(systemctl show platinum-cache-agent.service -p OnFailure --value)"
case "$on_failure" in *platinum-cache-agent-alert.service*) ;; *) echo "cache-agent OnFailure is not installed" >&2; exit 22 ;; esac
running_sha="$(sha256sum /usr/local/bin/platinum-cache-agent | awk '{print $1}')"
[ "$running_sha" = "$want_sha" ] || { echo "installed binary sha256 $running_sha does not match $want_sha ($want)" >&2; exit 23; }
REMOTE
}

log "rolling ${#NODES[@]} cache node(s) one at a time: ${NODES[*]}"
# Failures are COLLECTED, not fatal on the spot. Under `set -e` a single node
# that timed out ended the script, which meant every node after it in
# infra/cache-nodes.fleet was silently skipped — the fleet left half-rolled on
# mixed agent versions, and the operator told only about the first failure.
failed=""
failed_count=0
for node in "${NODES[@]}"; do
  if roll_node "$node"; then
    ok "$node: active, ready, memory-bounded, alert-wired, version=$want"
  else
    printf '\033[31m✗ %s\033[0m\n' "$node: roll failed; continuing with the rest of the fleet" >&2
    failed="${failed}${failed:+ }${node}"
    failed_count=$(( failed_count + 1 ))
  fi
done

if [ "$failed_count" -gt 0 ]; then
  die "cache-node roll finished with ${failed_count} of ${#NODES[@]} node(s) failed: ${failed}"
fi
ok "cache-node roll complete on all ${#NODES[@]} node(s)"
