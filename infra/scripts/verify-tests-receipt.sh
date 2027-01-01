#!/usr/bin/env bash
# The "Blocking suite for this SHA" gate of deploy-cp.yml and deploy-hosts.yml:
# deploy only on tests that passed in this run, or on a Platinum CI receipt that
# names a run which proved the suite on THIS exact commit.
#
#   verify-tests-receipt.sh <what is refused, e.g. "deploy">
#
# Environment (set by the workflow step):
#   TESTS        needs.tests.result
#   RECEIPT      vars.PT_TESTS_RECEIPT       the controller run id that proved the suite
#   RECEIPT_SHA  vars.PT_TESTS_RECEIPT_SHA   the commit that run tested (the controller sets both)
#   CI_URL       vars.PLATINUM_CI_URL        the controller, whose /runs/<id> is the ledger row
#   ACT          set to "true" by act, which is how the controller runs workflows
#
# This used to accept ANY 32-hex receipt. Nothing tied it to the commit being
# deployed, so a PT_TESTS_RECEIPT defined as a repository or environment
# variable (the README forbids it; nothing enforced that) skipped tests.yml on
# every deploy and host roll, GitHub-hosted runs included. Now a receipt is
# honoured only:
#   - under act: the controller never runs a workflow anywhere else, so on a
#     GitHub-hosted runner a receipt can only be a stray variable;
#   - when it is bound to HEAD: the commit the controller says the run tested
#     (RECEIPT_SHA) and, when the controller is reachable, the ledger row
#     itself must both name HEAD. With neither, it is refused.
# The ledger row must be a run that proved the suite (completed, success,
# testsPassed, not itself deployed on a receipt) or, for a push's own phase 2,
# the run that is still running and executing this very deploy.
set -uo pipefail

what="${1:-deploy}"
refuse() { echo "::error::refusing to $what: $*"; exit 1; }

TESTS="${TESTS:-}"; RECEIPT="${RECEIPT:-}"; RECEIPT_SHA="${RECEIPT_SHA:-}"; CI_URL="${CI_URL:-}"
if [ "$TESTS" = success ]; then echo "tests.yml passed in this run"; exit 0; fi
[ "$TESTS" = skipped ] || refuse "tests=$TESTS"
printf '%s' "$RECEIPT" | grep -Eq '^[0-9a-f]{32}$' || refuse "tests were skipped without a Platinum CI receipt (receipt='$RECEIPT')"
[ "${ACT:-}" = true ] || refuse "receipt $RECEIPT on a runner that is not Platinum CI's: only the controller issues receipts, so this one is a repository or environment variable. Remove it."

head="$(git rev-parse HEAD 2>/dev/null)" || refuse "cannot read HEAD"
printf '%s' "$head" | grep -Eq '^[0-9a-f]{40}$' || refuse "HEAD '$head' is not a commit id"
bound=0
if [ -n "$RECEIPT_SHA" ]; then
  [ "$RECEIPT_SHA" = "$head" ] || refuse "receipt $RECEIPT certifies $RECEIPT_SHA, not $head"
  bound=1
fi
if [ -n "$CI_URL" ]; then
  if row="$(curl -fsS -m 15 "${CI_URL%/}/runs/$RECEIPT" 2>/dev/null)"; then
    verdict="$(printf '%s' "$row" | HEAD_SHA="$head" python3 -c '
import json, os, sys
try:
    r = json.load(sys.stdin)
except Exception:
    print("the ledger row is not JSON"); sys.exit()
if r.get("sha") != os.environ["HEAD_SHA"]:
    print("the ledger says run %s tested %s" % (r.get("id"), r.get("sha"))); sys.exit()
if r.get("testsReceipt"):
    print("run %s itself deployed on a receipt and cannot vouch for one" % r.get("id")); sys.exit()
proved = r.get("status") == "completed" and r.get("conclusion") == "success" and r.get("testsPassed") is True
own = r.get("status") in ("queued", "running")
print("ok" if proved or own else "run %s is %s/%s without a passed suite" % (r.get("id"), r.get("status"), r.get("conclusion")))
')"
    [ "$verdict" = ok ] || refuse "receipt $RECEIPT: $verdict"
    bound=1
  elif [ "$bound" != 1 ]; then
    refuse "receipt $RECEIPT could not be checked against the controller ledger at $CI_URL"
  else
    echo "::warning::the controller ledger at $CI_URL did not answer; the receipt is bound to $head by PT_TESTS_RECEIPT_SHA alone"
  fi
fi
[ "$bound" = 1 ] || refuse "receipt $RECEIPT names no commit (no PT_TESTS_RECEIPT_SHA, no PLATINUM_CI_URL to check it against)"
echo "tests.yml already passed on $head in Platinum CI run $RECEIPT"
