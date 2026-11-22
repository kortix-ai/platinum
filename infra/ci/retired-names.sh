#!/usr/bin/env bash
# The CI-runner product folded into Platinum as Runners keeps its old name out
# of this repository. This never fails a build: it leaves a warning on the PR
# for each line it ADDS (or new path) that carries the name, so whoever wrote
# it can say what the thing is instead. Spelled as a pattern so this file does
# not match itself.
#
#   bash infra/ci/retired-names.sh origin/main    warn on what this branch adds against origin/main
#   bash infra/ci/retired-names.sh                list every file that still carries it
#
# Files that must keep it, and why:
#   - two applied migrations (append-only; editing one fails the immutability check)
#   - apps/api/src/runners/labels.ts and its test: the old runs-on label prefix,
#     accepted until every workflow says platinum-*
#   - apps/api/src/data/disposableEmailDomains.ts: a third-party domain, not ours
set -uo pipefail
cd "$(git rev-parse --show-toplevel)"

PATTERN='vul[c]an'
HINT='say what the thing is instead, e.g. "the CI runners" or "the CI-runner org" (infra/ci/retired-names.sh)'

if [ $# -eq 0 ]; then
  git grep -ilE "$PATTERN" -- . || true
  exit 0
fi

base=$1
# Added lines, by file and line: the "+" lines of the diff against the base.
git diff --unified=0 --no-color "$base" HEAD -- . | awk -v pat="$PATTERN" '
  /^\+\+\+ b\// { file = substr($0, 7); next }
  /^@@/ { split($3, a, ","); line = substr(a[1], 2) + 0; next }
  /^\+/ { if (tolower($0) ~ pat) printf "%s:%d\n", file, line; line++; next }
' | while IFS=: read -r f l; do
  echo "::warning file=$f,line=$l::the retired runner product's name: $HINT"
done
# New or renamed paths that carry it.
git diff --name-only --diff-filter=AR "$base" HEAD -- . | grep -iE "$PATTERN" | while read -r f; do
  echo "::warning file=$f::the retired runner product's name is in this path: $HINT"
done
exit 0
