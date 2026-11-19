#!/usr/bin/env bash
# Contract test for the CAS-sweep deployment escape hatch.
#
# A CP swap normally refuses to kill the non-resumable S3 sweep. Urgent
# Production deploys still need a deliberate, auditable path through that guard,
# but it must never become a generic environment knob that push deploys or lower
# lanes can accidentally inherit.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
workflow="$root/.github/workflows/deploy-cp.yml"
promotion="$root/.github/workflows/promote-prod.yml"
bundle="$root/infra/deploy-bundle.sh"

bash -n "$bundle"

grep -q '^      allow_sweep_interrupt:$' "$workflow" || {
  echo "FAIL: deploy-cp manual input allow_sweep_interrupt is missing"; exit 1;
}
grep -q "github.ref_name == 'prod'.*github.event_name == 'workflow_dispatch'.*inputs.allow_sweep_interrupt" "$workflow" || {
  echo "FAIL: sweep interrupt must be restricted to a manual Production dispatch"; exit 1;
}
grep -q 'PT_NO_BUILD=1 PT_ALLOW_SWEEP_INTERRUPT="$PT_ALLOW_SWEEP_INTERRUPT"' "$workflow" || {
  echo "FAIL: deploy workflow does not forward the explicit override to deploy-bundle"; exit 1;
}
grep -q 'PT_ALLOW_SWEEP_INTERRUPT="${PT_ALLOW_SWEEP_INTERRUPT:-0}"' "$bundle" || {
  echo "FAIL: deploy-bundle does not forward the override to cp-swap"; exit 1;
}
grep -q 'PT_ALLOW_SWEEP_INTERRUPT must be 0 or 1' "$bundle" || {
  echo "FAIL: deploy-bundle no longer validates the override value"; exit 1;
}
grep -q '^      allow_sweep_interrupt:$' "$promotion" || {
  echo "FAIL: canonical Production promotion cannot request the explicit override"; exit 1;
}
# The input reaches the step through env (never pasted into the script, so a
# dispatcher cannot inject shell where the promotion deploy key lives) and is
# forwarded from that variable.
grep -q -- 'ALLOW_SWEEP: ${{ inputs.allow_sweep_interrupt }}' "$promotion" || {
  echo "FAIL: Production promotion does not take its override through env"; exit 1;
}
grep -q -- '-f allow_sweep_interrupt="$ALLOW_SWEEP"' "$promotion" || {
  echo "FAIL: Production promotion does not forward its override to deploy-cp"; exit 1;
}
if grep -E '^\s+(run:|.*\$\{\{ *inputs\.allow_sweep_interrupt *\}\}.*)' "$promotion" | grep -vE '^\s+[A-Z_]+: \$\{\{ inputs\.allow_sweep_interrupt \}\}$' | grep -q '\${{ *inputs\.allow_sweep_interrupt'; then
  echo "FAIL: Production promotion pastes allow_sweep_interrupt into a script"; exit 1;
fi

echo "deploy-bundle sweep override contract: clean"
