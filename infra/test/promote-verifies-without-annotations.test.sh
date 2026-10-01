#!/usr/bin/env bash
# A PROMOTION MUST DECIDE ON THE DEPLOY'S CONCLUSION, NOT ON ANNOTATIONS.
#
# Both promote workflows waited on `gh run watch "$run_id" --exit-status`. That
# command also requests the run's ANNOTATIONS, which needs `checks:read` — a
# permission a fine-grained token cannot be granted — and it exits non-zero when
# that request 403s even though the run itself succeeded.
#
# Measured: the 2026-09-23T12:50Z staging promotion (run 35863007593) logged
# every job ticked green, then `requesting annotations returned 403 Forbidden as
# the token does not have sufficient permissions`, then exit 1. staging was
# already at the promoted SHA and its deploy-cp run had succeeded. The lane went
# red over a deployment that worked.
#
# It is intermittent — the 12:59Z prod promotion made the identical call and
# passed — so this guards BOTH lanes, and it guards the two halves separately:
#
#   1. no `gh run watch` (the annotations dependency), and
#   2. the step still ASSERTS conclusion == success.
#
# (2) matters more than (1). Deleting the wait entirely also removes the
# annotations call, and would leave a promotion that reports success while the
# deployment it triggered failed — the exact state AGENTS.md forbids claiming.
set -uo pipefail
HERE=$(cd "$(dirname "$0")/../.." && pwd)
PASS=0; FAIL=0
pass(){ printf '  \033[32mPASS\033[0m %s\n' "$1"; PASS=$((PASS+1)); }
fail(){ printf '  \033[31mFAIL\033[0m %s\n' "$1"; FAIL=$((FAIL+1)); }

for lane in staging prod; do
  WF="$HERE/.github/workflows/promote-$lane.yml"
  [ -f "$WF" ] || { echo "  missing $WF"; exit 1; }

  # Strip comments before matching: this file's own rationale names the command
  # it forbids, and a guard that reads its own explanation as a violation is the
  # vacuous-pass bug wearing the other face.
  BODY=$(sed 's/[[:space:]]*#.*$//' "$WF")
  [ -n "${BODY//[[:space:]]/}" ] || { echo "  $WF stripped to nothing — guard would be vacuous"; exit 1; }

  if printf '%s\n' "$BODY" | grep -qF 'gh run watch'; then
    fail "promote-$lane.yml still calls 'gh run watch' (403s on annotations, reddens a green deploy)"
  else
    pass "promote-$lane.yml does not depend on 'gh run watch'"
  fi

  # The verdict must come from the run's own conclusion field.
  if printf '%s\n' "$BODY" | grep -q 'json conclusion'; then
    pass "promote-$lane.yml reads the deploy run's conclusion"
  else
    fail "promote-$lane.yml never reads 'gh run view --json conclusion' — it cannot know the deploy passed"
  fi

  # ...and it must FAIL the step when that conclusion is not success. Without
  # this, a promotion reports green over a failed deployment.
  if printf '%s\n' "$BODY" | grep -qE '\[ "\$conclusion" = success \]'; then
    pass "promote-$lane.yml fails the step unless the deploy concluded success"
  else
    fail "promote-$lane.yml does not assert conclusion == success — a red deploy would promote silently"
  fi
done

printf '\n  %d passed, %d failed\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
