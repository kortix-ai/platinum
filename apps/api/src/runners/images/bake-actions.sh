#!/bin/bash
# Runners: bakes action archives into the image at build time (the full
# story is at ACTION_ARCHIVES in recipe.ts; this file ships in the spec).
#   bake-actions.sh DIR owner/repo@<40-hex commit>...
# Seeds are commits, never tags, so one recipe always bakes the same bytes.
# The archives are an optimisation: a seed that does not download is a
# warning, and the build goes on (exit 0) even when none did. All downloads
# share one time budget (CI_BAKE_BUDGET_S, default 300 s), so GitHub dropping
# packets costs the build minutes, not the host's 45-min build ceiling; the
# seeds left when it is spent are skipped.
set -uo pipefail
# Byte ranges in the patterns below ([0-9a-f] must not take A-F).
export LC_ALL=C
dir="${1:?usage: bake-actions.sh DIR owner/repo@sha...}"
shift
codeload="${CI_BAKE_CODELOAD:-https://codeload.github.com}"
budget="${CI_BAKE_BUDGET_S:-300}"
[[ "$budget" =~ ^[1-9][0-9]{0,4}$ ]] || budget=300
deadline=$((SECONDS + budget))
mkdir -p "$dir" || exit 1
tmp="$(mktemp -d)" || exit 1
trap 'rm -rf "$tmp"' EXIT
n=0 bytes=0 failed=0
for seed in "$@"; do
  repo="${seed%@*}" sha="${seed#*@}"
  if ! [[ "$seed" == *@* && "$repo" =~ ^[A-Za-z0-9-]{1,39}/[A-Za-z0-9._-]{1,100}$ && "$sha" =~ ^[0-9a-f]{40}$ ]]; then
    echo "bake-actions: warn: not owner/repo@<commit sha>: $seed"; failed=$((failed + 1)); continue
  fi
  rel="${repo/\//_}/$sha.tar.gz"
  # Already there (a seed listed twice, or a rerun): it counts as stored.
  if [ -f "$dir/$rel" ]; then n=$((n + 1)); echo "bake-actions: $seed (already stored)"; continue; fi
  left=$((deadline - SECONDS))
  if [ "$left" -le 0 ]; then
    echo "bake-actions: warn: $seed skipped: the ${budget}s download budget is spent"; failed=$((failed + 1)); continue
  fi
  [ "$left" -gt 120 ] && left=120
  # Each try and the retries together stay within what is left of the budget.
  # wc pads its count on BSD/macOS, so the counts go through $(( )).
  if curl -fsSL --connect-timeout 10 --retry 3 --max-time "$left" --retry-max-time "$left" -o "$tmp/a.tar.gz" "$codeload/$repo/tar.gz/$sha" \
    && gzip -t "$tmp/a.tar.gz" 2>/dev/null \
    && tops="$(tar -tzf "$tmp/a.tar.gz" 2>/dev/null | cut -d/ -f1 | sort -u | wc -l)" \
    && [ "$((tops))" -eq 1 ]; then
    if mkdir -p "$dir/${rel%/*}" && mv -f "$tmp/a.tar.gz" "$dir/$rel"; then
      size="$(wc -c <"$dir/$rel")"
      n=$((n + 1)) bytes=$((bytes + size))
      echo "bake-actions: $seed ($((size / 1024)) KiB)"
    else
      echo "bake-actions: warn: $seed not stored"; failed=$((failed + 1))
    fi
  else
    echo "bake-actions: warn: $seed did not download as an action archive"; failed=$((failed + 1))
  fi
  rm -f "$tmp/a.tar.gz"
done
chmod -R a+rX "$dir"
echo "bake-actions: $n archive(s), $((bytes / 1024)) KiB in $dir; $failed seed(s) skipped"
exit 0
