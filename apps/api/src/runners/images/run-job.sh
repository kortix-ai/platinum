#!/bin/bash
# Runs ONE GitHub Actions job inside a runner sandbox, then exits.
#
# The controller starts this as a managed process and writes the runner's
# just-in-time config to its stdin (never argv or env: the config is a
# credential and would show in the process list). The runner registers,
# takes a single job, deregisters itself and exits; the controller sees the
# exit and deletes the sandbox.
#
# RUN_JOB_ROOT (empty in a VM) prefixes every absolute path, so the test
# (run-job.test.ts) can run this script under a temporary root with stubs.
set -euo pipefail
ROOT="${RUN_JOB_ROOT:-}"

JITCONFIG=
read -r JITCONFIG || true
[ -n "$JITCONFIG" ] || { echo "run-job: no JIT config on stdin" >&2; exit 2; }

cd "$ROOT/home/runner/actions-runner"

# /tmp on the VM's root disk. The guest mounts /tmp from a small loop-backed
# file, separate from the root disk; GitHub's runners keep /tmp on the root
# disk, and test suites that write worktrees or databases under /tmp fill the
# small one with tens of GB free on /. So a directory on the root disk is
# bind-mounted over /tmp, what was in /tmp copied in first. Only when /tmp is
# its own, smaller filesystem; never fatal.
tmp_on_root() {
  [ -z "$ROOT" ] || return 0
  command -v findmnt >/dev/null 2>&1 || return 0
  local tsrc rsrc tsize rsize dir=/var/ci-tmp
  tsrc="$(findmnt -no SOURCE /tmp 2>/dev/null)" || return 0
  rsrc="$(findmnt -no SOURCE / 2>/dev/null)" || return 0
  [ -n "$tsrc" ] && [ "$tsrc" != "$rsrc" ] || return 0
  tsize="$(df -P -B1 /tmp 2>/dev/null | awk 'NR==2{print $2}')"
  rsize="$(df -P -B1 / 2>/dev/null | awk 'NR==2{print $2}')"
  [ -n "$tsize" ] && [ -n "$rsize" ] && [ "$tsize" -lt "$rsize" ] || return 0
  mkdir -p "$dir" || return 1
  cp -a /tmp/. "$dir/" 2>/dev/null || true
  chmod 1777 "$dir" || return 1
  mount --bind "$dir" /tmp || return 1
  echo "run-job: /tmp now on the root disk" >&2
}
tmp_on_root || echo "run-job: warn: /tmp left on its own filesystem" >&2

# Jobs with `services:` and any `docker` step need the daemon. Started here
# but not waited for: the runner starts alongside it, and the job-started
# hook below holds the job's first step until the daemon answers.
READY_DIR="$ROOT/run/ci-docker"
rm -rf "$READY_DIR"
mkdir -p "$READY_DIR"
chmod 0755 "$READY_DIR"
DOCKERD_PID=
if ! docker info >/dev/null 2>&1; then
  dockerd >"$ROOT/var/log/dockerd.log" 2>&1 &
  DOCKERD_PID=$!
fi

# `sudo -u runner` drops this process's environment; the runner reads extra
# variables from its .env. The image's baseline first, then anything already
# there, so that wins.
{ cat "$ROOT/opt/ci/runner-base.env" 2>/dev/null || true; cat .env 2>/dev/null || true; } > .env.new
mv .env.new .env

# ACTIONS_RUNNER_HOOK_JOB_STARTED: waits (bounded) for the daemon started
# above, then runs the hook it replaced. Only for a daemon started here.
docker_hook() {
  local hook="$READY_DIR/job-started.sh" prev
  prev="$(sed -n 's/^ACTIONS_RUNNER_HOOK_JOB_STARTED=//p' .env | tail -n 1)"
  cat > "$hook" <<HOOK || return 1
#!/bin/bash
# dockerd starts alongside the runner: up to 60 s for it before the first step. Never fails the job.
for _ in \$(seq 600); do [ -e '$READY_DIR/ready' ] && break; sleep 0.1; done
[ -e '$READY_DIR/ready' ] || echo "Docker: the daemon is not answering yet; steps that use it may fail"
prev='$prev'
if [ -n "\$prev" ] && [ -f "\$prev" ]; then exec bash "\$prev"; fi
exit 0
HOOK
  chmod 0755 "$hook"
  { grep -v '^ACTIONS_RUNNER_HOOK_JOB_STARTED=' .env || true; } > .env.hook && mv -f .env.hook .env
  printf 'ACTIONS_RUNNER_HOOK_JOB_STARTED=%s\n' "$hook" >> .env
}
if [ -n "$DOCKERD_PID" ]; then
  docker_hook || echo "run-job: warn: docker wait hook not installed; a step may run before dockerd answers" >&2
fi
if [ -z "$ROOT" ]; then chown runner:runner .env; fi
chmod 0600 .env

# In the background, where bash would ignore SIGINT and SIGQUIT for it (and
# every step would inherit that) unless reset.
( trap - INT QUIT; exec sudo -u runner -H ./run.sh --jitconfig "$JITCONFIG" ) &
RUNNER_PID=$!
unset JITCONFIG

# A daemon that never answers means no job here: the runner is stopped
# before it can finish one, so the job waits for another VM.
for _ in $(seq 600); do docker info >/dev/null 2>&1 && break; sleep 0.1; done
if ! docker info >/dev/null 2>&1; then
  echo "run-job: dockerd did not come up" >&2
  tail -n 40 "$ROOT/var/log/dockerd.log" >&2 || true
  pkill -TERM -P "$RUNNER_PID" 2>/dev/null || true
  kill -TERM "$RUNNER_PID" 2>/dev/null || true
  if [ -z "$ROOT" ]; then pkill -TERM -x Runner.Listener 2>/dev/null || true; fi
  wait "$RUNNER_PID" 2>/dev/null || true
  exit 3
fi
touch "$READY_DIR/ready"

rc=0
wait "$RUNNER_PID" || rc=$?
exit "$rc"
