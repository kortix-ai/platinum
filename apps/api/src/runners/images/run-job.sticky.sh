# Runners: sticky disk wiring for run-job.sh, sourced before dockerd starts.
# Nothing here may fail the job: with no disk, or when a step fails, Docker
# runs on the VM's own disk exactly as without sticky disks.
#
#   . /opt/ci/run-job.sticky.sh
#   ci_sticky_setup && DOCKERD_ARGS=(--data-root "$CI_STICKY_DATA_ROOT")
#   ... dockerd up ...
#   ci_sticky_baseline
#   ... the job ...
#   ci_sticky_finish "$rc" "$dockerd_pid"
#
# When the repository has a sticky disk, the control plane mounts this VM's
# own fork of it (a Platinum volume, runners/sticky.ts leaseFor) at
# /mnt/sticky before first boot. Docker's data root goes there, so images,
# layers and BuildKit's cache (dockerd's own, and the state of the builders
# docker/setup-buildx-action makes, docker-buildx-shim.sh) outlive the VM.
# After the job, finish trims the cache, stops Docker so the filesystem is
# quiescent, writes the clean-stop marker (/mnt/sticky/.clean-stop, the same
# JSON as .ci/sticky.json) and commits (pt-vol commit). The control plane's
# sweep (runners/sticky.ts settleSticky) then keeps this copy as the
# repository's next version if the job succeeded, else drops it; a copy
# without .clean-stop was not stopped cleanly and is never worth keeping.
# A disk the job filled is reset (an empty Docker cache) before the commit,
# since every job forked from the full one would fail the same way.
#
# Two kinds of job skip all of that, since the sweep would throw their copy
# away anyway: one that never used Docker (nothing on the disk changed that is
# worth a version) and one the sweep never promotes: a pull request (from a
# fork or not), or any job not on the default branch. Their marker says so and
# nothing is committed. Skipping can only lose a cache, never poison one; the
# sweep still decides what is promoted, on its own records.
#
# RUN_JOB_ROOT prefixes every absolute path (empty in a VM; the local test
# runs this under a temporary root with stub commands).

CI_STICKY_MOUNT="${CI_STICKY_MOUNT:-/mnt/sticky}"
CI_STICKY_DATA_ROOT=""
CI_STICKY_WATCH_PID=""
CI_STICKY_FULL_FLAG=""
# Taken once Docker is up, before the job: what "never used Docker" is measured against.
CI_STICKY_T0=""
CI_STICKY_STAMP=""
# Set when setup emptied a disk too full to build in: that copy is worth
# committing (it heals the disk) whether or not the job used Docker.
CI_STICKY_RESET_AT_START=""
# The clean-stop marker, at the disk's root: only a copy whose Docker was
# stopped cleanly after the job carries it.
CI_STICKY_CLEAN=".clean-stop"
# Where the job's JOB_STARTED hook writes what kind of job it is.
CI_STICKY_JOB_DIR="/var/lib/ci/sticky"
# A disk is never kept fuller than TRIM percent, and a job never starts on
# one fuller than RESET percent; one that reached FULL percent during the job
# is kept reset. A disk the jobs filled heals itself instead of failing every
# job that forks it.
CI_STICKY_TRIM_PCT="${CI_STICKY_TRIM_PCT:-50}"
CI_STICKY_RESET_PCT="${CI_STICKY_RESET_PCT:-70}"
CI_STICKY_FULL_PCT="${CI_STICKY_FULL_PCT:-95}"
CI_STICKY_WATCH_S="${CI_STICKY_WATCH_S:-2}"
# Under the data root: setup-buildx-action builders' BuildKit state.
CI_STICKY_BUILDKIT_DIR="ci-buildkit"

# "<size> <used>" in bytes for the filesystem at $1, or nothing.
ci_sticky_df() {
  local line
  line="$(df -B1 --output=size,used "$1" 2>/dev/null | tail -n 1)"
  # shellcheck disable=SC2086
  set -- $line
  [[ "${1:-}" =~ ^[0-9]+$ && "${2:-}" =~ ^[0-9]+$ && "$1" -gt 0 ]] && echo "$1 $2"
}

# The used percentage of the filesystem at $1, or nothing.
ci_sticky_pct() {
  local d
  d="$(ci_sticky_df "$1")" || return 1
  # shellcheck disable=SC2086
  set -- $d
  echo "$(($2 * 100 / $1))"
}

# Waits until pid $1 is gone, up to $2 half-seconds. False if it is still there.
ci_sticky_wait_gone() {
  for _ in $(seq "$2"); do kill -0 "$1" 2>/dev/null || return 0; sleep 0.5; done
  ! kill -0 "$1" 2>/dev/null
}

# In the background for the job: writes $2 once the filesystem at $1 is
# FULL percent full. A build that ran out of space has often cleaned up by
# the time the job ends, so the end alone cannot tell.
ci_sticky_watch() {
  local pct parent="$$"
  while kill -0 "$parent" 2>/dev/null; do
    pct="$(ci_sticky_pct "$1")" || pct=0
    if [ "$pct" -ge "$CI_STICKY_FULL_PCT" ]; then echo "$pct" > "$2"; return 0; fi
    sleep "$CI_STICKY_WATCH_S"
  done
}

ci_sticky_setup() {
  local root="${RUN_JOB_ROOT:-}"
  local mnt="$root$CI_STICKY_MOUNT" envf="$root/home/runner/actions-runner/.env"
  mountpoint -q "$mnt" 2>/dev/null || return 1
  # Docker's overlay snapshots need a block filesystem under them: overlayfs
  # refuses a FUSE or virtio-fs upper directory, so on a shared volume every
  # container would fail to start (seen on the rig: "failed to mount ...
  # overlay ... invalid argument"). Docker stays on the VM's disk then.
  local fstype
  fstype="$(findmnt -no FSTYPE "$mnt" 2>/dev/null | head -n 1)"
  case "$fstype" in
    fuse*|virtiofs|nfs*|9p|cifs|smb*)
      echo "run-job: warn: sticky disk is $fstype, which Docker cannot keep its data on; Docker on the VM disk" >&2
      return 1 ;;
  esac
  mkdir -p "$mnt/docker" "$mnt/.ci" || { echo "run-job: warn: sticky disk not writable; Docker on the VM disk" >&2; return 1; }
  # The sweep promotes a successful job's copy on its own records, without
  # reading this disk, so the run that left it vouches for it here: a Docker
  # state its run did not end cleanly (dockerd still writing when the volume
  # was saved, or the VM gone before finish) may be one no daemon can open.
  # Only a clean finish, or a skip (Docker untouched since the fork), counts.
  local dirty=""
  if [ -n "$(ls -A "$mnt/docker" 2>/dev/null)" ] && [ ! -f "$mnt/$CI_STICKY_CLEAN" ] \
    && ! grep -qE '"skipped":|"unused":true' "$mnt/.ci/sticky.json" 2>/dev/null; then
    dirty=1
  fi
  # The previous run's markers came along with the fork: this run earns its own.
  rm -f "$mnt/.ci/sticky.json" "$mnt/$CI_STICKY_CLEAN"
  # Too full to build in, or not left cleanly: this job starts with an empty
  # Docker cache, and its copy (trimmed below TRIM) replaces that one.
  local pct
  pct="$(ci_sticky_pct "$mnt")" || pct=0
  if [ -n "$dirty" ] || [ "$pct" -ge "$CI_STICKY_RESET_PCT" ]; then
    if [ -n "$dirty" ]; then
      echo "run-job: sticky disk's Docker data was not left cleanly; this job starts with an empty Docker cache" >&2
    else
      echo "run-job: sticky disk ${pct}% full; this job starts with an empty Docker cache" >&2
    fi
    # Gone before the job starts, however long tens of GiB of layers take:
    # a job building while they are deleted can run out of space.
    rm -rf -- "${mnt:?}/docker" "${mnt:?}/.ci/reset-docker"
    mkdir -p "$mnt/docker" || return 1
    CI_STICKY_RESET_AT_START=1
  fi
  CI_STICKY_DATA_ROOT="$mnt/docker"
  # BuildKit's state for docker/setup-buildx-action's builders (the runner's
  # docker-buildx shim binds it into each one, docker-buildx-shim.sh).
  # In the data root, so a reset empties it with the rest.
  mkdir -p "$CI_STICKY_DATA_ROOT/$CI_STICKY_BUILDKIT_DIR" 2>/dev/null || true
  if CI_STICKY_FULL_FLAG="$(mktemp "${TMPDIR:-/tmp}/ci-sticky-full.XXXXXX" 2>/dev/null)"; then
    ci_sticky_watch "$mnt" "$CI_STICKY_FULL_FLAG" </dev/null >/dev/null 2>&1 &
    CI_STICKY_WATCH_PID=$!
  else
    CI_STICKY_FULL_FLAG=""
  fi
  # A dockerd already running (an image whose init starts one) is on the
  # VM's disk: stop it so ours starts on the sticky disk. Never under a test
  # root, where a dockerd by that name would be the host's.
  if [ -z "$root" ] && docker info >/dev/null 2>&1 \
    && [ "$(docker info -f '{{.DockerRootDir}}' 2>/dev/null)" != "$CI_STICKY_DATA_ROOT" ]; then
    local pid
    pid="$(pidof dockerd 2>/dev/null || true)"
    if [ -n "$pid" ]; then
      # shellcheck disable=SC2086 # one or more pids, split on purpose
      kill -TERM $pid 2>/dev/null || true
      for p in $pid; do ci_sticky_wait_gone "$p" 40 || true; done
    fi
  fi
  ci_sticky_hook "$root" "$envf" || echo "run-job: warn: sticky disk job hook not installed; the commit is never skipped for policy" >&2
  # Steps (and actions/setup-docker-builder) find the disk by this.
  printf 'PT_STICKY_DISK=%s\n' "$CI_STICKY_MOUNT" >> "$envf"
  [ ! -d "$CI_STICKY_DATA_ROOT/$CI_STICKY_BUILDKIT_DIR" ] \
    || printf 'PT_STICKY_BUILDKIT=%s\n' "$CI_STICKY_MOUNT/docker/$CI_STICKY_BUILDKIT_DIR" >> "$envf"
  echo "run-job: sticky disk at $CI_STICKY_MOUNT; Docker data root $CI_STICKY_DATA_ROOT" >&2
  return 0
}

# The runner's ACTIONS_RUNNER_HOOK_JOB_STARTED runs with the job's GITHUB_*
# environment, which this script never sees: it writes what kind of job this
# is (event, ref, the pull request's head repository, the default branch) to
# $CI_STICKY_JOB_DIR/job for ci_sticky_finish, then runs the hook it
# replaced (the git warm cache's), if any. The job can rewrite that file (it
# runs as the runner, with sudo): all it can gain is a skipped commit.
ci_sticky_hook() {
  local root="$1" envf="$2" base="$1/opt/ci/runner-base.env" dir="$1$CI_STICKY_JOB_DIR" prev=""
  mkdir -p "$dir" || return 1
  rm -f -- "$dir/job"
  # The hook it replaces: the last one set, .env winning over the base.
  prev="$(cat "$base" "$envf" 2>/dev/null | sed -n 's/^ACTIONS_RUNNER_HOOK_JOB_STARTED=//p' | tail -n 1)"
  [ "$prev" != "$dir/job-started.sh" ] || prev=""
  cat > "$dir/job-started.sh" <<HOOK || return 1
#!/bin/bash
# Sticky disk: what kind of job this is, for run-job.sticky.sh after it. Never fails the job.
f='$dir/job'
hr="" hid="" rid="\${GITHUB_REPOSITORY_ID:-}" def=""
if [ -n "\${GITHUB_EVENT_PATH:-}" ] && [ -f "\$GITHUB_EVENT_PATH" ] && command -v jq >/dev/null 2>&1; then
  hr="\$(jq -r '.pull_request.head.repo.full_name // empty' "\$GITHUB_EVENT_PATH" 2>/dev/null | head -n 1)" || hr=""
  hid="\$(jq -r '.pull_request.head.repo.id // empty' "\$GITHUB_EVENT_PATH" 2>/dev/null | head -n 1)" || hid=""
  rid="\$(jq -r '.repository.id // empty' "\$GITHUB_EVENT_PATH" 2>/dev/null | head -n 1)" || rid=""
  [ -n "\$rid" ] || rid="\${GITHUB_REPOSITORY_ID:-}"
  def="\$(jq -r '.repository.default_branch // empty' "\$GITHUB_EVENT_PATH" 2>/dev/null | head -n 1)" || def=""
fi
{
  printf 'event=%s\n' "\${GITHUB_EVENT_NAME:-}"
  printf 'repo=%s\n' "\${GITHUB_REPOSITORY:-}"
  printf 'repo_id=%s\n' "\$rid"
  printf 'ref=%s\n' "\${GITHUB_REF:-}"
  printf 'head_ref=%s\n' "\${GITHUB_HEAD_REF:-}"
  printf 'head_repo=%s\n' "\$hr"
  printf 'head_repo_id=%s\n' "\$hid"
  printf 'default_branch=%s\n' "\$def"
} > "\$f.tmp" 2>/dev/null && mv -f "\$f.tmp" "\$f" 2>/dev/null || true
prev='$prev'
if [ -n "\$prev" ] && [ -f "\$prev" ]; then exec bash "\$prev"; fi
exit 0
HOOK
  chmod 0755 "$dir/job-started.sh"
  # The runner's to write.
  if [ -z "$root" ]; then chown -R runner:runner "$dir" 2>/dev/null || true; fi
  { grep -v '^ACTIONS_RUNNER_HOOK_JOB_STARTED=' "$envf" 2>/dev/null || true; } > "$envf.sticky" && mv -f "$envf.sticky" "$envf" || return 1
  printf 'ACTIONS_RUNNER_HOOK_JOB_STARTED=%s\n' "$dir/job-started.sh" >> "$envf"
}

# Now, as `docker events --since` takes it: seconds, with nanoseconds where date has them.
ci_sticky_now() {
  local t
  t="$(date +%s.%N 2>/dev/null)"
  [[ "$t" =~ ^[0-9]+\.[0-9]+$ ]] || t="$(date +%s)"
  [[ "$t" =~ ^[0-9]+(\.[0-9]+)?$ ]] && echo "$t"
}

# Once dockerd answers and before the job's first step (run-job.sh's Docker
# wait hook holds it until then): the time and a file
# whose mtime ci_sticky_used measures the job against.
ci_sticky_baseline() {
  [ -n "$CI_STICKY_DATA_ROOT" ] || return 0
  CI_STICKY_T0="$(ci_sticky_now)" || { CI_STICKY_T0=""; return 0; }
  CI_STICKY_STAMP="$(mktemp "${TMPDIR:-/tmp}/ci-sticky-t0.XXXXXX" 2>/dev/null)" || CI_STICKY_STAMP=""
}

# Whether this job may have changed anything on the disk worth keeping. True
# (used) unless every check says no; anything it cannot tell is "used", which
# is what every job was before. $1: the mount, $2: dockerd's pid.
#  - setup did not empty a disk too full to build in (that copy heals it);
#  - dockerd is still the one this script started (a job that restarted or
#    replaced it may have used another, whose events are not ours to read);
#  - nothing outside Docker's data root changed (a step's own files);
#  - nothing Docker keeps near the top of its data root changed: a new layer
#    (overlay2/<id>), image or volume directory, BuildKit's and the volume
#    store's databases. The shallow walk is cheap, unlike the whole tree;
#  - and the daemon recorded no event since the baseline: no container (the
#    buildx builder's included, so its builds count), image, volume, network
#    or plugin was created, started, pulled, tagged, loaded or removed.
# `docker info`, `docker version` and the like change nothing and record nothing.
ci_sticky_used() {
  local mnt="$1" dpid="$2" root="${RUN_JOB_ROOT:-}" ev until
  [ -z "$CI_STICKY_RESET_AT_START" ] || return 0
  [ -n "$CI_STICKY_T0" ] && [ -n "$CI_STICKY_STAMP" ] && [ -f "$CI_STICKY_STAMP" ] || return 0
  [ -n "$dpid" ] && kill -0 "$dpid" 2>/dev/null || return 0
  if [ -z "$root" ] && [ "$(pidof dockerd 2>/dev/null || true)" != "$dpid" ]; then return 0; fi
  # ctime, not mtime: a file unpacked with its old mtime (tar, cp -p) still counts.
  [ -z "$(find "$mnt" -mindepth 1 \( -path "$mnt/docker" -o -path "$mnt/.ci" \) -prune -o -cnewer "$CI_STICKY_STAMP" -print -quit 2>/dev/null)" ] || return 0
  [ -z "$(find "$mnt/docker" -mindepth 1 -maxdepth 3 -cnewer "$CI_STICKY_STAMP" -print -quit 2>/dev/null)" ] || return 0
  until="$(ci_sticky_now)" || return 0
  if command -v timeout >/dev/null 2>&1; then
    ev="$(timeout 10 docker events --since "$CI_STICKY_T0" --until "$until" --format '{{.Type}} {{.Action}}' 2>/dev/null)" || return 0
  else
    ev="$(docker events --since "$CI_STICKY_T0" --until "$until" --format '{{.Type}} {{.Action}}' 2>/dev/null)" || return 0
  fi
  [ -z "$ev" ] || return 0
  return 1
}

# Why this job's copy can never be promoted, from what its JOB_STARTED hook
# wrote, or nothing. The sweep makes its own call on its own records
# (refusal() in runners/sticky.ts) and is the real gate: this only saves the
# commit work when they agree. Unknown is never a skip.
ci_sticky_never_kept() {
  local f="${RUN_JOB_ROOT:-}$CI_STICKY_JOB_DIR/job" k v repo="" repo_id="" head_repo="" head_repo_id="" event="" ref="" def=""
  [ -f "$f" ] || return 0
  while IFS='=' read -r k v; do
    case "$k" in
      repo) repo="$v" ;; repo_id) repo_id="$v" ;; head_repo) head_repo="$v" ;; head_repo_id) head_repo_id="$v" ;;
      event) event="$v" ;; ref) ref="$v" ;; default_branch) def="$v" ;;
    esac
  done < "$f"
  # A pull request from a fork: its head repository is not this one. By
  # GitHub's ids, which a rename does not change and a new repository that
  # takes an old name does not share; by name (without case, as GitHub
  # compares them) only when either id is missing.
  if [ -n "$head_repo_id" ] && [ -n "$repo_id" ]; then
    if [ "$head_repo_id" != "$repo_id" ]; then
      echo "a pull request from a fork (${head_repo:-repository $head_repo_id})"
      return 0
    fi
  elif [ -n "$head_repo" ] && [ -n "$repo" ] \
    && [ "$(printf '%s' "$head_repo" | tr '[:upper:]' '[:lower:]')" != "$(printf '%s' "$repo" | tr '[:upper:]' '[:lower:]')" ]; then
    echo "a pull request from a fork ($head_repo)"
    return 0
  fi
  # Only code already on the default branch writes the disk: a trusted event
  # (sticky.ts TRUSTED_EVENTS) on that branch. Any other job's copy is
  # discarded however it ends, so a pull request of the repository's own
  # branches, or a push to another branch, skips the prune, the Docker stop
  # and the commit too.
  case "$event" in
    ''|push|schedule|workflow_dispatch|merge_group|repository_dispatch|release) ;;
    *) echo "a job of event $event, which never writes the disk"; return 0 ;;
  esac
  if [ -n "$event" ] && [ -n "$ref" ] && [ -n "$def" ] && [ "$ref" != "refs/heads/$def" ]; then
    echo "a job on ${ref#refs/heads/}, not the default branch $def"
    return 0
  fi
  return 0
}

# A copy the sweep throws away: the marker says why, nothing is pruned,
# stopped or committed. The volume's final save when the VM is deleted may
# still carry it; the sweep discards the copy whatever lands. $1: the mount,
# $2: the runner's exit code, $3: the marker's own fields.
ci_sticky_skip() {
  local mnt="$1" rc="$2" fields="$3"
  printf '{"clean":false,%s,"exit":%d,"t":%s}\n' "$fields" "$rc" "$(date +%s)" > "$mnt/.ci/sticky.json" 2>/dev/null || true
  sync "$mnt/.ci/sticky.json" 2>/dev/null || true
  return 0
}

# timeout(1) where there is one: $1 seconds, then the command.
ci_sticky_timeout() {
  local s="$1"; shift
  if command -v timeout >/dev/null 2>&1; then timeout "$s" "$@"; else "$@"; fi
}

# The shared BuildKit state of setup-buildx-action's builders, trimmed like
# dockerd's build cache: BuildKit's own prune, through a builder made for
# it on the same bind (its bootstrap is a second or two; buildx rm then drops
# the builder and the bind, not the state). The job is over, so a builder
# still on it (a post step that never ran) is removed first: BuildKit locks
# its state, and nothing may write to it while it is committed.
ci_sticky_buildkit_trim() {
  local keep="$1" dir="$CI_STICKY_DATA_ROOT/$CI_STICKY_BUILDKIT_DIR" v ids
  [ -d "$dir" ] && [ -n "$(ls -A "$dir" 2>/dev/null)" ] || return 0
  for v in $(docker volume ls -q --filter label=ci.sticky-buildkit 2>/dev/null); do
    ids="$(docker ps -aq --filter "volume=$v" 2>/dev/null || true)"
    # BuildKit gets to close its database: a SIGKILL could leave state no
    # later builder can open.
    # shellcheck disable=SC2086
    [ -z "$ids" ] || { docker stop -t 10 $ids >/dev/null 2>&1; docker rm -f $ids >/dev/null 2>&1; } || true
    docker volume rm "$v" >/dev/null 2>&1 || true
  done
  docker volume create --driver local --opt type=none --opt o=bind --opt "device=${dir#"${RUN_JOB_ROOT:-}"}" \
    --label ci.sticky-buildkit=1 buildx_buildkit_ci-trim0_state >/dev/null 2>&1 || return 1
  local ok=0
  if ci_sticky_timeout 120 docker buildx create --name ci-trim --driver docker-container --bootstrap >/dev/null 2>&1; then
    ok=1
    ci_sticky_timeout 300 docker buildx prune --builder ci-trim -af --keep-storage "$keep" >/dev/null 2>&1 || true
  fi
  docker buildx rm ci-trim >/dev/null 2>&1 || true
  docker stop -t 10 buildx_buildkit_ci-trim0 >/dev/null 2>&1 || true
  docker rm -f buildx_buildkit_ci-trim0 >/dev/null 2>&1 || true
  docker volume rm buildx_buildkit_ci-trim0_state >/dev/null 2>&1 || true
  # A BuildKit that cannot start on this state would fail every later job's
  # builder the same way: the next job starts with none instead.
  if [ "$ok" = 0 ]; then
    echo "run-job: warn: BuildKit could not start on the setup-buildx state; emptied" >&2
    find "$dir" -mindepth 1 -maxdepth 1 -exec rm -rf -- {} + 2>/dev/null || true
  fi
}

# After the runner exits (whatever the job's outcome: the sweep decides
# from GitHub's conclusion). $1: the runner's exit code, $2: dockerd's pid.
ci_sticky_finish() {
  local rc="${1:-0}" dpid="${2:-}" root="${RUN_JOB_ROOT:-}"
  local mnt="$root$CI_STICKY_MOUNT" d size keep ids pct full="" why reset
  [ -n "$CI_STICKY_DATA_ROOT" ] || return 0
  # Measured before anything below runs Docker.
  local used=1
  ci_sticky_used "$mnt" "$dpid" || used=0
  [ -z "$CI_STICKY_STAMP" ] || rm -f -- "$CI_STICKY_STAMP"

  # Did the disk fill up during the job (or is it full now)?
  if [ -n "$CI_STICKY_WATCH_PID" ]; then
    kill "$CI_STICKY_WATCH_PID" 2>/dev/null || true
    wait "$CI_STICKY_WATCH_PID" 2>/dev/null || true
  fi
  if [ -n "$CI_STICKY_FULL_FLAG" ]; then
    full="$(cat "$CI_STICKY_FULL_FLAG" 2>/dev/null || true)"
    rm -f -- "$CI_STICKY_FULL_FLAG"
  fi
  if [ -z "$full" ]; then
    pct="$(ci_sticky_pct "$mnt")" || pct=0
    [ "$pct" -lt "$CI_STICKY_FULL_PCT" ] || full="$pct"
  fi

  # A copy that can never be promoted is not worth pruning, stopping Docker,
  # resetting or committing: the sweep would discard it whatever it holds.
  why="$(ci_sticky_never_kept)"
  if [ -n "$why" ]; then
    echo "run-job: sticky disk not committed: $why; the next job reads the disk as it was" >&2
    ci_sticky_skip "$mnt" "$rc" '"skipped":"policy"'
    return 0
  fi
  # Docker never used: the disk holds what the job was forked from, so there
  # is nothing to keep, and committing it would only churn the disk's
  # versions. (A disk that filled up is reset below whatever used it.)
  if [ "$used" = 0 ] && [ -z "$full" ]; then
    echo "run-job: sticky disk unused by this job (Docker never used); not committed" >&2
    ci_sticky_skip "$mnt" "$rc" '"unused":true'
    return 0
  fi

  # Leave the next job room to write: BuildKit's cache down to TRIM percent
  # of the disk; then, if images, containers and volumes still hold it above
  # that, everything not in use. A disk that filled up is reset below instead.
  if [ -z "$full" ] && d="$(ci_sticky_df "$mnt")"; then
    size="${d%% *}"
    keep="$((size * CI_STICKY_TRIM_PCT / 100 / 1048576))mb"
    docker builder prune -af --keep-storage "$keep" >/dev/null 2>&1 || true
    ci_sticky_buildkit_trim "$keep" || true
  fi
  # Containers the job left running (`docker compose up -d`, or a job
  # cancelled mid-step) hold their images and volumes: stopped before the
  # prunes, or a disk that is fine once they are gone measures full and is
  # reset. The buildx builder stays up until the quiesce below: removing it
  # would lose the builder the next job's buildx expects.
  ids="$(docker ps --format '{{.ID}} {{.Names}}' 2>/dev/null | awk '$2 !~ /^buildx_buildkit_/ { print $1 }' || true)"
  # shellcheck disable=SC2086
  [ -z "$ids" ] || docker stop -t 10 $ids >/dev/null 2>&1 || true
  if [ -z "$full" ]; then
    pct="$(ci_sticky_pct "$mnt")" || pct=0
    if [ "$pct" -gt "$CI_STICKY_TRIM_PCT" ]; then
      docker container prune -f >/dev/null 2>&1 || true
      docker image prune -af >/dev/null 2>&1 || true
      docker volume prune -f >/dev/null 2>&1 || true
    fi
  fi
  # Still too full to hand the next job after pruning: reset, like a disk
  # that filled up. Dropping this copy instead kept the version it forked,
  # and a version just under RESET (no reset at the start) that every job
  # grows past it (nothing kept at the end) never changed again: every job
  # forked the same stale cache and rebuilt from it, for good. Things the
  # prunes cannot see (another image store's data, a named volume) stay in
  # it too. A reset copy costs the next job one cold build.
  # The sweep keeps any copy only from a job that succeeded, so one failed or
  # cancelled job cannot wipe a healthy disk.
  pct="$(ci_sticky_pct "$mnt")" || pct=0
  why=""
  reset=false
  if [ -n "$full" ]; then
    why="reached ${full}% full during the job"
    reset=true
  elif [ "$pct" -ge "$CI_STICKY_RESET_PCT" ]; then
    full="$pct"
    why="still ${pct}% full after pruning"
    reset='"pruned"'
  fi

  # Quiesce: every container (the buildx builder among them), then dockerd
  # and the containerd it runs. A filesystem still being written to is not
  # one to hand the next job.
  ids="$(docker ps -q 2>/dev/null || true)"
  # shellcheck disable=SC2086
  [ -z "$ids" ] || docker stop -t 10 $ids >/dev/null 2>&1 || true
  if [ -n "$dpid" ]; then
    kill -TERM "$dpid" 2>/dev/null || true
    if ! ci_sticky_wait_gone "$dpid" 60; then
      echo "run-job: warn: dockerd did not stop; this run's sticky disk is not kept" >&2
      return 1
    fi
  elif [ -z "$root" ] && pidof dockerd >/dev/null 2>&1; then
    echo "run-job: warn: dockerd not ours to stop; this run's sticky disk is not kept" >&2
    return 1
  fi

  # The disk filled up: a cache that leaves a job no room is worth less than
  # none. Reset, so the next job starts empty instead of failing the same way.
  if [ -n "$full" ]; then
    echo "run-job: sticky disk $why; the next job starts with an empty Docker cache" >&2
    rm -rf -- "${mnt:?}/docker" "${mnt:?}/.ci/reset-docker"
    if [ -e "$mnt/docker" ]; then
      echo "run-job: warn: could not reset the sticky disk; this run's sticky disk is not kept" >&2
      return 1
    fi
    mkdir -p "$mnt/docker"
    sync
    # Full of something else (a step's own files on the disk): an empty
    # Docker cache does not give the next job room, so nothing to keep.
    pct="$(ci_sticky_pct "$mnt")" || pct=0
    if [ "$pct" -ge "$CI_STICKY_RESET_PCT" ]; then
      echo "run-job: warn: sticky disk still ${pct}% full without Docker's data; this run's sticky disk is not kept" >&2
      return 1
    fi
  fi
  sync

  # What this run left: a clean shutdown, its exit, whether it reset the disk.
  printf '{"clean":true,"exit":%d,"reset":%s,"t":%s}\n' "$rc" "$reset" "$(date +%s)" > "$mnt/.ci/sticky.json"
  cp "$mnt/.ci/sticky.json" "$mnt/$CI_STICKY_CLEAN.tmp" && mv -f "$mnt/$CI_STICKY_CLEAN.tmp" "$mnt/$CI_STICKY_CLEAN"
  sync
  # Durable before this script exits: the control plane deletes the VM then.
  for _ in 1 2 3; do
    if pt-vol commit "$mnt" >/dev/null 2>&1; then
      echo "run-job: sticky disk committed" >&2
      return 0
    fi
    sleep 2
  done
  # The volume's own save when the VM is deleted may still land it, marker
  # included.
  echo "run-job: warn: pt-vol commit failed" >&2
  return 1
}
