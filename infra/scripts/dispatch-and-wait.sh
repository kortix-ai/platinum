#!/usr/bin/env bash
# Dispatch a workflow on a lane ref and wait for the run of one exact commit.
# The promotions use it for deploy-web.yml, after their deploy-cp wait.
#
# usage: dispatch-and-wait.sh <workflow.yml> <ref> <sha> <timeout-minutes>
#
# The same contract as the promotions' deploy-cp wait:
#   - bind to the workflow_dispatch run of <sha> on <ref> created after the dispatch;
#   - poll the run's own status, never `gh run watch`, which also reads the
#     run's annotations, needs checks:read, and reddened a green deploy on
#     2026-09-23 (infra/test/promote-verifies-without-annotations.test.sh);
#   - fail unless the run concluded success.
# Prints the run URL on the last line. Needs GH_TOKEN with actions: write.
set -euo pipefail

workflow="${1:-}" ref="${2:-}" sha="${3:-}" minutes="${4:-}"
if [ -z "$workflow" ] || [ -z "$ref" ] || ! [[ "$sha" =~ ^[0-9a-f]{40}$ ]] || ! [[ "$minutes" =~ ^[0-9]+$ ]]; then
  echo "usage: $0 <workflow.yml> <ref> <40-hex sha> <timeout-minutes>" >&2
  exit 2
fi
poll="${DISPATCH_POLL_SECONDS:-15}" # seconds between status reads; tests shorten it
[[ "$poll" =~ ^[1-9][0-9]*$ ]] || poll=15

# Look back 60 s: createdAt has 1 s resolution and a runner clock ahead of the API's hid the
# run just dispatched (2 Dec 2026 promotions). The newest run of this exact sha still wins.
dispatched_at="$(date -u -d '60 seconds ago' +'%Y-%m-%dT%H:%M:%SZ' 2>/dev/null || date -u -v-60S +'%Y-%m-%dT%H:%M:%SZ')"
gh workflow run "$workflow" --ref "$ref"

run_id=""
for _ in $(seq 1 30); do
  run_id="$(gh run list --workflow "$workflow" --branch "$ref" --event workflow_dispatch --limit 20 \
    --json databaseId,headSha,createdAt \
    --jq "[.[] | select(.headSha == \"$sha\" and .createdAt >= \"$dispatched_at\")][0].databaseId // empty")"
  [ -n "$run_id" ] && break
  sleep 2
done
[ -n "$run_id" ] || { echo "::error::could not find the ${workflow} run on ${ref} for ${sha:0:12}" >&2; exit 1; }

status="" last=""
for _ in $(seq 1 $((minutes * 60 / poll))); do
  status="$(gh run view "$run_id" --json status --jq .status)"
  [ "$status" != "$last" ] && { echo "${workflow} ${ref} run ${run_id}: ${status}" >&2; last="$status"; }
  [ "$status" = completed ] && break
  sleep "$poll"
done
[ "$status" = completed ] || { echo "::error::${workflow} run ${run_id} on ${ref} did not complete within ${minutes} minutes (status=${status})" >&2; exit 1; }

conclusion="$(gh run view "$run_id" --json conclusion --jq .conclusion)"
url="$(gh run view "$run_id" --json url --jq .url)"
[ "$conclusion" = success ] || {
  echo "::error::${workflow} run ${run_id} on ${ref} concluded '${conclusion}': ${ref} is promoted but NOT verified (${url})" >&2
  exit 1
}
echo "$url"
