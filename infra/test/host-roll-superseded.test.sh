#!/usr/bin/env bash
# A stale push roll must never downgrade the fleet: when a newer commit on main
# matches deploy-hosts.yml's on.push.paths, its own roll deploys it and the older
# run skips. Driven against a throwaway git repo and a small workflow; then the
# real workflow's wiring and path list are checked.
set -eu
HERE="$(cd "$(dirname "$0")" && pwd)"
SCRIPT="$HERE/../scripts/host-roll-superseded.sh"
WF="$HERE/../../.github/workflows/deploy-hosts.yml"
FAILED=0
pass() { echo "  ok   $1"; }
fail() { echo "  FAIL $1"; echo "     $2"; FAILED=1; }

R=$(mktemp -d); trap 'rm -rf "$R"' EXIT
cd "$R"
git init -q -b main . && git config user.email t@t && git config user.name t
mkdir -p .github/workflows
cat > .github/workflows/roll.yml <<'YML'
on:
  push:
    branches: [main]
    paths:
      - 'hosts/**'
      # a comment line inside the list
      - 'apps/edge/**'
      - infra/deploy-hosts.sh   # an inline comment
  workflow_dispatch:
YML
git add -A && git commit -qm wf
c() { mkdir -p "$(dirname "$1")"; echo "$RANDOM" >> "$1"; git add -A; git commit -qm "$1"; git rev-parse HEAD; }
A=$(c hosts/agent.go)          # host change A
B=$(c apps/api/x.ts)           # CP-only change after A
C=$(c hosts/agent.go)          # host change C
D=$(c infra/deploy-hosts.sh)   # infra-only trigger path: still supersedes C
E=$(c docs/readme.md)          # docs-only, newest overall
W=.github/workflows/roll.yml

check() { # name sha want-exit want-out
  set +e; out=$(bash "$SCRIPT" "$2" main "$W" 2>/dev/null); rc=$?; set -e
  if [ "$rc" = "$3" ] && [ "$out" = "$4" ]; then pass "$1"; else fail "$1" "exit=$rc out='$out' (want $3 '$4')"; fi
}

echo "── trigger paths come from the workflow (quotes, /**, comments stripped)"
got=$(bash "$SCRIPT" --paths "$W" | tr '\n' ' ')
[ "$got" = "hosts apps/edge infra/deploy-hosts.sh " ] && pass "paths: $got" || fail "paths" "got '$got'"
echo "── a stale roll is superseded by the newest trigger-path commit"
check "A is superseded by D" "$A" 0 "$D"
check "C is superseded by an infra-only trigger commit D" "$C" 0 "$D"
echo "── the newest trigger-path commit rolls"
check "D is not superseded (later commits touch no trigger path)" "$D" 1 ""
check "a short sha resolves the same way" "${D:0:9}" 1 ""
echo "── a commit main does not contain is never 'superseded'"
git checkout -qb side "$A"; S=$(c hosts/side.go); git checkout -q main
check "a side-branch commit is not superseded" "$S" 1 ""
echo "── usage, unknown commits, a workflow with no paths"
set +e
bash "$SCRIPT" "$A" main >/dev/null 2>&1; [ $? = 2 ] && pass "missing workflow argument is a usage error" || fail "usage" "not exit 2"
bash "$SCRIPT" deadbeefdeadbeef main "$W" >/dev/null 2>&1; [ $? = 2 ] && pass "an unknown sha is an error, not a skip" || fail "unknown sha" "not exit 2"
printf 'on:\n  workflow_dispatch:\n' > none.yml
bash "$SCRIPT" "$A" main none.yml >/dev/null 2>&1; [ $? = 2 ] && pass "no on.push.paths is an error, not a skip" || fail "no paths" "not exit 2"
set -e

echo "── deploy-hosts.yml wires it in front of the roll"
grep -q 'needs: \[tests, freshness\]' "$WF" && pass "roll needs freshness" || fail "needs" "roll must depend on the freshness job"
grep -q "needs.freshness.outputs.superseded_by == ''" "$WF" && pass "a superseded run does not roll" || fail "if" "roll's if must check superseded_by"
grep -q 'host-roll-superseded.sh "$GITHUB_SHA" origin/main .github/workflows/deploy-hosts.yml' "$WF" \
  && pass "the check reads deploy-hosts.yml's own trigger paths" || fail "call" "freshness must pass the workflow file"
real=$(bash "$SCRIPT" --paths "$WF")
items=$(awk '/^  push:/{p=1} p&&/^    paths:/{q=1;next} q&&/^      - /{n++} q&&/^    [a-z]/{exit} END{print n+0}' "$WF")
[ "$(printf '%s\n' "$real" | grep -c .)" = "$items" ] && pass "every on.push.paths entry is read ($items)" || fail "count" "read $(printf '%s\n' "$real" | grep -c .) of $items"
printf '%s\n' "$real" | grep -q '#' && fail "comments" "a comment leaked into the paths" || pass "no comment leaks into a path"
for want in hosts apps/edge infra/deploy-hosts.sh .github/workflows/deploy-hosts.yml; do
  printf '%s\n' "$real" | grep -qx "$want" || fail "path $want" "missing from the extracted list"
done

exit $FAILED
