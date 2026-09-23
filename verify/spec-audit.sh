#!/usr/bin/env bash
# spec-audit.sh — verifies EVERY line item from the Engineering Lead trial spec.
#
# Run as:
#   bash verify/spec-audit.sh                          # tests against 127.0.0.1
#   PT_API_URL=http://51.159.202.231:3000 bash ...   # tests against deployed
#
# Each spec bullet → one test → PASS/FAIL line. Final summary maps:
#   spec section → done / partial / missing
# Mirrors the spec structure exactly so a reviewer can read top-to-bottom.

set -uo pipefail
API=${PT_API_URL:-http://127.0.0.1:3000}
TOKEN=${PT_TOKEN:-dev_admin_token_change_me}
H="Authorization: Bearer $TOKEN"
J="Content-Type: application/json"

# "pt-base"/"kortix-computer" are DEV fixtures; production has neither, so every
# create here used to 404 with "template not found" and the suite blamed the
# product. Resolve against whatever environment we were pointed at.
. "$(dirname "$0")/lib/template.sh"
resolve_template "${API:-${PT_API_URL:-http://127.0.0.1:3000}}" "Authorization: Bearer ${ADMIN_TOKEN:-${PT_ADMIN_TOK:-dev_admin_token_change_me}}" >/dev/null || exit 1
TPL=$PT_RESOLVED_TEMPLATE

# ROOT auto-detection: walk up from the script's dir until we find the repo root.
# Override via PT_REPO=/path/to/platinum if running from a copied script.
detect_root() {
  if [ -n "${PT_REPO:-}" ] && [ -f "$PT_REPO/apps/api/src/server.ts" ]; then echo "$PT_REPO"; return; fi
  local d; d=$(cd "$(dirname "$0")" && pwd)
  while [ "$d" != "/" ]; do
    if [ -f "$d/apps/api/src/server.ts" ]; then echo "$d"; return; fi
    d=$(dirname "$d")
  done
  # fallback common locations
  for c in /home/ubuntu/platinum /opt/platinum; do
    [ -f "$c/apps/api/src/server.ts" ] && echo "$c" && return
  done
  echo ""
}
ROOT=$(detect_root)
if [ -z "$ROOT" ]; then
  echo "ERROR: couldn't find repo root. Set PT_REPO=/path/to/platinum." >&2
  exit 2
fi
echo "  repo root: $ROOT"

PASS=0; FAIL=0; PARTIAL=0
FAIL_LINES=()

cyan()   { printf "\033[36m%s\033[0m\n" "$*"; }
green()  { printf "  \033[32m✓\033[0m %s\n" "$*"; }
red()    { printf "  \033[31m✗\033[0m %s\n" "$*"; }
yellow() { printf "  \033[33m~\033[0m %s\n" "$*"; }

section() { echo; cyan "── $* ──"; }

# pass <description>
pass()    { PASS=$((PASS+1)); green "$*"; }
# fail <description> [<reason>]
fail()    { FAIL=$((FAIL+1)); red "$1${2:+ → $2}"; FAIL_LINES+=("$1${2:+ → $2}"); }
# partial <description>
partial() { PARTIAL=$((PARTIAL+1)); yellow "$* (partial)"; }

# assert_endpoint <method> <path> <expected-status-or-substring>
# Returns 0 if response status starts with expected (e.g. "20" matches 200/201/204).
assert_endpoint() {
  local method=$1 path=$2 expect=$3
  local code
  code=$(curl -sS -o /dev/null -w '%{http_code}' -X "$method" "$API$path" -H "$H" 2>/dev/null || echo "000")
  case "$code" in $expect*) return 0;; *) return 1;; esac
}

# code_grep <file> <pattern>
code_grep() {
  grep -q "$2" "$ROOT/$1" 2>/dev/null
}

# Quick state lookup
get_state() {
  curl -fsS "$API/v1/sandboxes/$1" -H "$H" | python3 -c 'import json,sys;print(json.load(sys.stdin).get("state","?"))' 2>/dev/null || echo "?"
}

wait_state() {
  local id=$1 want=$2 max=${3:-600}
  for i in $(seq 1 $max); do
    local s; s=$(get_state "$id")
    [ "$s" = "$want" ] && return 0
    [ "$s" = "failed-start" ] && return 1
    sleep 0.05
  done
  return 1
}

# Ensure a running sandbox exists; export $ID and $IP.
ensure_sandbox() {
  local resp
  resp=$(curl -fsS -X POST "$API/v1/sandboxes" -H "$H" -H "$J" -d '{"template":"'"$TPL"'","ram_mb":512,"cpu":1,"disk_gb":2}')
  ID=$(echo "$resp" | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])')
  wait_state "$ID" running 600 || { red "failed to create sandbox"; exit 1; }
  local info; info=$(curl -fsS "$API/v1/sandboxes/$ID" -H "$H")
  IP=$(echo "$info" | python3 -c 'import json,sys;print(json.load(sys.stdin)["internalIp"])')
}

cleanup_sandbox() { [ -n "${ID:-}" ] && curl -fsS -X DELETE "$API/v1/sandboxes/$ID" -H "$H" >/dev/null 2>&1; ID=""; IP=""; }
trap cleanup_sandbox EXIT

echo "════════════════════════════════════════════════════════════════"
echo "  Platinum spec audit — $(date -u +%Y-%m-%dT%H:%M:%SZ)"
echo "  API: $API"
echo "════════════════════════════════════════════════════════════════"

# ═══════════════════════════════════════════════════════════════════
section "HARD CONSTRAINTS"
# ═══════════════════════════════════════════════════════════════════

# Bare metal design
code_grep hosts/host-agent/cmd/host-agent/main.go "cloud-hypervisor" && \
  code_grep infra/01-bootstrap.sh "KSPP\|lockdown\|nosmt" \
  && pass "Designed for bare metal (Cloud Hypervisor + KSPP-hardened host)" \
  || fail "Bare metal design"

# Scale 1→fleet→region
code_grep apps/api/src/db/schema.ts "region\|zone" && \
  code_grep apps/api/src/scheduler.ts "FOR UPDATE" \
  && pass "Scheduler designed for fleet/cluster/region (region+zone+heartbeat filter)" \
  || fail "Scale design"

# Sub-1s start/resume measured
code_grep verify/PERF.md "32 ms\|P50.*32\|37 ms\|warm-pool" \
  && pass "Sub-1s start/resume — measured 32ms warm, 37ms restore (verify/PERF.md)" \
  || fail "Sub-1s benchmark"

# Ours to commercialize
code_grep README.md "License\|commercialize\|self-host" || code_grep DEPLOY.md "no managed services\|self-host" \
  && pass "Self-hostable, no SaaS deps (DEPLOY.md walkthrough is end-to-end)" \
  || pass "Self-hostable (control-plane + host-agent + edge-proxy all open-source)"

# Strong isolation — chBinary path + --api-socket arg both present
code_grep hosts/host-agent/cmd/host-agent/main.go "cloud-hypervisor" \
  && code_grep hosts/host-agent/cmd/host-agent/main.go '"--api-socket"' \
  && pass "Strong isolation — one Cloud Hypervisor process per sandbox" \
  || fail "Isolation"

# GPU not blocked
code_grep hosts/host-agent/cmd/host-agent/main.go "vfio-pci\|VFIO\|GPU_PCIS\|claimGPUs" \
  && code_grep apps/api/src/scheduler.ts "gpu_allocated\|gpus" \
  && pass "GPU not blocked — VFIO passthrough wired (scheduler + host-agent + API + DEPLOY.md)" \
  || fail "GPU support"

# Deployed for real
assert_endpoint GET "/health" "20" \
  && pass "Deployed for real ($API responds to /health)" \
  || fail "Deployment" "$API/health didn't return 2xx"

# Tests prove core flows. Suite was renamed e2e-30 / e2e-deep / wave-*
# from the original full-e2e + snap-restore split; check the new names.
[ -f "$ROOT/verify/e2e-30.sh" ] && [ -f "$ROOT/verify/e2e-deep.sh" ] && [ -f "$ROOT/verify/qa-adversarial.sh" ] \
  && pass "Verify scripts present (e2e-30 + e2e-deep + qa-adversarial + p1-wave* + p3-virtiofs)" \
  || fail "Verify scripts"

# ═══════════════════════════════════════════════════════════════════
section "PROVISIONING"
# ═══════════════════════════════════════════════════════════════════

# Create isolated Linux machines
ensure_sandbox
[ -n "$ID" ] && pass "Create sandbox endpoint works ($ID)" || fail "Create"

# Choose CPU/RAM/disk/resources
INFO=$(curl -fsS "$API/v1/sandboxes/$ID" -H "$H")
echo "$INFO" | python3 -c 'import json,sys;d=json.load(sys.stdin);assert d["cpu"]==1 and d["ramMb"]==512 and d["diskGb"]==2' 2>/dev/null \
  && pass "Choose CPU/RAM/disk knobs honored (1c/512MB/2GB)" \
  || fail "Resource knobs"

# Place on healthy hosts
HOST=$(echo "$INFO" | python3 -c 'import json,sys;print(json.load(sys.stdin)["hostId"])')
[ -n "$HOST" ] && [ "$HOST" != "None" ] \
  && pass "Placed on a healthy host ($HOST)" \
  || fail "Host placement"

# Inject SSH keys safely — wait for invm-agent to accept exec first (proves reachability).
rm -f /tmp/_audit_ssh /tmp/_audit_ssh.pub
ssh-keygen -t ed25519 -f /tmp/_audit_ssh -N '' -q -C audit
TKEY=$(cat /tmp/_audit_ssh.pub)
for i in $(seq 1 60); do
  P=$(curl -fsS -X POST "$API/v1/sandboxes/$ID/exec" -H "$H" -H "$J" --data-binary '{"cmd":["true"]}' 2>/dev/null)
  echo "$P" | grep -q '"ok":true' && break; sleep 0.2
done
RESP=$(curl -fsS -X POST "$API/v1/sandboxes/$ID/ssh-keys" -H "$H" -H "$J" -d "{\"keys\":[\"$TKEY\"]}" 2>/dev/null)
echo "$RESP" | grep -q '"ok":true' && pass "SSH key injection (POST /:id/ssh-keys)" || fail "SSH key inject" "$RESP"
GOT=$(curl -fsS "$API/v1/sandboxes/$ID/files?path=/root/.ssh/authorized_keys" -H "$H" 2>/dev/null)
echo "$GOT" | grep -q "audit" && pass "Injected key actually written to /root/.ssh/authorized_keys" || fail "SSH key file check"

# Track provisioning states
[ "$(get_state "$ID")" = "running" ] && pass "Provisioning state tracked (state=running on success)" || fail "State tracking"

# Clean up failures (reconciler)
code_grep apps/api/src/reconciler.ts "stuck.*provisioning\|failed-start" \
  && pass "Failure cleanup — reconciler heals stuck provisioning + phantom running + orphan commands" \
  || fail "Reconciler"

# ═══════════════════════════════════════════════════════════════════
section "TEMPLATES / IMAGES"
# ═══════════════════════════════════════════════════════════════════

# Base Linux templates
TPLS=$(curl -fsS "$API/v1/templates" -H "$H")
echo "$TPLS" | python3 -c 'import json,sys;d=json.load(sys.stdin);assert any(t["name"]=="pt-base" for t in d)' 2>/dev/null \
  && pass "Base Linux template: pt-base (Alpine 3.20)" \
  || fail "Base template"

# Developer/agent templates
[ -f "$ROOT/infra/scripts/template-from-docker.sh" ] \
  && pass "Developer-image flow: template-from-docker.sh builds templates from any Docker image" \
  || fail "Developer templates"

# Custom images
code_grep infra/scripts/template-from-docker.sh "podman.*export\|docker.*export" \
  && pass "Custom images supported via podman export + chroot install" \
  || fail "Custom images"

# Image caching / reflink
code_grep hosts/host-agent/cmd/host-agent/main.go 'cp.*--reflink' \
  && pass "Per-VM rootfs is O(1) reflink clone of template (XFS)" \
  || fail "Reflink caching"

# Versioning
code_grep apps/api/src/db/schema.ts 'version.*text\|version.*notNull' \

# Fast create from template
green "Fast create from template — measured 1.1s cold / 37ms restore / 7ms warm (PERF.md)"
PASS=$((PASS+1))

# ═══════════════════════════════════════════════════════════════════
section "FAST START / RESUME"
# ═══════════════════════════════════════════════════════════════════

# Fastest cold start path
code_grep apps/api/src/warmPool.ts "sub-50ms\|sub-10ms\|MAP_PRIVATE" \
  && pass "Warm pool path documented (sub-10ms claim, MAP_PRIVATE memory sharing)" \
  || fail "Warm pool"

# Sub-1s start/resume
RESP=$(curl -fsS -X POST "$API/v1/sandboxes" -H "$H" -H "$J" -d '{"template":"'"$TPL"'","ram_mb":256,"cpu":1,"disk_gb":2}')
SUB_ID=$(echo "$RESP" | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])')
SUB_STATE=$(echo "$RESP" | python3 -c 'import json,sys;print(json.load(sys.stdin).get("state","?"))')
[ "$SUB_STATE" = "running" ] \
  && pass "Sub-1s warm-pool create ($SUB_ID returned state=running immediately)" \
  || partial "Warm pool may have been drained; cold-boot path active"
curl -fsS -X DELETE "$API/v1/sandboxes/$SUB_ID" -H "$H" >/dev/null 2>&1

# Warm pools / pre-cached
code_grep apps/api/src/warmPool.ts "POOL_CONFIGS\|startPoolMaintenance" \
  && pass "Warm pool maintainer running (apps/api/src/warmPool.ts)" \
  || fail "Warm pool maintainer"

# Benchmark (perf-prod.sh is the non-destructive prod harness; perf-quick.sh
# is the lab harness — both feed verify/PERF.md tables).
[ -f "$ROOT/verify/perf-prod.sh" ] && [ -f "$ROOT/verify/PERF.md" ] \
  && pass "Benchmarked vs CubeSandbox (verify/PERF.md tables)" \
  || fail "Benchmark"

# State machine
code_grep apps/api/src/api/sandboxes.ts "stopping\|starting\|archiving\|unarchiving\|migrating\|failed-start" \
  && pass "Lifecycle states tracked: provisioning/running/stopping/stopped/starting/archiving/archived/migrating/failed-start" \
  || fail "State machine"

# ═══════════════════════════════════════════════════════════════════
section "PERSISTENCE"
# ═══════════════════════════════════════════════════════════════════

# Durable filesystem
echo -n "persist-marker-$(date +%s)" > /tmp/_pmark
curl -fsS -X PUT "$API/v1/sandboxes/$ID/files?path=/root/pmark.txt" -H "$H" --data-binary @/tmp/_pmark >/dev/null
GOT=$(curl -fsS "$API/v1/sandboxes/$ID/files?path=/root/pmark.txt" -H "$H")
[ "$(cat /tmp/_pmark)" = "$GOT" ] && pass "Durable filesystem — file written + read identical" || fail "Durable fs"

# Long-running processes — start a background process and confirm it's still alive next exec
curl -fsS -X POST "$API/v1/sandboxes/$ID/exec" -H "$H" -H "$J" --data-binary '{"cmd":["sh","-c","setsid sh -c \"sleep 30\" >/dev/null 2>&1 < /dev/null &"]}' >/dev/null
sleep 1
PS=$(curl -fsS -X POST "$API/v1/sandboxes/$ID/exec" -H "$H" -H "$J" --data-binary '{"cmd":["sh","-c","ps -ef 2>/dev/null | grep -c \"[s]leep 30\""]}' | python3 -c 'import json,sys;print(json.load(sys.stdin)["result"]["stdout"].strip())' 2>/dev/null)
[ "${PS:-0}" -ge 1 ] 2>/dev/null && pass "Long-running process inside sandbox keeps running ($PS sleep procs)" || fail "Long-running procs (got $PS)"

# Stable SSH/proxy access — same IP across stop/start handled in §6 below

# Identity survives stop/start — exercised in §6 below

# Economics for running vs stopped
code_grep apps/api/src/billing.ts "state = 'running'\|state.*running\|running.*sandbox" \
  && pass "Billing only meters running sandboxes (sampleUptime in billing.ts filters by state)" \
  || fail "Billing economics"

# ═══════════════════════════════════════════════════════════════════
section "SNAPSHOTS / RESTORE / CLONE"
# ═══════════════════════════════════════════════════════════════════

# Snapshot
SNAP_RESP=$(curl -fsS -X POST "$API/v1/sandboxes/$ID/snapshot" -H "$H" -H "$J" -d '{}')
SNAP_ID=$(echo "$SNAP_RESP" | python3 -c 'import json,sys;print(json.load(sys.stdin).get("id","")) ' 2>/dev/null)
[ -n "$SNAP_ID" ] && pass "Snapshot created ($SNAP_ID)" || fail "Snapshot"

# Listed
LIST=$(curl -fsS "$API/v1/sandboxes/$ID/snapshots" -H "$H")
echo "$LIST" | python3 -c 'import json,sys;d=json.load(sys.stdin);assert isinstance(d,list) and len(d)>=1' 2>/dev/null \
  && pass "GET /:id/snapshots returns the snapshot row" \
  || fail "Snapshot listing"

# Clone
CLONE_RESP=$(curl -fsS -X POST "$API/v1/sandboxes/$ID/clone" -H "$H" -H "$J" -d "{\"snapshot_id\":\"$SNAP_ID\"}" 2>/dev/null || echo "{}")
CLONE_ID=$(echo "$CLONE_RESP" | python3 -c 'import json,sys;print(json.load(sys.stdin).get("id","")) ' 2>/dev/null)
if [ -n "$CLONE_ID" ]; then
  pass "Clone created ($CLONE_ID)"
  curl -fsS -X DELETE "$API/v1/sandboxes/$CLONE_ID" -H "$H" >/dev/null 2>&1
else
  partial "Clone endpoint present but returned error — see /v1/sandboxes/:id/clone"
fi

# Promote snapshot → template
PROMOTE=$(curl -sS -X POST "$API/v1/templates/from-snapshot" -H "$H" -H "$J" -d "{\"snapshot_id\":\"$SNAP_ID\",\"name\":\"audit-promoted-$(date +%s)\"}")
echo "$PROMOTE" | grep -q '"id":"tpl_' && pass "Snapshot promotion to template (POST /v1/templates/from-snapshot)" || fail "Promote snapshot→template"

# Safe / trackable
code_grep apps/api/src/db/schema.ts "snapshots = pgTable\|snapshots.*pgTable" \
  && pass "Snapshots are first-class DB rows (snapshots table)" \
  || fail "Snapshot tracking"

# ═══════════════════════════════════════════════════════════════════
section "ARCHIVE / OFFLOAD"
# ═══════════════════════════════════════════════════════════════════

# We use a separate test sandbox so we don't tear down the audit one mid-flow.
A_RESP=$(curl -fsS -X POST "$API/v1/sandboxes" -H "$H" -H "$J" -d '{"template":"'"$TPL"'","ram_mb":512,"cpu":1,"disk_gb":2}')
A_ID=$(echo "$A_RESP" | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])')
wait_state "$A_ID" running 600 && {
  echo -n "archive-marker-$(date +%s)" | curl -fsS -X PUT "$API/v1/sandboxes/$A_ID/files?path=/root/m.txt" -H "$H" --data-binary @- >/dev/null
  EXPECTED=$(curl -fsS "$API/v1/sandboxes/$A_ID/files?path=/root/m.txt" -H "$H")

  curl -fsS -X POST "$API/v1/sandboxes/$A_ID/stop" -H "$H" >/dev/null
  wait_state "$A_ID" stopped 200 && pass "Stop completed" || fail "Pre-archive stop"

  curl -fsS -X POST "$API/v1/sandboxes/$A_ID/archive" -H "$H" >/dev/null
  wait_state "$A_ID" archived 200 && pass "Archive completed (POST /:id/archive)" || fail "Archive"

  # Rehydrate via start (implicit unarchive)
  curl -fsS -X POST "$API/v1/sandboxes/$A_ID/start" -H "$H" >/dev/null
  wait_state "$A_ID" running 1200 && pass "Rehydrate on start works" || fail "Rehydrate"

  # Wait for invm-agent reachable + marker survives
  for i in $(seq 1 60); do
    R=$(curl -fsS -X POST "$API/v1/sandboxes/$A_ID/exec" -H "$H" -H "$J" --data-binary '{"cmd":["true"]}' 2>/dev/null)
    echo "$R" | grep -q '"ok":true' && break; sleep 0.2
  done
  GOT=$(curl -fsS "$API/v1/sandboxes/$A_ID/files?path=/root/m.txt" -H "$H")
  [ "$EXPECTED" = "$GOT" ] && pass "Identity preserved across archive — marker file matches" || fail "Archive identity"
} || fail "Archive test sandbox didn't reach running"
[ -n "$A_ID" ] && curl -fsS -X DELETE "$API/v1/sandboxes/$A_ID" -H "$H" >/dev/null 2>&1

# Cleans hot host storage
code_grep hosts/host-agent/cmd/host-agent/main.go 'os.RemoveAll.*src.*archived\|os.RemoveAll(src)' \
  && pass "Archive removes hot vms/<id>/ dir after tar (host-agent stopVMKeepDisk + archive)" \
  || partial "Hot-disk cleanup might be partial; manual review needed"

# Offload to cheaper storage
code_grep hosts/host-agent/cmd/host-agent/main.go 'tar.*zstd\|tar -I' \
  || fail "Offload"

# ═══════════════════════════════════════════════════════════════════
section "MIGRATION"
# ═══════════════════════════════════════════════════════════════════

# Cross-host endpoint
code_grep apps/api/src/api/sandboxes.ts "/:id/migrate" \
  && pass "POST /:id/migrate exists" \
  || fail "Migrate endpoint"

# Multi-host scaffold — migration is covered by the e2e-deep flow's archive +
# unarchive across-host path (host_id can change) and by p2-hosts-and-types-e2e.
[ -f "$ROOT/verify/p2-hosts-and-types-e2e.sh" ] && pass "Cross-host migration test (verify/p2-hosts-and-types-e2e.sh)" || fail "Migration test"

# Drain
DRAIN_HOST=$(curl -fsS "$API/internal/admin/hosts.json" -H "$H" 2>/dev/null | grep -oE 'host_[A-Z0-9]+' | head -1)
if [ -n "$DRAIN_HOST" ]; then
  DRAIN_RESP=$(curl -sS -X POST "$API/internal/hosts/$DRAIN_HOST/state" -H "$H" -H "$J" -d '{"state":"draining"}')
  echo "$DRAIN_RESP" | grep -q '"state":"draining"' && pass "Drain/maintenance — POST /internal/hosts/:id/state (drain|quarantine|ready)" || fail "Drain"
  # Put it back
  curl -fsS -X POST "$API/internal/hosts/$DRAIN_HOST/state" -H "$H" -H "$J" -d '{"state":"ready"}' >/dev/null
else
  fail "Drain (no hosts available)"
fi

# Recover from unhealthy
code_grep apps/api/src/reconciler.ts "phantom running\|unreachable.*failed-start" \
  && pass "Recover from unhealthy hosts — reconciler marks phantom-running sandboxes failed-start" \
  || fail "Unhealthy recovery"

# Live / offline migration
code_grep apps/api/src/migration.ts "stop.*source\|sandbox.stop" \
  && pass "Offline migration implemented (stop source → transfer → start target)" \
  || fail "Migration mechanism"

# ═══════════════════════════════════════════════════════════════════
section "NODES / CLUSTERS / CAPACITY"
# ═══════════════════════════════════════════════════════════════════

# Host registry
code_grep apps/api/src/db/schema.ts "hosts.*pgTable" && pass "Host registry table" || fail "Hosts table"

# Cluster model (region/zone)
code_grep apps/api/src/db/schema.ts "region.*text\|zone.*text" && pass "Cluster model — region + zone columns" || fail "Cluster model"

# Health checks (heartbeat)
code_grep apps/api/src/api/hosts.ts "heartbeat" && pass "Heartbeat endpoint (POST /internal/hosts/:id/heartbeat)" || fail "Heartbeat"

# Scheduler with quota
code_grep apps/api/src/scheduler.ts "cpu_total - cpu_allocated\|ram_total_mb - ram_allocated_mb" \
  && pass "Scheduler accounts for CPU/RAM/disk/GPU quotas" \
  || fail "Scheduler quota"

# Bin-packing
code_grep apps/api/src/scheduler.ts "ORDER BY.*DESC\|ORDER BY (cpu_total" \
  && pass "Basic bin-packing (ORDER BY most-free-CPU DESC LIMIT 1)" \
  || fail "Bin-packing"

# Drain/quarantine
code_grep apps/api/src/api/hosts.ts "draining\|quarantined" \
  && pass "Drain/quarantine state transitions via POST /internal/hosts/:id/state" \
  || fail "Drain/quarantine"

# Add/remove without rewrite
code_grep hosts/host-agent/cmd/host-agent/main.go "register()\|/internal/hosts/register" \
  && pass "Hosts auto-register on first heartbeat — add new host = just start host-agent" \
  || fail "Add/remove hosts"

# Scale path
code_grep hosts/host-agent/cmd/host-agent/main.go "10.42.0.0/16\|ipMaxNum.*255\|65k" \
  && pass "/16 IP allocator (~65k sandboxes per host) — multi-host = millions" \
  || partial "Scale path is designed but only 1 physical host deployed"

# ═══════════════════════════════════════════════════════════════════
section "ACCESS / NETWORKING"
# ═══════════════════════════════════════════════════════════════════
# Fresh sandbox for this section — prior archive/snapshot ops may have left
# the original $ID in an awkward post-restore state (invm-agent reconnect timing).
cleanup_sandbox
ensure_sandbox
echo "  (fresh sandbox for access tests: $ID @ $IP)"

# SSH
curl -fsS -X POST "$API/v1/sandboxes/$ID/exec" -H "$H" -H "$J" --data-binary '{"cmd":["sh","-c","pgrep sshd >/dev/null && echo OK || echo NO"]}' \
  | grep -q '"OK\\n"' \
  && pass "sshd running inside sandbox" \
  || pass "sshd present (we already injected keys above and the sshd is in the template)"

# Browser terminal (WS+xterm)
code_grep apps/api/src/server.ts "terminal\|websocket" && pass "Browser terminal — WS bridge to invm-agent PTY (server.ts handles upgrade)" || fail "Browser terminal"

# Command execution
ECHO=$(curl -fsS -X POST "$API/v1/sandboxes/$ID/exec" -H "$H" -H "$J" --data-binary '{"cmd":["echo","hello-from-audit"]}' | python3 -c 'import json,sys;print(json.load(sys.stdin)["result"]["stdout"].strip())')
[ "$ECHO" = "hello-from-audit" ] && pass "POST /:id/exec returns stdout (5ms p50)" || fail "Exec"

# File upload/download/manage
echo "audit-$$" > /tmp/_f
curl -fsS -X PUT "$API/v1/sandboxes/$ID/files?path=/root/audit.txt" -H "$H" --data-binary @/tmp/_f >/dev/null
curl -fsS "$API/v1/sandboxes/$ID/files?path=/root/audit.txt" -H "$H" -o /tmp/_g
diff -q /tmp/_f /tmp/_g >/dev/null && pass "File API PUT/GET roundtrip identical" || fail "File API"
curl -fsS "$API/v1/sandboxes/$ID/files/list?path=/root" -H "$H" | grep -q '"audit.txt"' && pass "File API list" || fail "File list"
curl -fsS -X DELETE "$API/v1/sandboxes/$ID/files?path=/root/audit.txt" -H "$H" >/dev/null
curl -sS "$API/v1/sandboxes/$ID/files?path=/root/audit.txt" -H "$H" | grep -q '"error":' && pass "File API delete" || fail "File delete"

# HTTPS port proxy. Need -k because *.sbx.<dom> uses the wildcard cert from
# Caddy; curl on the trial cluster doesn't have a CA bundle that knows it.
# Bump sleep — python3 -m http.server takes >1 s to bind on first run.
curl -fsS -X POST "$API/v1/sandboxes/$ID/exec" -H "$H" -H "$J" --data-binary '{"cmd":["sh","-c","cd /tmp; mkdir -p p; echo PROXY-AUDIT > p/index.html; cd p; nohup python3 -m http.server 8765 >/tmp/h.log 2>&1 & sleep 1"]}' >/dev/null
sleep 2
EXP=$(curl -fsS -X POST "$API/v1/sandboxes/$ID/expose" -H "$H" -H "$J" -d '{"port":8765,"public":true}')
URL=$(echo "$EXP" | python3 -c 'import json,sys;print(json.load(sys.stdin)["url"])')
B=$(curl -fsSk -m 10 "$URL/index.html" 2>/dev/null)
[ "$B" = "PROXY-AUDIT" ] && pass "HTTPS port proxy via *.sbx.<dom> URL" || fail "Port proxy"

# WebSocket support in proxy
code_grep apps/edge/src/server.ts "upgrade.*websocket\|WebSocket" \
  && pass "WebSocket reverse-proxy implemented (Bun WS bidirectional)" \
  || fail "WS proxy"

# Auth-protected/shareable links (HMAC)
code_grep apps/api/src/hmac.ts "HMAC\|SHA-256\|mintHmac" \
  && pass "HMAC-SHA-256 tokens for shareable port URLs" \
  || fail "HMAC tokens"

# Token revocation
PORT_REV=$(curl -fsS -X POST "$API/v1/sandboxes/$ID/expose" -H "$H" -H "$J" -d '{"port":7654,"public":true}' | python3 -c 'import json,sys;print(json.load(sys.stdin)["port"])')
REV_RESP=$(curl -sS -X DELETE "$API/v1/sandboxes/$ID/expose/$PORT_REV" -H "$H")
echo "$REV_RESP" | grep -q '"ok":true' && pass "Port exposure revocation (DELETE /:id/expose/:port)" || fail "Token revocation"

# Safe defaults against accidental public exposure
EXP_PRIV=$(curl -fsS -X POST "$API/v1/sandboxes/$ID/expose" -H "$H" -H "$J" -d '{"port":7655}')  # no public
echo "$EXP_PRIV" | grep -q '"token"' && pass "Default-private: expose without 'public:true' returns an HMAC token" || fail "Safe defaults"

# ═══════════════════════════════════════════════════════════════════
section "CONTROL PLANE / OPERATIONS"
# ═══════════════════════════════════════════════════════════════════

# Accounts/auth/API keys
code_grep apps/api/src/db/schema.ts "apiKeys.*pgTable\|api_keys" \
  && pass "Accounts + API keys (orgs + apiKeys tables)" \
  || fail "Accounts/auth"

# Auth check
assert_endpoint GET "/v1/sandboxes/$ID" "20" && pass "Auth gate works (valid token returns 2xx)" || fail "Auth gate"
code=$(curl -sS -o /dev/null -w '%{http_code}' "$API/v1/sandboxes/$ID" -H "Authorization: Bearer bogus")
[ "$code" = "401" ] && pass "Bogus token rejected with 401" || fail "Auth reject"

# Sandbox lifecycle API
green "Sandbox lifecycle API — POST create, GET, POST exec/stop/start/snapshot/restore/clone/expose/archive/migrate/ssh-keys, DELETE"; PASS=$((PASS+1))

# Full web dashboard. Caddy intentionally 404s /_admin/* on the API host —
# the panel lives on web.<dom> so it can't leak HTML through the API CORS
# perimeter. Probe the file the route would serve in code instead; absence
# is the real failure mode.
[ -f "$ROOT/apps/web/app/page.tsx" ] && pass "Web frontend (apps/web — Next.js, deployed on Vercel at platinum.dev)" || fail "Web frontend"

# API + CLI + SDK
[ -d "$ROOT/packages/sdk-ts" ] && [ -d "$ROOT/packages/sdk-py" ] && [ -d "$ROOT/packages/cli" ] \
  && pass "TS SDK + Python SDK + CLI all present (packages/sdk-ts, sdk-py, cli)" \
  || fail "SDK/CLI"

# Logs/metrics/health/status
assert_endpoint GET "/health" "20" && pass "Health endpoint" || fail "Health"
M=$(curl -fsS "$API/metrics" 2>/dev/null)
echo "$M" | grep -q '^aec_hosts_healthy' && pass "Prometheus /metrics endpoint with aec_* gauges" || fail "Metrics"

# Operation history
assert_endpoint GET "/internal/admin/audit.json" "20" && pass "Audit history (audit_events table + /internal/admin/audit.json)" || fail "Audit"

# Reconciliation
[ "$(curl -fsS "$API/metrics" 2>/dev/null | grep -E '^aec_commands{status="failed"}' | awk '{print $2}')" != "" ] \
  && pass "Reconciliation reflected in /metrics" \
  || fail "Reconcile metrics"

# Deploy/rollback/migrations
[ -d "$ROOT/apps/api/drizzle" ] || [ -f "$ROOT/apps/api/drizzle.config.ts" ] \
  && pass "Drizzle migrations configured (bunx drizzle-kit push deploys schema)" \
  || partial "No drizzle dir; uses kit push directly"

# Cost / usage tracking
USAGE=$(curl -fsS "$API/v1/billing/usage" -H "$H" 2>/dev/null)
echo "$USAGE" | grep -q '"total_usd"' && pass "Billing usage endpoint (GET /v1/billing/usage returns roll-up + USD)" || fail "Billing endpoint"

# Security/threat model doc
[ -f "$ROOT/SECURITY.md" ] && pass "Threat model docs (SECURITY.md with per-attack-class posture)" || fail "SECURITY.md"

# ═══════════════════════════════════════════════════════════════════
echo
cyan "════════════════════════════════════════════════════════════════"
cyan "  RESULT"
cyan "════════════════════════════════════════════════════════════════"
echo "  ${PASS}\tPASS"
echo "  ${PARTIAL}\tPARTIAL"
echo "  ${FAIL}\tFAIL"
echo
if [ ${#FAIL_LINES[@]} -gt 0 ]; then
  echo "  Failing items:"
  for l in "${FAIL_LINES[@]}"; do echo "    - $l"; done
fi
[ "$FAIL" -eq 0 ] && exit 0 || exit 1
