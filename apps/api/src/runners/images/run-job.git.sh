# Git warm cache for run-job.sh, sourced once the host's runner cache has
# answered (ci_runner_cache put its URL in CI_CACHE_URL). Every step is
# non-fatal: without it, checkout fetches everything from GitHub exactly as
# before.
#
#   . /opt/ci/run-job.git.sh
#
# Inputs: CI_GIT_MIRROR (from the controller, after the JIT config on stdin),
#   CI_CACHE_URL. The cache knows the VM by its address and the control plane
#   which repository it may read (docs/internal/runner-cache.md); requests
#   carry no credential. RUN_JOB_ROOT prefixes every absolute path (empty in
#   a VM; the tests use a temporary root).
#   CI_CACHE_URL is the bridge (http://<gateway>:7470), or another way to
#   the same cache: the host's vsock relay, which run-job.sh picks when it
#   answers and which has no NIC speed cap. Then the bridge is the mirror's
#   fallback, for a relay that stops answering (CI_CACHE_BRIDGE_URL, by
#   default the gateway's 7470; empty: none).
#   =1    a repository-scoped runner: its mirror downloads at boot.
#   =job  an organization's runner: nothing at boot; the job-started hook
#         asks for GITHUB_REPOSITORY_ID's, served only once GitHub has said
#         this runner's job is of that repository.
#
# What it does:
#   1. an empty bare repository at /var/lib/ci/git/mirror.git, and a git
#      template (the system one plus objects/info/alternates pointing at it
#      and a reference-transaction hook) that the runner gets as
#      GIT_TEMPLATE_DIR, so the repository actions/checkout creates borrows
#      the mirror's objects and advertises its refs while it fetches;
#   2. the mirror from the cache (at boot, or in the hook within
#      CI_GIT_JOB_WAIT_S and only when its packs are at most
#      CI_GIT_JOB_MAX_MB, default 1024, over the relay, and
#      CI_GIT_JOB_BRIDGE_MAX_MB, default 1024, over the bridge, whose NIC
#      cap makes a big mirror slower than the checkout it would save): a
#      manifest, then each pack. Packs land complete (rename, .pack before
#      .idx) and the refs last, so git never sees a ref whose objects are
#      missing;
#   3. ACTIONS_RUNNER_HOOK_JOB_STARTED waits (bounded) for step 2; without a
#      mirror it strips the template, so the checkout is an ordinary one.
#
# Once a fetch has written a ref, the hook hardlinks the mirror's packs into
# the new repository and removes the alternate (and itself), so the checkout
# is self-contained: a container that mounts the workspace, or a `docker
# build` that copies .git, finds every object. It also strips the alternate
# and itself from the template, so every repository the job creates after
# the checkout (a test's git init or git clone) is an ordinary one.

ci_git_setup() {
  local root="${RUN_JOB_ROOT:-}"
  local mode="${CI_GIT_MIRROR:-}"
  [ "$mode" = 1 ] || [ "$mode" = job ] || return 0
  [ -n "${CI_CACHE_URL:-}" ] || return 0
  command -v git >/dev/null 2>&1 && command -v curl >/dev/null 2>&1 || return 0
  local base="$root/var/lib/ci/git" envf="$root/home/runner/actions-runner/.env"
  local mirror="$base/mirror.git" tpl="$base/template" sys=""
  rm -rf "$base"
  mkdir -p "$base/incoming" "$root/var/log" || return 1
  git init -q --bare "$mirror" || return 1
  git -C "$mirror" config gc.auto 0

  # The template: the system one (hook samples, info/exclude, description),
  # so a repository created with it looks like any other, plus our two files.
  for d in /usr/share/git-core/templates "$(git --exec-path 2>/dev/null)/../../share/git-core/templates"; do
    if [ -d "$d" ]; then sys="$d"; break; fi
  done
  mkdir -p "$tpl"
  if [ -n "$sys" ]; then cp -R "$sys/." "$tpl/" 2>/dev/null || true; fi
  mkdir -p "$tpl/objects/info" "$tpl/hooks"
  printf '%s\n' "$mirror/objects" > "$tpl/objects/info/alternates"
  sed -e "s|@MIRROR@|$mirror|g" -e "s|@TEMPLATE@|$tpl|g" > "$tpl/hooks/reference-transaction" <<'HOOK'
#!/bin/sh
# Runner git warm cache (run-job.git.sh). This repository was created
# borrowing objects from the job's mirror. Once a ref points at something
# (the checkout's fetch), the mirror's packs are hardlinked in and the
# alternate removed, so the repository stands on its own; then this hook
# deletes itself.
mirror='@MIRROR@'
state="$1"
real=0
while read -r old new ref; do
  case "$ref" in refs/*) ;; *) continue ;; esac
  case "$new" in *[!0]*) real=1 ;; esac
done
[ "$state" = committed ] && [ "$real" = 1 ] || exit 0
# The template has done its one job (the checkout's repository borrows the
# mirror). From here on it is the system one again: GIT_TEMPLATE_DIR stays
# in the job's environment, and a test that runs git init or git clone must
# not get an alternate to the whole mirror, nor this hook (which would
# hardlink every mirror pack into it, and then into whatever tars it up).
rm -f '@TEMPLATE@/objects/info/alternates' '@TEMPLATE@/hooks/reference-transaction'
objs="$(git rev-parse --git-path objects 2>/dev/null)" || exit 0
alt="$objs/info/alternates"
if ! grep -qxF "$mirror/objects" "$alt" 2>/dev/null; then rm -f "$0"; exit 0; fi
mkdir -p "$objs/pack" || exit 0
for idx in "$mirror"/objects/pack/pack-*.idx; do
  [ -f "$idx" ] || continue
  n="$(basename "$idx" .idx)"
  [ -f "$mirror/objects/pack/$n.pack" ] || continue
  [ -f "$objs/pack/$n.idx" ] && continue
  for ext in pack idx; do
    ln -f "$mirror/objects/pack/$n.$ext" "$objs/pack/$n.$ext" 2>/dev/null \
      || cp "$mirror/objects/pack/$n.$ext" "$objs/pack/$n.$ext" 2>/dev/null \
      || exit 0
  done
done
grep -vxF "$mirror/objects" "$alt" > "$alt.ci" 2>/dev/null
if [ -s "$alt.ci" ]; then mv -f "$alt.ci" "$alt"; else rm -f "$alt.ci" "$alt"; fi
rm -f "$0"
exit 0
HOOK
  chmod 0755 "$tpl/hooks/reference-transaction"

  local wait="${CI_GIT_WAIT_S:-10}" jobwait="${CI_GIT_JOB_WAIT_S:-30}" jobmax="${CI_GIT_JOB_MAX_MB:-1024}" bridgemax="${CI_GIT_JOB_BRIDGE_MAX_MB:-1024}" prev url="${CI_CACHE_URL%/}" bridge gw
  [[ "$wait" =~ ^[0-9]{1,3}$ ]] || wait=10
  [[ "$jobwait" =~ ^[0-9]{1,3}$ ]] || jobwait=30
  [[ "$jobmax" =~ ^[0-9]{1,6}$ ]] || jobmax=1024
  [[ "$bridgemax" =~ ^[0-9]{1,6}$ ]] || bridgemax=1024
  # The bridge: the fallback when CI_CACHE_URL is the relay, and the path
  # whose bound applies when CI_CACHE_URL is the bridge itself (or an
  # address of the operator's, CI_RUNNER_CACHE_URL, which may be as slow).
  if [ -n "${CI_CACHE_BRIDGE_URL+set}" ]; then
    bridge="${CI_CACHE_BRIDGE_URL%/}"
  elif [ -z "$root" ] && [ -z "${CI_RUNNER_CACHE_URL:-}" ]; then
    gw="$(ip -4 route show default 2>/dev/null | awk '{ for (i = 1; i < NF; i++) if ($i == "via") { print $(i + 1); exit } }')"
    [[ "$gw" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] && bridge="http://$gw:${CI_RUNNER_CACHE_PORT:-7470}"
  fi
  [[ -z "$bridge" || "$bridge" =~ ^https?://[A-Za-z0-9.:-]+$ ]] || bridge=""
  local via=""
  if [ "$bridge" = "$url" ]; then bridge=""; via=bridge; fi
  # Where the hook fetches from, as (URL, name, bound in bytes) triples: the
  # relay then the bridge, or the one URL with the bridge's bound.
  local src="'$url' '$via' $((bridgemax * 1048576))"
  [ -n "$bridge" ] && src="'$url' relay $((jobmax * 1048576)) '$bridge' bridge $((bridgemax * 1048576))"
  declare -f ci_git_fetch > "$base/fetch.sh" || return 1
  # The hook it replaces in the runner's .env, chained after it.
  prev="$(sed -n 's/^ACTIONS_RUNNER_HOOK_JOB_STARTED=//p' "$envf" 2>/dev/null | tail -n 1)"
  if [ "$mode" = job ]; then
    cat > "$base/job-started.sh" <<HOOK
#!/bin/bash
# Runner git warm cache: the job's repository's mirror, within ${jobwait}s.
r="\${GITHUB_REPOSITORY_ID:-}"
if [[ "\$r" =~ ^[1-9][0-9]{0,15}\$ ]] && [ ! -e '$base/done' ]; then
  timeout $jobwait bash -c ". '$base/fetch.sh'; ci_git_fetch '$root' \$r $src" </dev/null >>'$root/var/log/ci-git.log' 2>&1
fi
HOOK
  else
    cat > "$base/job-started.sh" <<HOOK
#!/bin/bash
# Runner git warm cache: give the mirror download up to ${wait}s to finish.
for _ in \$(seq $((wait * 10))); do [ -e '$base/done' ] && break; sleep 0.1; done
HOOK
  fi
  cat >> "$base/job-started.sh" <<HOOK
if [ -s '$base/done' ]; then
  echo "Git warm cache: \$(cat '$base/done')"
else
  echo "Git warm cache: not ready; checkout fetches from GitHub alone"
  rm -f '$tpl/objects/info/alternates' '$tpl/hooks/reference-transaction'
fi
prev='$prev'
if [ -n "\$prev" ] && [ -f "\$prev" ]; then exec bash "\$prev"; fi
exit 0
HOOK
  chmod 0755 "$base/job-started.sh"

  # The runner's: git refuses a repository (here the alternate) owned by
  # someone else, and hardlinks need the runner to own the packs (and the
  # log, which the hook writes as the runner in job mode).
  : >> "$root/var/log/ci-git.log"
  if [ -z "$root" ]; then chown -R runner:runner "$base" "$root/var/log/ci-git.log"; fi

  { grep -v '^ACTIONS_RUNNER_HOOK_JOB_STARTED=' "$envf" 2>/dev/null || true; } > "$envf.git" && mv -f "$envf.git" "$envf" || return 1
  printf '%s\n' "GIT_TEMPLATE_DIR=$tpl" "ACTIONS_RUNNER_HOOK_JOB_STARTED=$base/job-started.sh" >> "$envf"

  [ "$mode" = 1 ] || return 0
  # A shell of its own (no set -e), in its own session where there is setsid,
  # so the job's process-group cleanup never takes it down.
  local sess=()
  command -v setsid >/dev/null 2>&1 && sess=(setsid)
  # No bound at boot: the download is not on a job's clock.
  local boot="'$url' '' 0"
  [ -n "$bridge" ] && boot="'$url' relay 0 '$bridge' bridge 0"
  ${sess[@]+"${sess[@]}"} bash -c ". '$base/fetch.sh'; ci_git_fetch '$root' '' $boot" \
    </dev/null >>"$root/var/log/ci-git.log" 2>&1 &
  echo $! > "$base/fetch.pid"
  return 0
}

# The mirror from the cache, of repository $2 in job mode (empty: the
# VM's own). Then (URL, name, bound) triples, tried in turn: the next only
# when this one did not answer (no connection, or a 5xx such as the relay's
# 502 when it cannot reach the cache). A cache that answered (a 4xx: no
# such job, no mirror) is not asked again another way. A bound > 0 skips a
# mirror whose packs are bigger: in job mode the download is on the job's
# clock, and one that cannot finish within the hook's bound is time lost.
# Writes "$base/done" (one summary line, empty when there is no mirror)
# whatever happens, unless it is killed.
ci_git_fetch() {
  local root="$1" repo="${2:-}" need
  shift 2
  local base="$root/var/lib/ci/git"
  local mirror="$base/mirror.git" in="$base/incoming"
  local t0 n=0 bytes=0 refs attempt ok=0 kind name size line own=0 url via max code next
  [ -z "$root" ] && [ "$(id -u)" = 0 ] && own=1
  t0="$(date +%s.%N 2>/dev/null || date +%s)"
  while [ "$#" -ge 3 ] && [ "$ok" != 1 ]; do
    url="$1/git/v1" via="${2:+ over the $2}" max="$3"
    shift 3
    next=0 n=0 bytes=0
    rm -f "$in/manifest" "$in"/pack-* 2>/dev/null
    for attempt in 1 2; do
      code="$(curl -sS --max-time 30 -o "$in/manifest" -w '%{http_code}' "$url/manifest?wait=8${repo:+&repo=$repo}" 2>/dev/null)" || code="${code:-000}"
      if [ "$code" != 200 ]; then
        echo "git mirror: no manifest$via (HTTP ${code:-000}, attempt $attempt)"
        [[ "$code" =~ ^4 ]] || next=1
        break
      fi
      [ "$(head -n 1 "$in/manifest")" = "runner-git-mirror 1" ] || { echo "git mirror: bad manifest$via"; break; }
      if [ "$max" -gt 0 ]; then
        need="$(awk '$1 == "pack" && $3 ~ /^[0-9]+$/ { s += $3 } END { printf "%.0f", s }' "$in/manifest")"
        if [ "$need" -gt "$max" ]; then echo "git mirror: $((need / 1048576)) MiB is more than the job-start bound$via of $((max / 1048576)) MiB"; break; fi
      fi
      ok=1
      while read -r kind name size; do
        [ "$kind" = pack ] || continue
        if ! [[ "$name" =~ ^pack-[0-9a-f]{40}([0-9a-f]{24})?\.(pack|idx)$ && "$size" =~ ^[0-9]+$ ]]; then ok=0; break; fi
        if [ -f "$mirror/objects/pack/$name" ] && [ "$(stat -c %s "$mirror/objects/pack/$name" 2>/dev/null || stat -f %z "$mirror/objects/pack/$name")" = "$size" ]; then continue; fi
        if ! curl -fsS --max-time 600 -o "$in/$name" "$url/pack/$name${repo:+?repo=$repo}" \
          || [ "$(stat -c %s "$in/$name" 2>/dev/null || stat -f %z "$in/$name")" != "$size" ]; then
          echo "git mirror: $name failed$via (attempt $attempt)"; ok=0; next=1; break
        fi
        n=$((n + 1)); bytes=$((bytes + size))
      done < "$in/manifest"
      [ "$ok" = 1 ] && break
    done
    [ "$ok" = 1 ] || [ "$next" = 1 ] || break
  done
  if [ "$ok" = 1 ]; then
    [ "$own" = 1 ] && chown runner:runner "$in"/pack-* 2>/dev/null
    # Each .pack before its .idx: git only looks at a pack once its index is there.
    for name in "$in"/pack-*.pack "$in"/pack-*.idx; do
      [ -f "$name" ] && mv -f "$name" "$mirror/objects/pack/"
    done
    # Refs last: from here on git may assume their objects exist.
    { echo '# pack-refs with: sorted'
      while read -r kind sha ref; do
        [ "$kind" = ref ] || continue
        [[ "$sha" =~ ^[0-9a-f]{40}([0-9a-f]{24})?$ && "$ref" =~ ^refs/(heads|tags)/[^[:space:]]+$ ]] && printf '%s %s\n' "$sha" "$ref"
      done < "$in/manifest" | LC_ALL=C sort -k2,2
    } > "$in/packed-refs"
    refs=$(($(wc -l < "$in/packed-refs") - 1))
    [ "$own" = 1 ] && chown runner:runner "$in/packed-refs"
    mv -f "$in/packed-refs" "$mirror/packed-refs"
    local secs
    secs="$(awk -v a="$t0" -v b="$(date +%s.%N 2>/dev/null || date +%s)" 'BEGIN { printf "%.1f", b - a }')"
    line="$refs refs, $n packs ($((bytes / 1048576)) MiB) in ${secs}s$via"
    echo "git mirror: $line"
  else
    line=""
  fi
  rm -f "$in/manifest" "$in"/pack-* 2>/dev/null
  if [ -n "$line" ]; then printf '%s\n' "$line" > "$base/done.tmp"; else : > "$base/done.tmp"; fi
  mv -f "$base/done.tmp" "$base/done"
  [ "$own" = 1 ] && chown runner:runner "$base/done" 2>/dev/null
  return 0
}

ci_git_setup || echo "run-job: warn: git warm cache setup failed; checkout fetches from GitHub" >&2
unset CI_GIT_MIRROR
