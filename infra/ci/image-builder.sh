#!/usr/bin/env bash
# images.yml: which builder builds the control-plane images, and where their
# layer cache comes from and goes. Writes driver, from_api, to_api, from_web and
# to_web to $GITHUB_OUTPUT (empty from/to: no cache import/export).
#
# Inputs (env): EVENT (github.event_name), REF (github.ref), DEFAULT_BRANCH
# (the repository's default branch), PT_STICKY_DISK (set by a Platinum runner
# whose VM has a sticky disk mounted).
#
# On a Platinum runner with a sticky disk, Docker's data root is on the disk:
# the build runs in dockerd's own BuildKit (driver docker), whose cache is in
# that data root, so the layers and the Go build cache mounts the disk's
# version holds are local, and the image lands in the daemon's (containerd)
# image store with no tarball to load for the smoke test. Every job's disk is a
# fork of the version the default branch's last kept job left
# (apps/api/src/runners/sticky.ts), but only a job the sweep can keep (a
# trusted event on the default branch) writes the next version:
#
#   kept      the disk is the whole cache: the GitHub Actions cache is neither
#             imported nor exported.
#   any other (a pull request, a push to another branch): its fork is thrown
#             away when the job ends, so on its own a pull request would start
#             every revision from the default branch's layers and rebuild what
#             it changed each time. It imports and exports the GitHub Actions
#             cache as well. That cache is scoped by ref, so a pull request's
#             revisions read what its earlier ones wrote, and nothing a pull
#             request writes reaches the default branch, which never imports it
#             here.
#
# Anywhere else (no sticky disk, Docker's data root not on it, or no containerd
# image store, which the docker driver needs for any cache other than inline):
# a docker-container builder and the GitHub Actions cache, imported and
# exported.
set -euo pipefail

out="${GITHUB_OUTPUT:?GITHUB_OUTPUT is not set}"
root="$(docker info -f '{{.DockerRootDir}}' 2>/dev/null || true)"
store="$(docker info -f '{{range .DriverStatus}}{{index . 1}} {{end}}' 2>/dev/null || true)"

# The events apps/api/src/runners/sticky.ts (TRUSTED_EVENTS) lets write the disk.
kept=false
case "${EVENT:-}" in
  push|schedule|workflow_dispatch|merge_group|repository_dispatch|release)
    if [ -n "${DEFAULT_BRANCH:-}" ] && [ "${REF:-}" = "refs/heads/${DEFAULT_BRANCH}" ]; then kept=true; fi ;;
esac

gha() {
  # A runner may point ACTIONS_RESULTS_URL at its host cache. If that host
  # rejects the runtime token, BuildKit silently loses both cross-job caches
  # (ignore-error keeps image publication independent of cache availability).
  # Use GitHub's v2 endpoint for these layers across all runner hosts.
  local backend='type=gha,version=2,url_v2=https://results-receiver.actions.githubusercontent.com/'
  for s in api web; do
    echo "from_$s=${backend},scope=platinum-$s"
    echo "to_$s=${backend},scope=platinum-$s,mode=max,ignore-error=true"
  done >> "$out"
}

if [ -n "${PT_STICKY_DISK:-}" ] && [[ "$root" == "$PT_STICKY_DISK"/* ]] && [[ "$store" == *io.containerd.snapshotter* ]]; then
  echo "driver=docker" >> "$out"
  if [ "$kept" = true ]; then
    for s in api web; do echo "from_$s=" >> "$out"; echo "to_$s=" >> "$out"; done
    echo "Docker's data root is on the runner's sticky disk ($root): building in dockerd, cache on the disk (this job's copy can become the disk's next version)"
  else
    gha
    echo "Docker's data root is on the runner's sticky disk ($root): building in dockerd from the default branch's layers, plus the GitHub Actions cache (this job's copy is discarded, so the cache is what carries its layers to the next revision)"
  fi
else
  echo "driver=docker-container" >> "$out"
  gha
  echo "docker-container builder, GitHub Actions cache"
fi
