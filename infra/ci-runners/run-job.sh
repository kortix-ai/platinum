#!/bin/bash
# Runs ONE GitHub Actions job inside a runner sandbox, then exits.
#
# The controller starts this as a managed process with the runner's JIT config
# on stdin (never argv or env, so it is not visible in the process list). The
# runner registers, takes a single job, deregisters itself and exits; the
# controller sees the exit and deletes the sandbox.
set -euo pipefail

read -r JITCONFIG
[ -n "$JITCONFIG" ] || { echo "run-job: no JIT config on stdin" >&2; exit 2; }

# Jobs with `services:` (Postgres) and any `docker` step need the daemon.
if ! docker info >/dev/null 2>&1; then
  dockerd >/var/log/dockerd.log 2>&1 &
  for _ in $(seq 120); do docker info >/dev/null 2>&1 && break; sleep 0.5; done
  docker info >/dev/null 2>&1 || { echo "run-job: dockerd did not come up" >&2; tail -n 40 /var/log/dockerd.log >&2; exit 3; }
fi

cd /home/runner/actions-runner
exec sudo -u runner -H ./run.sh --jitconfig "$JITCONFIG"
