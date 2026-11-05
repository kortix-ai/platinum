#!/usr/bin/env bash
# require-release-proof.sh <full sha> — a commit may reach prod only with its release proof:
#
#   1. THE DYNAMIC TESTS. The newest commit status with context `preprod-gate` on that exact
#      commit is `success`. The pre-prod gate (research_notes/autoeng-loop/preprod/preprod-gate.sh)
#      rolls the commit onto the load lane, runs every correctness check in verify/giga against it
#      and compares its latency with the last passing release, then posts that status. FAIL and
#      REVIEW verdicts are posted as `failure`.
#   2. THE TEST SUITE. A successful staging deploy-cp run on that exact commit: it runs the
#      blocking test suite, applies the migrations, rolls staging and smoke-tests it.
#
# Before this check, nothing made either one a condition: on 2026-11-05 prod was promoted twice
# (493b57f6f, 017ae8175) while the gate on that very commit was still running.
#
# Break glass, for an incident only: BREAK_GLASS_REASON set AND ACTOR listed in
# BREAK_GLASS_ACTORS (vars.RELEASE_BREAK_GLASS_ACTORS, comma or space separated). It is
# announced as a warning and in the job summary. Anyone else is refused.
#
# Env: GH_REPO (owner/name), GH_TOKEN for `gh api`, ACTOR, BREAK_GLASS_REASON, BREAK_GLASS_ACTORS.
set -euo pipefail
sha=${1:-}
if ! [[ "$sha" =~ ^[0-9a-f]{40}$ ]]; then
  echo "::error::require-release-proof: need a full 40-hex commit sha, got '${sha}'"
  exit 2
fi
repo=${GH_REPO:?require-release-proof: GH_REPO is not set}
short=${sha:0:9}
problems=()

# 1. The gate's verdict. The statuses API lists the newest first, so a re-run's verdict wins.
gate=$(gh api "repos/$repo/commits/$sha/statuses?per_page=100" \
  --jq '[.[] | select(.context == "preprod-gate")][0] | if . == null then "none" else "\(.state)|\(.description // "")" end')
gstate=${gate%%|*}
gdesc=${gate#*|}
case "$gstate" in
  success) echo "release proof: pre-prod gate PASS on $short ($gdesc)" ;;
  none) problems+=("no pre-prod gate verdict on $short (commit status 'preprod-gate'): gate this commit first (research_notes/autoeng-loop/preprod/preprod-gate.sh $sha)") ;;
  *) problems+=("the pre-prod gate on $short is '$gstate': $gdesc") ;;
esac

# 2. The blocking test suite and the staging deploy, on this exact commit.
dep=$(gh api "repos/$repo/actions/workflows/deploy-cp.yml/runs?branch=staging&head_sha=$sha&per_page=20" \
  --jq '[.workflow_runs[] | select(.conclusion == "success")][0].id // "none"')
if [ "$dep" = none ]; then
  problems+=("no successful staging deploy-cp run on $short: its blocking test suite and staging deploy have not passed")
else
  echo "release proof: staging deploy-cp run $dep passed on $short"
fi

[ "${#problems[@]}" -eq 0 ] && exit 0
for p in "${problems[@]}"; do echo "::error::$p"; done

if [ -n "${BREAK_GLASS_REASON:-}" ]; then
  allowed=" $(printf '%s' "${BREAK_GLASS_ACTORS:-}" | tr ',' ' ') "
  if [ -n "${ACTOR:-}" ] && [[ "$allowed" == *" ${ACTOR} "* ]]; then
    echo "::warning::BREAK GLASS by ${ACTOR}: promoting $short to prod without its release proof. Reason: ${BREAK_GLASS_REASON}"
    if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
      printf '### Break glass\n%s promoted `%s` to prod without its release proof.\n\nReason: %s\n' \
        "$ACTOR" "$short" "$BREAK_GLASS_REASON" >> "$GITHUB_STEP_SUMMARY"
    fi
    exit 0
  fi
  echo "::error::break glass refused: '${ACTOR:-}' is not in vars.RELEASE_BREAK_GLASS_ACTORS"
fi
exit 1
