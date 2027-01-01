# Git warm cache (docs/internal/runner-cache.md). Never fatal. Nothing is
# downloaded at boot or job start: the runner's git template borrows an empty
# mirror and names on-fetch.sh as core.alternateRefsCommand, so only the
# checkout's fetch of the job's repository, with its token, asks the cache.

ci_git_setup() {
  local root="${RUN_JOB_ROOT:-}"
  local mode="${CI_GIT_MIRROR:-}"
  [ "$mode" = 1 ] || [ "$mode" = job ] || return 0
  [ -n "${CI_CACHE_URL:-}" ] || return 0
  command -v git >/dev/null 2>&1 && command -v curl >/dev/null 2>&1 || return 0
  local base="$root/var/lib/ci/git" envf="$root/home/runner/actions-runner/.env"
  local mirror="$base/mirror.git" tpl="$base/template" sys="" log="$root/var/log/ci-git.log"
  rm -rf "$base"
  mkdir -p "$base/incoming" "$root/var/log" || return 1
  git init -q --bare "$mirror" || return 1
  git -C "$mirror" config gc.auto 0

  # The system template plus ours.
  for d in /usr/share/git-core/templates "$(git --exec-path 2>/dev/null)/../../share/git-core/templates"; do
    if [ -d "$d" ]; then sys="$d"; break; fi
  done
  mkdir -p "$tpl"
  if [ -n "$sys" ]; then cp -R "$sys/." "$tpl/" 2>/dev/null || true; fi
  mkdir -p "$tpl/objects/info" "$tpl/hooks"
  printf '%s\n' "$mirror/objects" > "$tpl/objects/info/alternates"
  git config --file "$tpl/config" core.alternateRefsCommand "$base/on-fetch.sh" || return 1
  sed -e "s|@MIRROR@|$mirror|g" -e "s|@TEMPLATE@|$tpl|g" -e "s|@BASE@|$base|g" > "$tpl/hooks/reference-transaction" <<'HOOK'
#!/bin/sh
# run-job.git.sh: once a ref is written, take the mirror's packs and drop the alternate.
mirror='@MIRROR@'
state="$1"
real=0
while read -r old new ref; do
  case "$ref" in refs/*) ;; *) continue ;; esac
  case "$new" in *[!0]*) real=1 ;; esac
done
[ "$state" = committed ] && [ "$real" = 1 ] || exit 0
# Once the checkout asked, the template is the system one again.
if [ -d '@BASE@/claim' ]; then
  rm -f '@TEMPLATE@/objects/info/alternates' '@TEMPLATE@/hooks/reference-transaction' '@TEMPLATE@/config'
fi
git config --unset core.alternateRefsCommand 2>/dev/null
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

  local jobwait="${CI_GIT_JOB_WAIT_S:-30}" relaymax="${CI_GIT_JOB_MAX_DOWNLOAD_MB:-4096}" bridgemax="${CI_GIT_JOB_BRIDGE_MAX_DOWNLOAD_MB:-1024}" url="${CI_CACHE_URL%/}" bridge gw
  [[ "$jobwait" =~ ^[0-9]{1,3}$ ]] || jobwait=30
  [[ "$relaymax" =~ ^[0-9]{1,6}$ ]] || relaymax=4096
  [[ "$bridgemax" =~ ^[0-9]{1,6}$ ]] || bridgemax=1024
  if [ -n "${CI_CACHE_BRIDGE_URL+set}" ]; then
    bridge="${CI_CACHE_BRIDGE_URL%/}"
  elif [ -z "$root" ] && [ -z "${CI_RUNNER_CACHE_URL:-}" ]; then
    gw="$(ip -4 route show default 2>/dev/null | awk '{ for (i = 1; i < NF; i++) if ($i == "via") { print $(i + 1); exit } }')"
    [[ "$gw" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] && bridge="http://$gw:${CI_RUNNER_CACHE_PORT:-7470}"
  fi
  [[ -z "$bridge" || "$bridge" =~ ^https?://[A-Za-z0-9.:-]+$ ]] || bridge=""
  local src="'$url' '' CI_GIT_JOB_BRIDGE_MAX_DOWNLOAD_MB $bridgemax"
  if [ "$bridge" = "$url" ]; then
    src="'$url' bridge CI_GIT_JOB_BRIDGE_MAX_DOWNLOAD_MB $bridgemax"
  elif [ -n "$bridge" ]; then
    src="'$url' relay CI_GIT_JOB_MAX_DOWNLOAD_MB $relaymax '$bridge' bridge CI_GIT_JOB_BRIDGE_MAX_DOWNLOAD_MB $bridgemax"
  fi
  declare -f ci_git_fetch > "$base/fetch.sh" || return 1

  cat > "$base/on-fetch.sh" <<HOOK
#!/bin/bash
alt="\$1"
if [ "\$alt" = '$mirror' ] && [ ! -d '$base/claim' ]; then
  r="\${GITHUB_REPOSITORY_ID:-}" full="\${GITHUB_REPOSITORY:-}" server="\${GITHUB_SERVER_URL:-https://github.com}"
  server="\${server%/}"
  origin="\$(git config --get remote.origin.url 2>/dev/null)"
  origin="\${origin%/}"; origin="\${origin%.git}"
  authz="\$(git config --get "http.\$server/.extraheader" 2>/dev/null)"
  shopt -s nocasematch
  # Only the job's own repository, fetched with a token: the checkout's fetch.
  if [[ "\$r" =~ ^[1-9][0-9]{0,15}\$ && -n "\$full" && "\$origin" == "\$server/\$full" && "\$authz" =~ ^authorization:\ (basic\ [A-Za-z0-9+/]+=*)\$ ]] \\
    && mkdir '$base/claim' 2>/dev/null; then
    hdr="\$(mktemp '$base/incoming/authz.XXXXXX')" \\
      && printf 'x-ci-git-authorization: %s\n' "\${BASH_REMATCH[1]}" > "\$hdr" \\
      && timeout $jobwait bash -c ". '$base/fetch.sh'; ci_git_fetch '$root' \"\\\$1\" \"\\\$2\" $src" _ "\$r" "\$hdr" </dev/null >>'$log' 2>&1
    rm -f "\$hdr"
    if [ -s '$base/done' ]; then
      echo "Git warm cache: \$(cat '$base/done')" >&2
    else
      echo "Git warm cache: no mirror; the checkout fetches from GitHub alone" >&2
    fi
  fi
fi
exec git --git-dir="\$alt" for-each-ref --format='%(objectname)'
HOOK
  chmod 0755 "$base/on-fetch.sh"

  # The runner's: git refuses another user's alternate.
  : >> "$log"
  if [ -z "$root" ]; then chown -R runner:runner "$base" "$log"; fi

  { grep -v '^GIT_TEMPLATE_DIR=' "$envf" 2>/dev/null || true; } > "$envf.git" && mv -f "$envf.git" "$envf" || return 1
  printf '%s\n' "GIT_TEMPLATE_DIR=$tpl" >> "$envf"
  return 0
}

# Repository $2's mirror, token header file $3, from each (URL, name, knob,
# MiB) quad until one answers; the bound is on every listed pack and index.
ci_git_fetch() {
  local root="$1" repo="$2" hdr="$3" need
  shift 3
  local base="$root/var/lib/ci/git"
  local mirror="$base/mirror.git" in="$base/incoming"
  local t0 n=0 bytes=0 refs attempt ok=0 kind name size line own=0 url via knob max code next
  [ -z "$root" ] && [ "$(id -u)" = 0 ] && own=1
  t0="$(date +%s.%N 2>/dev/null || date +%s)"
  while [ "$#" -ge 4 ] && [ "$ok" != 1 ]; do
    url="$1/git/v1" via="${2:+ over the $2}" knob="$3" max="$4"
    shift 4
    next=0 n=0 bytes=0
    rm -f "$in/manifest" "$in"/pack-* 2>/dev/null
    for attempt in 1 2; do
      code="$(curl -sS --max-time 30 -H "@$hdr" -o "$in/manifest" -w '%{http_code}' "$url/manifest?wait=8&repo=$repo" 2>/dev/null)" || code="${code:-000}"
      if [ "$code" != 200 ]; then
        echo "git mirror: no manifest$via (HTTP ${code:-000}, attempt $attempt)"
        [[ "$code" =~ ^4 ]] || next=1
        break
      fi
      [ "$(head -n 1 "$in/manifest")" = "runner-git-mirror 1" ] || { echo "git mirror: bad manifest$via"; break; }
      need="$(awk '$1 == "pack" && $3 ~ /^[0-9]+$/ { s += $3 } END { printf "%.0f", s }' "$in/manifest")"
      if [ "$need" -gt "$((max * 1048576))" ]; then
        echo "git mirror: a download of $((need / 1048576)) MiB (packs and their indexes) is more than $knob=$max$via"
        break
      fi
      ok=1
      while read -r kind name size; do
        [ "$kind" = pack ] || continue
        if ! [[ "$name" =~ ^pack-[0-9a-f]{40}([0-9a-f]{24})?\.(pack|idx)$ && "$size" =~ ^[0-9]+$ ]]; then ok=0; break; fi
        if [ -f "$mirror/objects/pack/$name" ] && [ "$(stat -c %s "$mirror/objects/pack/$name" 2>/dev/null || stat -f %z "$mirror/objects/pack/$name")" = "$size" ]; then continue; fi
        if ! curl -fsS --max-time 600 -H "@$hdr" -o "$in/$name" "$url/pack/$name?repo=$repo" \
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
    # .pack before .idx, refs last.
    for name in "$in"/pack-*.pack "$in"/pack-*.idx; do
      [ -f "$name" ] && mv -f "$name" "$mirror/objects/pack/"
    done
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
