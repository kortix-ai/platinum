#!/bin/bash
# /opt/ci/bin/wait-warm-images [timeout_s]  (default 120)
#
# For a step that needs the warm template's Docker images at once: run-job.sh
# loads them in the background (ci_warm_images) and keeps
# /run/ci/warm-images.loading while it does. Returns at once when
# nothing is loading; otherwise waits for /run/ci/warm-images.done, up to
# the timeout. Always exits 0, with one line saying what happened: after a
# timeout the step pulls whatever is not loaded yet, as without a warm template.
# RUN_JOB_ROOT (empty in a VM) prefixes the paths, as in run-job.sh, for tests.
run="${RUN_JOB_ROOT:-}/run/ci"
timeout="${1:-120}"
[[ "$timeout" =~ ^[0-9]+$ ]] || timeout=120
start=$SECONDS
if [ ! -e "$run/warm-images.loading" ]; then
  if [ -s "$run/warm-images.done" ]; then
    echo "wait-warm-images: already loaded ($(head -n 1 "$run/warm-images.done")), waited 0 s"
  else
    echo "wait-warm-images: no warm template images loading, waited 0 s"
  fi
  exit 0
fi
while [ ! -s "$run/warm-images.done" ] && [ $((SECONDS - start)) -lt "$timeout" ]; do sleep 0.2; done
if [ -s "$run/warm-images.done" ]; then
  echo "wait-warm-images: $(head -n 1 "$run/warm-images.done"), waited $((SECONDS - start)) s"
else
  echo "wait-warm-images: still loading after ${timeout} s; a step pulls what is missing, waited $((SECONDS - start)) s"
fi
exit 0
