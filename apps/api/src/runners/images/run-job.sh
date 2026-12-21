#!/bin/bash
# Runs ONE GitHub Actions job inside a runner sandbox, then exits.
#
# The controller starts this as a managed process and writes the runner's
# just-in-time config to its stdin (never argv or env: the config is a
# credential and would show in the process list). The runner registers,
# takes a single job, deregisters itself and exits; the controller sees the
# exit and deletes the sandbox.
#
# Everything around the runner is set up here, and none of it may fail the
# job: the host's actions/cache service, package archive steering, /tmp on
# the root disk, TCP tuning, the sticky disk, the warm template's images and
# Docker. A step that cannot be done is a warning on stderr.
#
# Environment (all optional; the controller sets none):
#   CI_RUNNER_CACHE_URL    the cache to use instead of http://<gateway>:7470/
#   CI_RUNNER_CACHE=0      no cache for this job (or on stdin: the host has none)
#   CI_RUNNER_CACHE_VSOCK=0  reach the cache over the bridge, not vsock
#   CI_ARCHIVE_STEER=0     no package archive steering (run-job.archive.sh)
# The caches beside actions/cache, each off unless turned on (in the
# environment, or by the controller after the JIT config on stdin), and each
# only once the runner cache answers:
#   CI_GIT_MIRROR=1        git warm cache (run-job.git.sh)
#   CI_ACTION_CACHE=1      action archive cache (run-job.actions.sh)
#   CI_RELEASE_CACHE=1     Electron release downloads through the cache (run-job.actions.sh)
#   CI_RELEASE_REDIRECT=1  and JavaScript actions' release downloads too
#   CI_ESLINT_CACHE=mode   ESLint result cache, safe | local | all (run-job.eslint.sh)
# And, without the runner cache:
#   CI_DOCKER_MIRROR=url   the Docker Hub mirror to keep (none: taken out)
#   CI_DOCKER_MIRROR_ALL=1 also where the template has none
#   CI_APT_PROXY=url       the host's apt proxy
# RUN_JOB_ROOT (empty in a VM) prefixes every absolute path, so the tests
# (run-job.test.ts and its neighbours) run this under a temporary root with stubs.
set -euo pipefail
ROOT="${RUN_JOB_ROOT:-}"

CI_TRACE="$ROOT/run/ci-trace"
ci_trace() { { printf '%s %s\n' "$1" "${EPOCHREALTIME:-}" >> "$CI_TRACE"; } 2>/dev/null || true; }
{ : > "$CI_TRACE"; } 2>/dev/null || true
ci_trace runjob.start

JITCONFIG=
read -r JITCONFIG || true
[ -n "$JITCONFIG" ] || { echo "run-job: no JIT config on stdin" >&2; exit 2; }
ci_trace runjob.jit

# After the JIT config, the controller may send the VM's agent settings, one
# KEY=VALUE per line until EOF: today the test analytics upload URL and token
# (PT_TESTS_URL, PT_TESTS_TOKEN), which the post-job hook's upload.sh reads
# from /opt/platinum/agent.env. Only those keys are kept; a credential, so
# never argv, and the file is root's and the runner's group's only. The
# cache switches above may come the same way: for this script and what it
# sources, never the job's.
AGENT_ENV="$ROOT/opt/platinum/agent.env"
agent_env=
while IFS= read -r line || [ -n "$line" ]; do
  case "$line" in
    PT_TESTS_URL=*|PT_TESTS_TOKEN=*) agent_env="$agent_env$line"$'\n' ;;
    CI_RUNNER_CACHE=*|CI_GIT_MIRROR=*|CI_ACTION_CACHE=*|CI_RELEASE_CACHE=*|CI_RELEASE_REDIRECT=*|CI_ESLINT_CACHE=*|CI_DOCKER_MIRROR=*|CI_DOCKER_MIRROR_ALL=*|CI_APT_PROXY=*)
      if [[ "$line" =~ ^([A-Z_]+)=([A-Za-z0-9:/._-]{0,200})$ ]]; then export "${BASH_REMATCH[1]}=${BASH_REMATCH[2]}"; fi ;;
  esac
done
if [ -n "$agent_env" ]; then
  if mkdir -p "$(dirname "$AGENT_ENV")" && (umask 027 && printf '%s' "$agent_env" > "$AGENT_ENV.new") && mv -f "$AGENT_ENV.new" "$AGENT_ENV"; then
    if [ -z "$ROOT" ]; then chown root:runner "$AGENT_ENV" 2>/dev/null || true; fi
    chmod 0640 "$AGENT_ENV" 2>/dev/null || true
  else
    echo "run-job: warn: $AGENT_ENV not written; test reports are not uploaded" >&2
  fi
fi
unset agent_env line
ci_trace runjob.stdin

cd "$ROOT/home/runner/actions-runner"

# The host's actions/cache service (apps/runner-cache), on the sandbox bridge
# gateway: the runner sends the job's cache calls to the results URL, and the
# cache passes every other results call (artifacts, step summaries) on to
# GitHub, so one URL serves both. Only once it answers /healthz: a dead cache
# must not take artifacts and logs down with it. The runner reads
# CUSTOM_ACTIONS_RESULTS_URL (the image's runner build honours it, options.ts);
# upstream actions/runner sets ACTIONS_RESULTS_URL per step itself and
# ignores both, so with it the cache goes unused and nothing else changes.
# Container jobs and docker actions reach the same address through the VM.
# Once it answers, CI_CACHE_URL is its URL, for the caches sourced below.
#
# Over vsock first: the bridge carries the VM's NIC speed cap (the host's
# PT_VM_NET_MBPS), which caps cache restores and saves too, though their
# bytes never leave the host. The host agent relays vsock port 18060 to the
# same cache (hosts/host-agent/internal/rcrelay), and socat carries the
# job's connections there from this VM's own address on the same port, an
# address the job's containers reach as well. Only when that answers
# /healthz; otherwise the bridge, as before. CI_RUNNER_CACHE_VSOCK=0: bridge only.
# Helpers end in a tagged brace: a cut up to the first bare one gets ci_runner_cache too.
CI_CACHE_URL=
ci_cache_connects() { # url seconds: false when no connect in time
  local hp="${1#*://}" host port
  hp="${hp%%/*}"; host="${hp%:*}"; port="${hp##*:}"
  [ "$host" != "$hp" ] && [[ "$port" =~ ^[0-9]{1,5}$ ]] && [[ "$host" != \[* ]] || return 0 # left to curl
  command -v timeout >/dev/null 2>&1 || return 0
  timeout "$2" bash -c ': <>"/dev/tcp/$1/$2"' _ "$host" "$port" 2>/dev/null
} # ci_cache_connects
ci_cache_healthy() { # url: 0 when it is the runner cache; prints its answer otherwise
  # The runner starts only after this answer, so a missing cache must cost
  # little: nothing listening (curl 7, refused) is an answer at once, a port
  # the host's firewall drops gives up after 1 s per try, and a cache that
  # accepts but does not answer gets two tries, not three.
  local body= rc
  for _ in 1 2; do
    rc=0
    body="$(curl -fsS --connect-timeout 1 --max-time 2 "${1}healthz" 2>/dev/null)" || { rc=$?; body=; }
    [ "$body" = "platinum-runner-cache ok" ] && return 0
    [ -n "$body" ] || [ "$rc" = 7 ] && break
    sleep 0.3
  done
  printf '%s' "$body"
  return 1
} # ci_cache_healthy
ci_cache_vsock() { # gw port: prints the relayed URL once it answers
  [ "${CI_RUNNER_CACHE_VSOCK:-1}" != 0 ] && [ -e "$ROOT/dev/vsock" ] || return 1
  command -v socat >/dev/null 2>&1 || return 1
  local gw="$1" port="$2" src pid
  src="$(ip -4 route get "$gw" 2>/dev/null | awk '{ for (i = 1; i < NF; i++) if ($i == "src") { print $(i + 1); exit } }')"
  [[ "$src" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] || return 1
  setsid socat "TCP-LISTEN:$port,bind=$src,reuseaddr,fork,backlog=256" "VSOCK-CONNECT:2:${CI_RUNNER_CACHE_VSOCK_PORT:-18060}" \
    </dev/null >/dev/null 2>&1 &
  pid=$!
  if ci_cache_healthy "http://$src:$port/" >/dev/null; then
    echo "http://$src:$port/"
    return 0
  fi
  kill "$pid" 2>/dev/null || true
  echo "run-job: no runner cache over vsock; trying the bridge" >&2
  return 1
} # ci_cache_vsock
ci_runner_cache() {
  [ "${CI_RUNNER_CACHE:-1}" != 0 ] || { echo "run-job: CI_RUNNER_CACHE=0: no runner cache probe; actions/cache goes to GitHub" >&2; return 0; }
  command -v curl >/dev/null 2>&1 || return 0
  local url="${CI_RUNNER_CACHE_URL:-}" gw port="${CI_RUNNER_CACHE_PORT:-7470}" ok=0 vs
  if [ -z "$url" ]; then
    gw="$(ip -4 route show default 2>/dev/null | awk '{ for (i = 1; i < NF; i++) if ($i == "via") { print $(i + 1); exit } }')"
    [[ "$gw" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] || return 0
    url="http://$gw:$port/"
    if vs="$(ci_cache_vsock "$gw" "$port")"; then url="$vs"; fi
  fi
  url="${url%/}/"
  local connect_s="${CI_RUNNER_CACHE_CONNECT_S:-0.3}"
  [ -n "${CI_RUNNER_CACHE_CONNECT_S:-}" ] || [ "${CI_RUNNER_CACHE:-}" != 1 ] || connect_s=2
  if ! ci_cache_connects "$url" "$connect_s"; then
    echo "run-job: no runner cache at $url (no connect in $connect_s s); actions/cache goes to GitHub" >&2
    return 0
  fi
  # Only this exact answer (apps/runner-cache, HEALTHY): it says the cache
  # passes artifact calls on to GitHub. Anything else on the port, an older
  # cache that does not, must not become the job's results URL.
  local body=
  if body="$(ci_cache_healthy "$url")"; then ok=1; fi
  if [ "$ok" != 1 ]; then
    if [ -n "$body" ]; then
      echo "run-job: $url is not the runner cache (healthz: ${body:0:60}); results go to GitHub" >&2
    else
      echo "run-job: no runner cache at $url; actions/cache goes to GitHub" >&2
    fi
    return 0
  fi
  printf '%s\n' "CUSTOM_ACTIONS_RESULTS_URL=$url" "ACTIONS_RESULTS_URL=$url" >> .env
  # shellcheck disable=SC2034 # read by the scripts sourced below
  CI_CACHE_URL="$url"
  echo "run-job: runner cache at $url" >&2
}
ci_runner_cache || echo "run-job: warn: runner cache setup failed; continuing without it" >&2
ci_trace cache_probe

# Git warm cache (run-job.git.sh): the runner's git template, whose
# checkout fetch asks the runner cache for the job's repository's mirror.
# Nothing is downloaded here. Never fatal.
if [ -f "$ROOT/opt/ci/run-job.git.sh" ]; then
  # shellcheck source=/dev/null
  . "$ROOT/opt/ci/run-job.git.sh"
fi

# Action archive cache (run-job.actions.sh): this repository's recent action
# tarballs from the runner cache into ACTIONS_RUNNER_ACTION_ARCHIVE_CACHE, in
# the background, and what the runner resolves reported back; release
# downloads through the cache. Never fatal.
if [ -f "$ROOT/opt/ci/run-job.actions.sh" ]; then
  # shellcheck source=/dev/null
  . "$ROOT/opt/ci/run-job.actions.sh"
fi

# Package archive steering (run-job.archive.sh): in the background, plain
# HTTP for the Ubuntu archive addresses that are nearly dead from this host
# goes to the fast ones; the job-started hook waits (bounded) for it and logs
# the decision in the job's log. Before the sticky disk (which chains its
# hook). Never fatal.
if [ -f "$ROOT/opt/ci/run-job.archive.sh" ]; then
  # shellcheck source=/dev/null
  . "$ROOT/opt/ci/run-job.archive.sh"
fi
ci_trace hooks

# /tmp on the VM's root disk. The guest mounts /tmp from a small loop-backed
# file, separate from the root disk; GitHub's runners keep /tmp on the root
# disk, and test suites that write worktrees or databases under /tmp fill the
# small one ("ENOSPC ... mkdtemp '/tmp/...'") with tens of GB free on /. So
# a directory on the root disk is bind-mounted over /tmp, what was in /tmp
# copied in first. Only when /tmp is its own, smaller filesystem; never fatal.
ci_tmp_on_root() {
  command -v findmnt >/dev/null 2>&1 || return 0
  local tsrc rsrc tsize rsize dir="$ROOT/var/ci-tmp"
  tsrc="$(findmnt -no SOURCE "$ROOT/tmp" 2>/dev/null)" || return 0
  rsrc="$(findmnt -no SOURCE "$ROOT/" 2>/dev/null)" || return 0
  [ -n "$tsrc" ] && [ "$tsrc" != "$rsrc" ] || return 0
  tsize="$(df -P -B1 "$ROOT/tmp" 2>/dev/null | awk 'NR==2{print $2}')"
  rsize="$(df -P -B1 "$ROOT/" 2>/dev/null | awk 'NR==2{print $2}')"
  [ -n "$tsize" ] && [ -n "$rsize" ] && [ "$tsize" -lt "$rsize" ] || return 0
  mkdir -p "$dir" || return 1
  cp -a "$ROOT/tmp/." "$dir/" 2>/dev/null || true
  chmod 1777 "$dir" || return 1 # after the copy, which brings /tmp's own mode
  mount --bind "$dir" "$ROOT/tmp" || return 1
  echo "run-job: /tmp now on the root disk ($((rsize / 1073741824)) GB filesystem, was $((tsize / 1073741824)) GB)" >&2
}
ci_tmp_on_root || echo "run-job: warn: /tmp left on its own filesystem" >&2
ci_trace tmp

# Socket buffers and congestion control as on GitHub's runner
# (/etc/sysctl.d/60-ci-net.conf, recipe.ts TCP_SYSCTL). The guest's init
# does not read sysctl.d, so it is applied here. Never fatal; only in a VM.
ci_net_sysctl() {
  [ -z "$ROOT" ] || return 0
  [ -f /etc/sysctl.d/60-ci-net.conf ] && command -v sysctl >/dev/null 2>&1 || return 0
  sysctl -q -p /etc/sysctl.d/60-ci-net.conf >/dev/null
}
ci_net_sysctl || echo "run-job: warn: TCP settings not applied; the kernel's defaults stay" >&2
ci_trace sysctl

# Congestion control: cubic, the kernel's and GitHub's default, for
# everything but traffic leaving through the default route, which gets BBR
# (uploads over a lossy path). A global BBR also applied to loopback, where
# its larger window grows each socket's send buffer to the tcp_wmem cap: a
# stalled local reader then let a server queue 2-3 times what it does on
# GitHub. Never fatal. Under RUN_JOB_ROOT only with a stubbed ip.
ci_route_bbr() {
  [ -z "$ROOT" ] || [ "$(command -v ip 2>/dev/null)" = "$ROOT/bin/ip" ] || return 0
  command -v ip >/dev/null 2>&1 || return 0
  local fam r
  for fam in -4 -6; do
    while IFS= read -r r; do
      [ -n "$r" ] || continue
      [[ " $r " == *" congctl "* ]] && continue
      # shellcheck disable=SC2086 # the route's own words, split on purpose
      ip "$fam" route replace $r congctl bbr || return 1
    done < <(ip "$fam" route show default 2>/dev/null)
  done
}
ci_route_bbr || echo "run-job: warn: BBR not set on the default route; uploads use cubic" >&2
ci_trace bbr

# Loopback receive buffers (loopback-rcvbuf.py): the VM's 6.8 kernel
# autotunes a receive buffer much faster than GitHub's 6.17, so a local
# reader that stops let a server queue 30-50 MB through a two-hop local
# proxy, against 6-8 MB on GitHub. A cgroup sock_ops program sets SO_RCVBUF
# on TCP connections whose two ends are local; every other connection keeps
# autotuning. Never fatal. Under RUN_JOB_ROOT only with a stubbed python3.
ci_loopback_rcvbuf() {
  [ -z "$ROOT" ] || [ "$(command -v python3 2>/dev/null)" = "$ROOT/bin/python3" ] || return 0
  [ -f "$ROOT/opt/ci/loopback-rcvbuf.py" ] || return 1
  python3 "$ROOT/opt/ci/loopback-rcvbuf.py" 262144
}
( ci_loopback_rcvbuf || echo "run-job: warn: loopback receive buffers left to autotuning" >&2 ) &
RCVBUF_PID=$!
ci_trace rcvbuf

# The root disk is thrown away with the VM: no journal barriers, and a
# longer commit interval. Never fatal; only in a VM.
if [ -z "$ROOT" ]; then
  mount -o remount,barrier=0,commit=60 / 2>/dev/null || echo "run-job: warn: root disk remount failed" >&2
fi
ci_trace remount

# buildkitd.default.toml on stdin with $1 (host[:port]) as docker.io's only
# mirror and, with $2 = http, plain http for that host. Without $1 the mirror
# comes out, up to its closing bracket if it is on several lines. All else stays.
ci_buildkit_mirror() {
  awk -v m="$1" -v http="$2" '
    function head(h) { return "[registry.\"" h "\"]" }
    skip { if (/\]/) skip = 0; next }
    /^[[:space:]]*\[/ {
      print; sec = $0; gsub(/^[[:space:]]+|[[:space:]]*(#.*)?$/, "", sec)
      if (m != "" && sec == head("docker.io")) { print "  mirrors = [\"" m "\"]"; hub = 1 }
      if (http == "http" && sec == head(m)) { print "  http = true"; plain = 1 }
      next
    }
    sec == head("docker.io") && /^[[:space:]]*mirrors[[:space:]]*=/ { if (!/\]/) skip = 1; next }
    http == "http" && sec == head(m) && /^[[:space:]]*http[[:space:]]*=/ { next }
    { print }
    END {
      if (m != "" && !hub) print head("docker.io") "\n  mirrors = [\"" m "\"]"
      if (http == "http" && !plain) print head(m) "\n  http = true"
    }'
}

# The Docker Hub mirror (recipe.ts PT_DOCKER_MIRROR) answers only on its host
# (elsewhere each pull first waits ~30 s): out of daemon.json and BuildKit's
# config without CI_DOCKER_MIRROR, that value with it; CI_DOCKER_MIRROR_ALL=1
# also writes them where they are missing (http:// as insecure). Never fatal.
ci_docker_mirror() {
  local dj="$ROOT/etc/docker/daemon.json" bk="$ROOT/home/runner/.docker/buildx/buildkitd.default.toml"
  local mirror="${CI_DOCKER_MIRROR:-}" all="${CI_DOCKER_MIRROR_ALL:-}" changed=0 out insecure=""
  mirror="${mirror%/}"
  if [ -n "$mirror" ] && [ "$all" = 1 ] && [ ! -s "$dj" ] && command -v jq >/dev/null 2>&1; then
    mkdir -p "$(dirname "$dj")" && printf '{}\n' > "$dj" || return 1
  fi
  if [ -s "$dj" ]; then
    command -v jq >/dev/null 2>&1 || { echo "run-job: warn: no jq; daemon.json mirror left as built" >&2; return 0; }
    if [ -n "$mirror" ]; then
      if [ "$all" = 1 ] && [[ "$mirror" =~ ^http://([^/]+)$ ]]; then insecure="${BASH_REMATCH[1]}"; fi
      out="$(jq --arg m "$mirror" --arg h "$insecure" '. as $o | ."registry-mirrors"=[$m]
        | if $h>"" then ."insecure-registries"=((."insecure-registries"//[])+[$h]|unique) else . end | if .==$o then empty else . end' "$dj")" || return 1
    else
      out="$(jq 'if has("registry-mirrors") then del(."registry-mirrors") else empty end' "$dj")" || return 1
    fi
    # Rewritten in place, so the file keeps its owner and mode.
    if [ -n "$out" ]; then printf '%s\n' "$out" > "$dj"; changed=1; fi
  fi
  # BuildKit's mirror: buildx gives this file to a docker-container builder it
  # creates without a configuration of its own, as docker/setup-buildx-action's
  # is. A template's is kept when offered, since the build put the host and its
  # CA there; with CI_DOCKER_MIRROR_ALL it is this mirror, also where the
  # template has no file. The first line of one written here names its mirror.
  local ours="# Written by run-job.sh for " was="" host="${mirror#*://}"
  [ ! -f "$bk" ] || was="$(sed -n "1s|^$ours||p" "$bk")"
  if [ -n "$mirror" ] && [ "$all" = 1 ] && [[ "$host" =~ ^[A-Za-z0-9.:-]+$ ]]; then
    if [ ! -s "$bk" ]; then
      mkdir -p "$(dirname "$bk")" && printf '%s%s\n' "$ours" "$host" > "$bk" || return 1
      if [ -z "$ROOT" ]; then chown runner:runner "$ROOT/home/runner/.docker" "$(dirname "$bk")" "$bk" || true; fi
    fi
    out="$(ci_buildkit_mirror "$host" "${mirror%%://*}" < "$bk")" || return 1
    printf '%s\n' "$out" > "$bk"
  elif [ -z "$mirror" ] && [ -n "$was" ]; then
    rm -f "$bk"
  elif [ -z "$mirror" ] && [ -f "$bk" ]; then
    out="$(ci_buildkit_mirror "" "" < "$bk")" || return 1
    printf '%s\n' "$out" > "$bk"
  fi
  # A dockerd that is already up reloads registry-mirrors on SIGHUP.
  if [ "$changed" = 1 ] && [ -z "$ROOT" ] && pgrep -x dockerd >/dev/null 2>&1; then
    pkill -HUP -x dockerd || true
  fi
  return 0
}
ci_docker_mirror || echo "run-job: warn: docker mirror setup failed; continuing" >&2
unset CI_DOCKER_MIRROR CI_DOCKER_MIRROR_ALL
ci_trace docker_config

# The VM apt's proxy on the host: see infra/scripts/install-apt-proxy.sh.
ci_apt_proxy() {
  local p="${CI_APT_PROXY:-}" conf="$ROOT/etc/apt/apt.conf.d/00platinum-apt-proxy" d="$ROOT/opt/ci/bin/apt-proxy-detect"
  p="${p%/}"; rm -f "$conf"
  [ -n "$p" ] || return 0
  [[ "$p" =~ ^http://([A-Za-z0-9.-]{1,80}):([0-9]{1,5})$ ]] || { echo "run-job: bad CI_APT_PROXY ignored" >&2; return 0; }
  [ -d "${conf%/*}" ] && mkdir -p "${d%/*}" || return 0
  cat > "$d.new" <<DETECT || return 1
#!/bin/bash
# apt's Proxy-Auto-Detect (run-job.sh)
h=\${1#http://}; h=\${h%%[/:]*}
case \$h in
  archive.ubuntu.com|[a-z][a-z].archive.ubuntu.com|security.ubuntu.com|deb.debian.org|security.debian.org)
    [ "\$(curl -sm1 -o /dev/null -w '%{http_code}' $p/acng-report.html)" = 200 ] && echo $p/ && exit ;;
esac
echo DIRECT
DETECT
  chmod 0755 "$d.new" && mv -f "$d.new" "$d" || return 1
  printf '%s\n' 'Acquire::http::Proxy-Auto-Detect "/opt/ci/bin/apt-proxy-detect";' 'Acquire::https::Proxy "DIRECT";' > "$conf" || return 1
  echo "run-job: apt proxy $p" >&2
}
ci_apt_proxy || echo "run-job: warn: apt proxy setup failed; apt goes direct" >&2
unset CI_APT_PROXY

# Warm template images: OCI archives a warm template carries under
# /opt/ci/warm/images (no Docker daemon runs in a template build). Each one
# is loaded into this job's daemon, in file name order, then deleted, so the
# disk holds the image as a pull would have left it. Run in the background
# once the daemon answers: a step that needs an image before its load is done
# pulls it, as it would without a warm template, unless it runs
# /opt/ci/bin/wait-warm-images first. While the loads run,
# /run/ci/warm-images.loading exists; when they end (loaded or not),
# warm-images.done holds the summary and .loading is gone. Never fatal.
ci_warm_images_mark() {
  local run="$ROOT/run/ci"
  mkdir -p "$run" && chmod 0711 "$run" || return 1
  rm -f "$run/warm-images.done"
  : > "$run/warm-images.loading" && chmod 0644 "$run/warm-images.loading"
}
ci_warm_images() {
  local dir="$ROOT/opt/ci/warm/images" log="$ROOT/var/log/ci-warm-images.log" run="$ROOT/run/ci" f n=0 t0=$SECONDS line
  [ -d "$dir" ] || return 0
  [ -e "$run/warm-images.loading" ] || ci_warm_images_mark || true
  for f in "$dir"/*.tar; do
    [ -f "$f" ] || continue
    if docker load -q -i "$f" >>"$log" 2>&1; then n=$((n + 1)); else echo "run-job: warn: ${f##*/} did not load" >>"$log"; fi
    rm -f "$f"
  done
  line="$n loaded in $((SECONDS - t0)) s"
  echo "run-job: $n warm template image(s) loaded in $((SECONDS - t0)) s" >>"$log"
  { printf '%s\n' "$line" > "$run/warm-images.done.tmp" && chmod 0644 "$run/warm-images.done.tmp" && mv -f "$run/warm-images.done.tmp" "$run/warm-images.done"; } 2>/dev/null || true
  rm -f "$run/warm-images.loading"
}

# Sticky disk (run-job.sticky.sh): when the control plane mounted one,
# Docker's data root goes on it, so images and BuildKit's cache persist
# across jobs. Without one (or without the script) nothing changes.
STICKY=0
DOCKERD_ARGS=()
DOCKERD_PID=
if [ -f "$ROOT/opt/ci/run-job.sticky.sh" ]; then
  # shellcheck source=/dev/null
  . "$ROOT/opt/ci/run-job.sticky.sh"
  if ci_sticky_setup; then
    STICKY=1
    DOCKERD_ARGS=(--data-root "$CI_STICKY_DATA_ROOT")
  fi
fi
ci_trace sticky

# Jobs with `services:` and any `docker` step need the daemon. Started here
# but not waited for: the runner starts alongside it (it takes seconds to
# connect and be handed a job, the daemon about one), and the job-started
# hook installed below holds the job's first step until the daemon answers.
READY_DIR="$ROOT/run/ci-docker"
rm -rf "$READY_DIR"
mkdir -p "$READY_DIR"
chmod 0755 "$READY_DIR"
DOCKERD_FD=
if mkfifo -m 0600 "$READY_DIR/.dockerd" 2>/dev/null; then exec {DOCKERD_FD}<>"$READY_DIR/.dockerd" || DOCKERD_FD=; fi
mkfifo -m 0666 "$READY_DIR/ready.fifo" 2>/dev/null || true
ci_dockerd_log() {
  local l
  while IFS= read -r l; do
    printf '%s\n' "$l"
    case "$l" in *"API listen on "*) [ -z "$DOCKERD_FD" ] || printf 'up\n' >&"$DOCKERD_FD"; exec cat ;; esac
  done
  [ -z "$DOCKERD_FD" ] || printf 'end\n' >&"$DOCKERD_FD"
}
if ! { [ -e "$ROOT/var/run/docker.sock" ] && docker info >/dev/null 2>&1; }; then
  dockerd ${DOCKERD_ARGS[@]+"${DOCKERD_ARGS[@]}"} > >(exec >"$ROOT/var/log/dockerd.log" 2>&1; ci_dockerd_log) 2>&1 &
  DOCKERD_PID=$!
fi
ci_trace dockerd_spawned

# `sudo -u runner` drops this process's environment; the runner reads extra
# variables from its .env. The image's baseline first, then what is already
# there (the cache's results URL, the hooks above), so that wins.
{ cat "$ROOT/opt/ci/runner-base.env" 2>/dev/null || true; cat .env 2>/dev/null || true; } > .env.new
mv .env.new .env
# A warm template's pnpm store, prebuilt on the root disk, where `pnpm
# install` hardlinks from it: only when the directory exists and nothing
# above chose a store. A step's own store-dir wins.
WARM_STORE=/opt/ci/warm/pnpm-store
if [ -d "$ROOT$WARM_STORE" ] && ! grep -q '^npm_config_store_dir=' .env; then
  echo "npm_config_store_dir=$WARM_STORE" >> .env
fi

# ESLint result cache (run-job.eslint.sh): the preload in the job's
# NODE_OPTIONS, after the base environment so it adds to the image's own.
# Never fatal.
if [ -f "$ROOT/opt/ci/run-job.eslint.sh" ]; then
  # shellcheck source=/dev/null
  . "$ROOT/opt/ci/run-job.eslint.sh"
fi

# ACTIONS_RUNNER_HOOK_JOB_STARTED, first in the chain: waits (bounded) for
# the daemon started above, then runs the hook it replaced. Last to be
# installed, after the base environment is merged in, so it sees them all.
docker_hook() {
  local hook="$READY_DIR/job-started.sh" prev
  prev="$(sed -n 's/^ACTIONS_RUNNER_HOOK_JOB_STARTED=//p' .env | tail -n 1)"
  cat > "$hook" <<HOOK || return 1
#!/bin/bash
if [ ! -e '$READY_DIR/ready' ]; then
  if [ -p '$READY_DIR/ready.fifo' ] && exec 3<>'$READY_DIR/ready.fifo'; then
    [ -e '$READY_DIR/ready' ] || read -r -t 60 -u 3 _ || true
    exec 3>&-
  else
    for _ in \$(seq 600); do [ -e '$READY_DIR/ready' ] && break; sleep 0.1; done
  fi
fi
[ -e '$READY_DIR/ready' ] || echo "Docker: the daemon is not answering yet; steps that use it may fail"
prev='$prev'
if [ -n "\$prev" ] && [ -f "\$prev" ]; then exec bash "\$prev"; fi
exit 0
HOOK
  chmod 0755 "$hook"
  { grep -v '^ACTIONS_RUNNER_HOOK_JOB_STARTED=' .env || true; } > .env.hook && mv -f .env.hook .env
  printf 'ACTIONS_RUNNER_HOOK_JOB_STARTED=%s\n' "$hook" >> .env
}
# Only for a daemon started here: one already answering needs no wait.
if [ -n "$DOCKERD_PID" ]; then
  docker_hook || echo "run-job: warn: docker wait hook not installed; a step may run before dockerd answers" >&2
fi
if [ -z "$ROOT" ]; then chown runner:runner .env; fi
chmod 0600 .env
ci_trace env
[ -n "$DOCKERD_PID" ] || wait "$RCVBUF_PID" 2>/dev/null || true

# In the background, where bash would ignore SIGINT and SIGQUIT for it (and
# every step would inherit that) unless reset. The JIT config goes in the
# environment the runner reads its arguments from (ACTIONS_RUNNER_INPUT_*),
# not in argv, which any process (a job's steps among them) can read from
# /proc/<pid>/cmdline.
ci_trace_runner() {
  local l
  while IFS= read -r l || [ -n "$l" ]; do
    printf '%s\n' "$l"
    case "$l" in
      *"Listening for Jobs"*) ci_trace runner.listening ;;
      *"Running job:"*) ci_trace runner.job ;;
    esac
  done
}
( trap - INT QUIT; export ACTIONS_RUNNER_INPUT_JITCONFIG="$JITCONFIG"
  exec sudo --preserve-env=ACTIONS_RUNNER_INPUT_JITCONFIG -u runner -H ./run.sh ) > >(ci_trace_runner) &
RUNNER_PID=$!
unset JITCONFIG
ci_trace runner_exec

# A daemon that never answers means no job here: the runner is stopped
# before it can finish one, so the job waits for another VM.
ci_dockerd_wait() {
  local end=$((SECONDS + 60)) said
  [ -n "$DOCKERD_PID" ] || return 0 # answering already
  while :; do
    said=
    if [ -n "$DOCKERD_FD" ]; then read -r -t 1 -u "$DOCKERD_FD" said || true; else sleep 0.1; fi
    docker info >/dev/null 2>&1 && return 0
    [ "$said" != end ] && [ "$SECONDS" -lt "$end" ] || return 1
  done
}
dockerd_up=0
ci_dockerd_wait && dockerd_up=1
ci_trace dockerd_ready
if [ "$dockerd_up" != 1 ]; then
  echo "run-job: dockerd did not come up" >&2
  tail -n 40 "$ROOT/var/log/dockerd.log" >&2 || true
  pkill -TERM -P "$RUNNER_PID" 2>/dev/null || true
  kill -TERM "$RUNNER_PID" 2>/dev/null || true
  if [ -z "$ROOT" ]; then pkill -TERM -x Runner.Listener 2>/dev/null || true; fi
  wait "$RUNNER_PID" 2>/dev/null || true
  exit 3
fi
# What "this job never used Docker" is measured against (run-job.sticky.sh):
# before the hook lets the job's first step run.
if [ "$STICKY" = 1 ]; then ci_sticky_baseline || true; fi
# The warm template's images, without a sticky disk only: a sticky data root
# keeps the images earlier jobs pulled, and a load would count as this job
# using Docker, so every job would commit the disk. The marker goes down
# before the first step can run, the loads after it.
if [ "$STICKY" = 0 ] && [ -d "$ROOT/opt/ci/warm/images" ]; then
  ci_warm_images_mark || echo "run-job: warn: warm image marker not written; wait-warm-images will not wait" >&2
  ( ci_warm_images ) </dev/null >/dev/null 2>&1 &
fi
wait "$RCVBUF_PID" 2>/dev/null || true
touch "$READY_DIR/ready"
{ [ -p "$READY_DIR/ready.fifo" ] && printf 'ready\n' 3<>"$READY_DIR/ready.fifo" >&3; } 2>/dev/null || true
ci_trace ready

rc=0
wait "$RUNNER_PID" || rc=$?
ci_trace runner_exit
# With a sticky disk this script outlives the runner: Docker is stopped and
# the disk committed before the controller sees the exit and deletes the VM.
if [ "$STICKY" = 1 ]; then ci_sticky_finish "$rc" "$DOCKERD_PID" || true; fi
exit "$rc"
