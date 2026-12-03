#!/usr/bin/env bash
# The live-resize host settings are written by the canonical roll, from the
# lane's variables, in words live_resize.go actually understands.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
APPLY="$ROOT/infra/scripts/apply-host-live-resize-env.sh"
DEPLOY="$ROOT/infra/deploy-hosts.sh"
WF="$ROOT/.github/workflows/deploy-hosts.yml"
GO="$ROOT/hosts/host-agent/cmd/host-agent/live_resize.go"

bash -n "$APPLY"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
ENVF="$TMP/host.env"
cat > "$ENVF" <<'SEED'
CONTROL_PLANE_URL=https://api.example.test
PT_S3_SECRET_KEY=shhh
PT_LIVE_RESIZE=1
SEED
chmod 0600 "$ENVF"

bash "$APPLY" root 32 131072 on "$ENVF" >/dev/null
grep -qx 'PT_LIVE_RESIZE=root' "$ENVF" || { echo 'root not written' >&2; exit 1; }
grep -qx 'PT_GUEST_FREE_PAGE_REPORTING=1' "$ENVF" || { echo 'free page reporting not written' >&2; exit 1; }
grep -qx 'PT_LIVE_RESIZE_MAX_CPU=32' "$ENVF" || { echo 'max cpu not written' >&2; exit 1; }
grep -qx 'PT_LIVE_RESIZE_MAX_RAM_MB=131072' "$ENVF" || { echo 'max ram not written' >&2; exit 1; }
[ "$(grep -c '^PT_LIVE_RESIZE=' "$ENVF")" -eq 1 ] || { echo 'a hand-set PT_LIVE_RESIZE survived beside the managed one' >&2; exit 1; }
grep -qx 'PT_GUEST_FREE_PAGE_REPORTING_SNAPSHOTS=0' "$ENVF" || { echo 'on enabled memory-snapshot boots' >&2; exit 1; }
bash "$APPLY" root 32 131072 on "$ENVF" >/dev/null
[ "$(grep -c '^PT_LIVE_RESIZE' "$ENVF")" -eq 3 ] && [ "$(grep -c '^PT_GUEST_FREE_PAGE_REPORTING' "$ENVF")" -eq 2 ] || { echo 're-apply duplicated keys' >&2; exit 1; }
# all: memory-snapshot boots too (live_resize.go needs both flags), and one line each.
echo 'PT_GUEST_FREE_PAGE_REPORTING_SNAPSHOTS=1' >> "$ENVF"
bash "$APPLY" root 32 131072 all "$ENVF" >/dev/null
grep -qx 'PT_GUEST_FREE_PAGE_REPORTING=1' "$ENVF" && grep -qx 'PT_GUEST_FREE_PAGE_REPORTING_SNAPSHOTS=1' "$ENVF" || { echo 'all did not enable both flags' >&2; exit 1; }
[ "$(grep -c '^PT_GUEST_FREE_PAGE_REPORTING_SNAPSHOTS=' "$ENVF")" -eq 1 ] || { echo 'a hand-set snapshots flag survived beside the managed one' >&2; exit 1; }
# Back to on: the snapshot flag is written off, not left behind.
bash "$APPLY" root 32 131072 on "$ENVF" >/dev/null
grep -qx 'PT_GUEST_FREE_PAGE_REPORTING_SNAPSHOTS=0' "$ENVF" || { echo 'on left memory-snapshot boots enabled' >&2; exit 1; }
# Off, with no caps: the caps go (the agent's defaults apply), the flag says off.
bash "$APPLY" off "" "" "" "$ENVF" >/dev/null
grep -qx 'PT_LIVE_RESIZE=off' "$ENVF" || { echo 'off not written' >&2; exit 1; }
grep -qx 'PT_GUEST_FREE_PAGE_REPORTING=0' "$ENVF" && grep -qx 'PT_GUEST_FREE_PAGE_REPORTING_SNAPSHOTS=0' "$ENVF" || { echo 'free page reporting not off by default' >&2; exit 1; }
! grep -q '^PT_LIVE_RESIZE_MAX' "$ENVF" || { echo 'caps left behind after off without caps' >&2; exit 1; }
grep -qx 'PT_S3_SECRET_KEY=shhh' "$ENVF" || { echo 'credential lost' >&2; exit 1; }
[ "$(stat -c '%a' "$ENVF" 2>/dev/null || stat -f '%Lp' "$ENVF")" = 600 ] || { echo 'host.env mode loosened' >&2; exit 1; }

for bad in 1 on true yes ROOT '' ; do
  if bash "$APPLY" "$bad" "" "" off "$ENVF" >/dev/null 2>&1; then echo "accepted mode '$bad'" >&2; exit 1; fi
done
for bad in 0 -1 x 1.5; do
  if bash "$APPLY" all "$bad" "" off "$ENVF" >/dev/null 2>&1; then echo "accepted max-cpu '$bad'" >&2; exit 1; fi
done
if bash "$APPLY" all "" "" yes "$ENVF" >/dev/null 2>&1; then echo "accepted free-page-reporting 'yes'" >&2; exit 1; fi
grep -qx 'PT_LIVE_RESIZE=off' "$ENVF" || { echo 'a refused apply mutated the file' >&2; exit 1; }

# Anti-drift: every word the script writes is one liveResizeMode() maps to itself.
for m in root all; do
  grep -Eq "case .*\"$m\"" "$GO" || { echo "live_resize.go no longer accepts '$m'" >&2; exit 1; }
done
grep -q 'return "off"' "$GO" || { echo 'live_resize.go lost its off default' >&2; exit 1; }
grep -q 'PT_LIVE_RESIZE_MAX_CPU' "$GO" && grep -q 'PT_LIVE_RESIZE_MAX_RAM_MB' "$GO" || { echo 'cap names drifted from live_resize.go' >&2; exit 1; }
grep -q 'PT_GUEST_FREE_PAGE_REPORTING' "$GO" && grep -q 'case "1", "on", "true":' "$GO" || { echo 'free page reporting flag drifted from live_resize.go' >&2; exit 1; }
grep -Fq 'envFlagOn("PT_GUEST_FREE_PAGE_REPORTING_SNAPSHOTS")' "$GO" || { echo 'snapshot free page reporting flag drifted from live_resize.go' >&2; exit 1; }

# The roll applies it, gates it, and the workflow forwards the lane's values.
grep -Fq 'apply-host-live-resize-env.sh' "$DEPLOY" || { echo 'deploy-hosts does not apply live resize' >&2; exit 1; }
grep -Fq "live_resize='\${PT_LIVE_RESIZE_MODE:-off}'" "$DEPLOY" || { echo 'deploy-hosts lost its off default' >&2; exit 1; }
grep -Fq 'GATE FAIL: PT_LIVE_RESIZE' "$DEPLOY" || { echo 'deploy-hosts does not gate that it landed' >&2; exit 1; }
for v in 'PT_GUEST_FREE_PAGE_REPORTING: ${{ vars.PT_GUEST_FREE_PAGE_REPORTING }}' 'PT_GUEST_FREE_PAGE_REPORTING_SNAPSHOT_HOSTS: ${{ vars.PT_GUEST_FREE_PAGE_REPORTING_SNAPSHOT_HOSTS }}' 'PT_LIVE_RESIZE_MODE: ${{ vars.PT_LIVE_RESIZE }}' 'PT_LIVE_RESIZE_MAX_CPU: ${{ vars.PT_LIVE_RESIZE_MAX_CPU }}' 'PT_LIVE_RESIZE_MAX_RAM_MB: ${{ vars.PT_LIVE_RESIZE_MAX_RAM_MB }}'; do
  grep -Fq "$v" "$WF" || { echo "deploy-hosts.yml does not forward: $v" >&2; exit 1; }
done
for p in 'infra/scripts/apply-host-live-resize-env.sh' 'infra/test/deploy-hosts-live-resize-env.test.sh'; do
  grep -Fq "$p" "$WF" || { echo "deploy-hosts.yml does not watch $p" >&2; exit 1; }
done
# Canary: a host the lane names gets all while the lane says on; every other host
# keeps on; a lane already at all or off is not changed by the list.
canary() {  # $1 lane value, $2 host list, $3 host → the value deploy-hosts passes
  local H=$3 PT_GUEST_FREE_PAGE_REPORTING=$1 PT_GUEST_FREE_PAGE_REPORTING_SNAPSHOT_HOSTS=$2
  eval "$(sed -n '/^  host_fpr=/,/^  fi$/p' "$DEPLOY")"
  echo "$host_fpr"
}
[ "$(canary on '10.0.0.7 10.0.0.9' 10.0.0.7)" = all ] || { echo 'canary host did not get all' >&2; exit 1; }
[ "$(canary on '10.0.0.7 10.0.0.9' 10.0.0.70)" = on ] || { echo 'a host with a longer address matched the canary' >&2; exit 1; }
[ "$(canary on '' 10.0.0.7)" = on ] || { echo 'an empty canary list changed a host' >&2; exit 1; }
[ "$(canary off '10.0.0.7' 10.0.0.7)" = off ] || { echo 'the canary list turned on a lane that is off' >&2; exit 1; }
[ "$(canary all '' 10.0.0.7)" = all ] || { echo 'lane all not passed through' >&2; exit 1; }
grep -Fq "free_page_reporting='\$host_fpr'" "$DEPLOY" || { echo 'deploy-hosts does not pass the per-host value' >&2; exit 1; }
echo 'deploy-hosts live-resize env: ok'
