#!/bin/bash
# Runners: bakes the most used actions into the image, at build time.
#
#   bake-actions.sh DIR owner/repo@ref...
#
# Every job's "Set up job" resolves each action to a commit and downloads its
# archive from GitHub, one after the other, before the first step can run.
# The runner first looks in ACTIONS_RUNNER_ACTION_ARCHIVE_CACHE for
# <owner>_<repo>/<sha>.tar.gz and copies it from there when it exists (as on
# GitHub's own images), so each ref here is resolved to its commit now and
# that commit's archive is stored under DIR. A job that uses the same commit
# skips the download; any other commit is downloaded as before. Archives are
# keyed by commit, so a moved tag only costs the download, never a wrong
# action.
#
# Each archive is checked (gzip, one top-level directory, as the runner
# requires) before it is stored. A ref that does not resolve or download is
# a warning; the build fails only when nothing at all was stored.
# Env (tests): CI_BAKE_GIT_BASE (https://github.com), CI_BAKE_CODELOAD
# (https://codeload.github.com).
set -uo pipefail
dir="${1:?usage: bake-actions.sh DIR owner/repo@ref...}"
shift
git_base="${CI_BAKE_GIT_BASE:-https://github.com}"
codeload="${CI_BAKE_CODELOAD:-https://codeload.github.com}"
mkdir -p "$dir" || exit 1
tmp="$(mktemp -d)" || exit 1
trap 'rm -rf "$tmp"' EXIT
n=0 bytes=0
for seed in "$@"; do
  repo="${seed%@*}" ref="${seed#*@}"
  if ! [[ "$seed" == *@* && "$repo" =~ ^[A-Za-z0-9-]{1,39}/[A-Za-z0-9._-]{1,100}$ && "$ref" =~ ^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$ ]]; then
    echo "bake-actions: warn: not owner/repo@ref: $seed"; continue
  fi
  # The commit a tag points at (an annotated tag's peeled line wins), else a branch's.
  sha="$(git ls-remote "$git_base/$repo" "refs/tags/$ref" "refs/tags/$ref^{}" "refs/heads/$ref" 2>/dev/null \
    | awk '$2 ~ /\^\{\}$/ { p = $1 } $2 !~ /\^\{\}$/ && $2 ~ /^refs\/tags\// { t = $1 } $2 ~ /^refs\/heads\// { b = $1 }
           END { print (p != "" ? p : (t != "" ? t : b)) }')"
  if ! [[ "$sha" =~ ^[0-9a-f]{40}$ ]]; then echo "bake-actions: warn: $seed did not resolve"; continue; fi
  rel="${repo/\//_}/$sha.tar.gz"
  [ -f "$dir/$rel" ] && { echo "bake-actions: $seed = $sha (already stored)"; continue; }
  if curl -fsSL --retry 3 --max-time 120 -o "$tmp/a.tar.gz" "$codeload/$repo/tar.gz/$sha" \
    && gzip -t "$tmp/a.tar.gz" 2>/dev/null \
    && [ "$(tar -tzf "$tmp/a.tar.gz" 2>/dev/null | cut -d/ -f1 | sort -u | wc -l)" = 1 ]; then
    mkdir -p "$dir/${rel%/*}" && mv -f "$tmp/a.tar.gz" "$dir/$rel" || { echo "bake-actions: warn: $seed not stored"; continue; }
    size="$(stat -c %s "$dir/$rel")"
    n=$((n + 1)) bytes=$((bytes + size))
    echo "bake-actions: $seed = $sha ($((size / 1024)) KiB)"
  else
    echo "bake-actions: warn: $seed ($sha) did not download as an action archive"
  fi
  rm -f "$tmp/a.tar.gz"
done
chmod -R a+rX "$dir"
echo "bake-actions: $n archive(s), $((bytes / 1024)) KiB in $dir"
[ "$n" -gt 0 ] || [ "$#" -eq 0 ]
