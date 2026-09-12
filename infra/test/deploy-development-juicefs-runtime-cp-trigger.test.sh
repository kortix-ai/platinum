#!/usr/bin/env bash
set -euo pipefail

root=$(cd "$(dirname "$0")/../.." && pwd)
workflow="$root/.github/workflows/deploy-development-juicefs-runtime-cp.yml"

grep -Fq 'gh workflow run deploy-cp.yml --ref main' "$workflow"
grep -Fqx '  contents: read' "$workflow"

# Parse the event's own narrow branch/path clauses, then exercise the routing
# decision with a real matching runtime patch and two counterexamples.
branches=$(awk '/^    branches: \[/{gsub(/[][]/, ""); sub(/^    branches: /, ""); print; exit}' "$workflow")
paths=$(awk '
  /^    paths:$/ { in_paths=1; next }
  in_paths && /^      - / { line=$0; sub(/^      - /, "", line); gsub(/\047/, "", line); print line; next }
  in_paths { exit }
' "$workflow")
[ "$branches" = main ] || { echo 'runtime CP route must target only main' >&2; exit 1; }
[ -n "$paths" ] || { echo 'runtime CP route has no path trigger' >&2; exit 1; }

matches() {
  local branch=$1 file=$2 pattern
  [ "$branch" = "$branches" ] || return 1
  while IFS= read -r pattern; do [[ "$file" == $pattern ]] && return 0; done <<< "$paths"
  return 1
}

matches main infra/juicefs-runtime/patches/0001-platinum-checkpoint-control.patch
! matches staging infra/juicefs-runtime/patches/0001-platinum-checkpoint-control.patch
! matches main apps/api/src/server.ts

# Exercise the workflow's exact parser/diff block in a disposable Git repo,
# rather than reimplementing its canonical-trigger suppression in this test.
block=$(awk '
  /Skip when the canonical push trigger already covers this commit/ { wanted=1; next }
  wanted && /^        run: \|$/ { body=1; next }
  body && /^      - name:/ { exit }
  body { sub(/^          /, ""); print }
' "$workflow")
[ -n "$block" ] || { echo 'could not extract canonical-trigger suppression block' >&2; exit 1; }

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
repo="$tmp/repo"
mkdir -p "$repo/.github/workflows"
cp "$root/.github/workflows/deploy-cp.yml" "$repo/.github/workflows/deploy-cp.yml"
git -C "$repo" init -q
git -C "$repo" config user.email fixture@example.test
git -C "$repo" config user.name fixture
git -C "$repo" add .
git -C "$repo" commit -qm base
base=$(git -C "$repo" rev-parse HEAD)

run_block() {
  local before=$1 after=$2 expected=$3 out="$tmp/output"
  : > "$out"
  (cd "$repo" && BEFORE="$before" GITHUB_SHA="$after" GITHUB_OUTPUT="$out" bash -c "$block")
  grep -Fqx "dispatch=$expected" "$out"
}

mkdir -p "$repo/infra/juicefs-runtime"
touch "$repo/infra/juicefs-runtime/runtime.lock"
git -C "$repo" add . && git -C "$repo" commit -qm runtime
runtime=$(git -C "$repo" rev-parse HEAD)
run_block "$base" "$runtime" true

mkdir -p "$repo/apps/api/src"
touch "$repo/apps/api/src/server.ts" "$repo/infra/juicefs-runtime/patches.lock"
git -C "$repo" add . && git -C "$repo" commit -qm canonical-and-runtime
mixed=$(git -C "$repo" rev-parse HEAD)
run_block "$runtime" "$mixed" false

mkdir -p "$repo/docs"
touch "$repo/docs/note.md"
git -C "$repo" add . && git -C "$repo" commit -qm unrelated
unrelated=$(git -C "$repo" rev-parse HEAD)
run_block "$mixed" "$unrelated" true

echo 'deploy-development-juicefs-runtime-cp-trigger: passed'
