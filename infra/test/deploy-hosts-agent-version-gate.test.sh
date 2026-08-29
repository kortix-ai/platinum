#!/usr/bin/env bash
# The host-agent binary-version gate runs on the REMOTE host, inside a
# double-quoted ssh string. Anything in it that relies on double quotes is
# consumed by that wrapping layer before the remote shell ever sees it.
#
# It shipped as:
#
#   awk 'NR == 1 { first=$0 } END { if (first != "") print first }'
#
# The "" is not escaped, so the outer double-quoted string closes and reopens
# around it and the remote receives `if (first != )` — an awk syntax error.
# actual_agent came back empty, the gate declared a version mismatch, and the
# fleet roll ABORTED after a host that had in fact rolled correctly:
#
#   ! 62.210.94.136 failed health gate (ssh/gate exit non-zero)
#   x ABORTING roll - fleet left partially rolled; investigate before continuing.
#
# Observed 2026-08-29 on the Development roll. length() takes no quotes, so no
# wrapping layer can eat it.
set -eu
HERE="$(cd "$(dirname "$0")" && pwd)"
SCRIPT="$HERE/../deploy-hosts.sh"
FAILED=0
pass() { echo "  ok   $1"; }
fail() { echo "  FAIL $1"; echo "     $2"; FAILED=1; }

echo "── deploy-hosts.sh agent-version gate"

if grep -q 'if (first != "")' "$SCRIPT"; then
  fail "no double quotes in the remote awk" "the empty-string comparison is back; the ssh layer eats it"
else
  pass "the remote awk uses no double quotes"
fi

if grep -q 'if (length(first))' "$SCRIPT"; then
  pass "the version gate tests length(), which survives the ssh quoting layer"
else
  fail "length() form" "expected 'if (length(first))' in the version-extraction awk"
fi

# And prove it end to end, built exactly the way deploy-hosts.sh builds it:
# a double-quoted string containing the awk program.
printf 'git:abcdef123456\ngit:abcdef123456\n' > /tmp/dhavg.$$
prog="cat /tmp/dhavg.$$ | awk 'NR == 1 { first=\$0 } END { if (length(first)) print first }'"
got="$(bash -c "$prog" 2>&1 || true)"
rm -f /tmp/dhavg.$$
if [ "$got" = "git:abcdef123456" ]; then
  pass "the gate extracts a version through the double-quoted ssh wrapper"
else
  fail "end-to-end extraction" "got: $got"
fi

exit $FAILED
