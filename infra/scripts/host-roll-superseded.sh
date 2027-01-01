#!/usr/bin/env bash
# Is a push-triggered host roll of SHA superseded by a newer commit on REF that
# also matches the workflow's on.push.paths? Exit 0 (and print that commit) when
# it is, 1 when it is not, 2 on a usage or git error.
#
# deploy-hosts.yml never cancels an in-flight roll (cancel-in-progress: false),
# and a run that queued behind one can still start AFTER a newer run has rolled
# the fleet. On 2026-10-29 the run for 531316dbd, queued since 23:35, rolled all
# three Development hosts back from cad2f5193 at 00:11 and undid two merged host
# changes (#2156 rate limits, #2157 memory_saved). The newer commit's own run
# deploys it, so the stale one must not run at all.
#
# The paths are read from the workflow itself, so the check can never drift from
# the trigger: a newer commit that touches only infra/deploy-hosts.sh supersedes
# an older hosts/ change just as a newer hosts/ change does.
#
#   host-roll-superseded.sh <sha> <ref> <workflow.yml>
#   host-roll-superseded.sh --paths <workflow.yml>      (print the trigger paths)
set -euo pipefail

# on.push.paths, one per line: quotes, trailing comments and a trailing /**
# removed (git log takes a directory as the whole subtree).
push_paths() {
  awk '
    /^on:/ { on=1; next }
    on && /^  push:/ { push=1; next }
    push && /^    paths:/ { paths=1; next }
    paths && /^      - / {
      line=$0; sub(/^      - /, "", line); sub(/[ \t]+#.*$/, "", line)
      gsub(/["\047]/, "", line); sub(/\/\*\*$/, "", line); print line; next
    }
    paths && /^      #/ { next }
    paths && !/^      / { exit }
  ' "$1"
}

if [ "${1:-}" = "--paths" ]; then
  [ -r "${2:-}" ] || { echo "usage: $0 --paths <workflow.yml>" >&2; exit 2; }
  push_paths "$2"; exit 0
fi
[ "$#" -eq 3 ] || { echo "usage: $0 <sha> <ref> <workflow.yml>" >&2; exit 2; }
sha=$1 ref=$2 wf=$3
[ -r "$wf" ] || { echo "no workflow at $wf" >&2; exit 2; }
paths=()
while IFS= read -r p; do [ -n "$p" ] && paths+=("$p"); done < <(push_paths "$wf")
[ "${#paths[@]}" -gt 0 ] || { echo "no on.push.paths in $wf" >&2; exit 2; }
full=$(git rev-parse --verify --quiet "$sha^{commit}") || { echo "unknown commit $sha" >&2; exit 2; }
newest=$(git log -1 --format=%H "$ref" -- "${paths[@]}") || exit 2
if [ -n "$newest" ] && [ "$newest" != "$full" ] && git merge-base --is-ancestor "$full" "$newest"; then
  echo "$newest"
  exit 0
fi
exit 1
