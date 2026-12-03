# Action archive cache for run-job.sh, sourced once the host's runner cache
# has answered (ci_runner_cache put its URL in CI_CACHE_URL). Every step is
# non-fatal: without it, the runner downloads each action from GitHub
# exactly as before.
#
#   . /opt/ci/run-job.actions.sh
#
# Inputs: CI_ACTION_CACHE=1, CI_RELEASE_CACHE=1, CI_RELEASE_REDIRECT=1 (from
#   the controller, after the JIT config on stdin), CI_CACHE_URL. The cache
#   knows the VM, and so its repository, by the address the request comes
#   from. RUN_JOB_ROOT prefixes every absolute path (empty in a VM; the tests
#   run this under a temporary root).
#
# What it does:
#   1. /var/lib/ci/actions, holding the image's baked archives
#      (/opt/ci/action-archives, bake-actions.sh), which the runner gets as
#      ACTIONS_RUNNER_ACTION_ARCHIVE_CACHE: in "Set up job" it copies
#      <owner>_<repo>/<sha>.tar.gz from there when the file exists, and
#      downloads the action from GitHub when it does not;
#   2. in the background, this repository's recent archives from the cache.
#      Each one is checked (size, gzip) in a scratch directory and renamed
#      into place whole, so the runner sees an archive complete or not at all;
#   3. then, for the rest of the job's setup, the (action, sha) pairs the
#      runner resolved (its diagnostic log names each one when it looks in the
#      cache) are reported to the cache, which fetches the public ones it
#      lacks for the next job.

ci_actions_setup() {
  local root="${RUN_JOB_ROOT:-}"
  [ "${CI_ACTION_CACHE:-}" = 1 ] && [ -n "${CI_CACHE_URL:-}" ] || return 0
  command -v curl >/dev/null 2>&1 && command -v gzip >/dev/null 2>&1 || return 0
  local dir="$root/var/lib/ci/actions" envf="$root/home/runner/actions-runner/.env"
  rm -rf "$dir" "$root/var/lib/ci/actions.incoming"
  mkdir -p "$dir" "$root/var/lib/ci/actions.incoming" "$root/run/ci" "$root/var/log" || return 1
  chmod 0755 "$dir"
  # The archives baked into the image (bake-actions.sh) first, hard links on
  # the same disk: this directory takes the place of theirs for the runner.
  if [ -d "$root/opt/ci/action-archives" ]; then
    cp -al "$root/opt/ci/action-archives/." "$dir/" 2>/dev/null || cp -a "$root/opt/ci/action-archives/." "$dir/" 2>/dev/null || true
  fi
  printf '%s\n' "ACTIONS_RUNNER_ACTION_ARCHIVE_CACHE=$dir" >> "$envf"

  # A shell of its own (no set -e), in its own session where there is setsid,
  # so the job's process-group cleanup never takes it down.
  local sess=()
  command -v setsid >/dev/null 2>&1 && sess=(setsid)
  ${sess[@]+"${sess[@]}"} bash -c "$(declare -f ci_actions_sync ci_actions_watch); ci_actions_sync \"\$@\"" _ "$root" "${CI_CACHE_URL%/}" \
    </dev/null >>"$root/var/log/ci-actions.log" 2>&1 &
  echo $! > "$root/run/ci/actions.pid"
  return 0
}

# Background: the manifest's archives, then the watch. Writes
# /var/lib/ci/actions.done (one summary line) once the downloads are over.
ci_actions_sync() {
  local root="$1" url="$2/actions/v1"
  local dir="$root/var/lib/ci/actions" in="$root/var/lib/ci/actions.incoming"
  local kind rel size n=0 bytes=0 t0 secs
  t0="$(date +%s.%N 2>/dev/null || date +%s)"
  if curl -fsS --max-time 15 -o "$in/manifest" "$url/manifest" \
    && [ "$(head -n 1 "$in/manifest")" = "runner-actions 1" ]; then
    while read -r kind rel size; do
      [ "$kind" = archive ] || continue
      [[ "$rel" =~ ^[A-Za-z0-9-]{1,39}_[A-Za-z0-9._-]{1,100}/[0-9a-f]{40}\.tar\.gz$ && "$size" =~ ^[0-9]+$ ]] || continue
      [ -f "$dir/$rel" ] && continue
      if curl -fsS --max-time 120 -o "$in/a.tar.gz" "$url/archive/$rel" \
        && [ "$(stat -c %s "$in/a.tar.gz" 2>/dev/null || stat -f %z "$in/a.tar.gz")" = "$size" ] \
        && gzip -t "$in/a.tar.gz" 2>/dev/null; then
        chmod 0644 "$in/a.tar.gz"
        mkdir -p "$dir/${rel%/*}" && chmod 0755 "$dir/${rel%/*}" && mv -f "$in/a.tar.gz" "$dir/$rel"
        n=$((n + 1)); bytes=$((bytes + size))
      else
        echo "action cache: $rel failed"
      fi
      rm -f "$in/a.tar.gz"
    done < "$in/manifest"
  else
    echo "action cache: no manifest"
  fi
  rm -f "$in/manifest"
  secs="$(awk -v a="$t0" -v b="$(date +%s.%N 2>/dev/null || date +%s)" 'BEGIN { printf "%.1f", b - a }')"
  echo "action cache: $n archives ($((bytes / 1024)) KiB) in ${secs}s"
  printf '%s\n' "$n archives ($((bytes / 1024)) KiB) in ${secs}s" > "$root/var/lib/ci/actions.done.tmp"
  mv -f "$root/var/lib/ci/actions.done.tmp" "$root/var/lib/ci/actions.done"
  ci_actions_watch "$root" "$url"
  rmdir "$in" 2>/dev/null
  return 0
}

# The runner's Worker log has one "Check if action archive '<owner>/<repo>@<sha>'
# already exists in cache directory" line per repository action it sets up.
# New pairs go to the cache as they appear, until the watch window ends.
ci_actions_watch() {
  local root="$1" url="$2"
  local diag="$root/home/runner/actions-runner/_diag" seen="$root/var/lib/ci/actions.seen" new
  local poll="${CI_ACTIONS_POLL_S:-2}" window="${CI_ACTIONS_WATCH_S:-900}" start
  [[ "$poll" =~ ^[0-9]+(\.[0-9]+)?$ ]] || poll=2
  [[ "$window" =~ ^[0-9]{1,5}$ ]] || window=900
  : > "$seen"
  start="$(date +%s)"
  while [ $(($(date +%s) - start)) -lt "$window" ]; do
    new="$(cat "$diag"/Worker_*.log 2>/dev/null \
      | sed -n "s/.*Check if action archive '\([A-Za-z0-9-]\{1,39\}\/[A-Za-z0-9._-]\{1,100\}\)@\([0-9a-f]\{40\}\)' already exists.*/\1 \2/p" \
      | LC_ALL=C sort -u | LC_ALL=C comm -23 - "$seen")"
    if [ -n "$new" ]; then
      if printf '%s\n' "$new" | curl -fsS --max-time 10 -H 'content-type: text/plain' --data-binary @- -o /dev/null "$url/report"; then
        { cat "$seen"; printf '%s\n' "$new"; } | LC_ALL=C sort -u > "$seen.tmp" && mv -f "$seen.tmp" "$seen"
        echo "action cache: reported $(printf '%s\n' "$new" | wc -l | tr -d ' ') actions"
      fi
    fi
    sleep "$poll"
  done
}

# Release asset cache: Electron's downloads (the runtime zip for `electron`
# and electron-builder, and electron-builder's tool archives) go to the
# cache, which serves what it has and redirects a miss to GitHub. Inputs:
# CI_RELEASE_CACHE=1, CI_CACHE_URL. Only over plain http (Node, which does
# the downloading, does not read the system CA bundle), only when the cache
# answers the ping (a cache without the release cache would 404 every
# download), and never over a mirror the job or the template already set.
ci_releases_setup() {
  local root="${RUN_JOB_ROOT:-}" url="${CI_CACHE_URL:-}" envf
  url="${url%/}"
  envf="$root/home/runner/actions-runner/.env"
  [ "${CI_RELEASE_CACHE:-}" = 1 ] && [[ "$url" == http://* ]] || return 0
  command -v curl >/dev/null 2>&1 || return 0
  curl -fsS --max-time 2 -o /dev/null "$url/releases/v1/ping" 2>/dev/null || { echo "run-job: release cache not answering; Electron downloads from GitHub" >&2; return 0; }
  grep -q '^ELECTRON_MIRROR=' "$envf" 2>/dev/null || [ -n "${ELECTRON_MIRROR:-}" ] \
    || printf '%s\n' "ELECTRON_MIRROR=$url/releases/v1/electron/electron/" >> "$envf"
  # electron-builder 26.18+ refuses a non-localhost http:// mirror unless
  # ELECTRON_BUILDER_BINARIES_ALLOW_HTTP=true; older versions ignore it.
  if ! grep -q '^ELECTRON_BUILDER_BINARIES_MIRROR=' "$envf" 2>/dev/null && [ -z "${ELECTRON_BUILDER_BINARIES_MIRROR:-}" ]; then
    printf '%s\n' "ELECTRON_BUILDER_BINARIES_MIRROR=$url/releases/v1/electron-userland/electron-builder-binaries/" >> "$envf"
    grep -q '^ELECTRON_BUILDER_BINARIES_ALLOW_HTTP=' "$envf" 2>/dev/null || [ -n "${ELECTRON_BUILDER_BINARIES_ALLOW_HTTP:-}" ] \
      || printf '%s\n' "ELECTRON_BUILDER_BINARIES_ALLOW_HTTP=true" >> "$envf"
  fi
  if [ "${CI_RELEASE_REDIRECT:-}" = 1 ]; then ci_release_redirect_setup "$root" "$url"; fi
  return 0
}

# Release downloads from JavaScript actions: actions such as
# oven-sh/setup-bun download from github.com/<owner>/<repo>/releases and have
# no mirror setting. The runner starts every JavaScript action with its own
# Node (externals/node*/bin/node, used for nothing else); each one is moved
# to node.real and /opt/ci/release-redirect-node takes its place, which
# starts it with `--require /opt/ci/release-redirect.cjs`: GET requests for
# the cache's listed repositories go to the cache, with GitHub as the
# fallback on any trouble. `run:` steps never use this Node. Needs the
# wrapper and the preload in the template and the cache's /releases/v1/repos
# (the list the VM may redirect); any of them missing, nothing changes.
ci_release_redirect_setup() {
  local root="$1" url="$2" wrapper="$1/opt/ci/release-redirect-node" cfg="$1/etc/ci/release-redirect.json"
  local list repo repos="" bin n=0
  [ -x "$wrapper" ] && [ -f "$root/opt/ci/release-redirect.cjs" ] || return 0
  list="$(curl -fsS --max-time 2 "$url/releases/v1/repos" 2>/dev/null)" || return 0
  while read -r repo; do
    [[ "$repo" =~ ^[A-Za-z0-9-]{1,39}/[A-Za-z0-9._-]{1,100}$ ]] || continue
    repos="$repos${repos:+,}\"$repo\""
  done <<< "$list"
  [ -n "$repos" ] || return 0
  mkdir -p "${cfg%/*}" || return 0
  printf '{"url":"%s","repos":[%s]}\n' "$url" "$repos" > "$cfg.tmp" && chmod 0644 "$cfg.tmp" && mv -f "$cfg.tmp" "$cfg" || return 0
  for bin in "$root"/home/runner/actions-runner/externals/node*/bin/node; do
    [ -f "$bin" ] && [ ! -L "$bin" ] && [ ! -e "$bin.real" ] || continue
    mv -f "$bin" "$bin.real" || continue
    if cp "$wrapper" "$bin" && chmod 0755 "$bin"; then n=$((n + 1)); else mv -f "$bin.real" "$bin"; fi
  done
  echo "run-job: release downloads from JavaScript actions go through the cache ($n Node wrappers)" >&2
  return 0
}

ci_actions_setup || echo "run-job: warn: action cache setup failed; actions download from GitHub" >&2
ci_releases_setup || true
unset CI_ACTION_CACHE CI_RELEASE_CACHE CI_RELEASE_REDIRECT
