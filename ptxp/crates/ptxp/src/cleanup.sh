# The box's own cleanup ([`cleanup.rs`], docs/internal/ptxp.md "Box
# cleanup"): finished worktrees, package-manager caches, dangling Docker.
# `ptxp agent` runs it by itself, as dev, at the lowest CPU and IO priority.
# The header sets MODE (plan|apply), WORK, AGE_MIN, AGE_OTHER_MIN, CACHES,
# DOCKER_ALL, STORES, ALLOW, ALLOW_ALL and CHECKOUTS (the checkout list
# workscan.rs found without walking /work), and starts with pace.sh.
#
# Nothing with work in it is removed, whoever made it and wherever it lives:
# a linked worktree goes only when it is on this box's own disk (never a
# shared or network filesystem: another box may be in it), clean (no change,
# no untracked file, no ignored file but build output, links out of it and
# copies of the main worktree's files), its HEAD is on a remote, no process
# runs in it, holds a file open in it or mounts it into a container, and it
# is untouched for AGE_MIN (in a folder coding agents make worktrees in) or
# AGE_OTHER_MIN (anywhere else). Its branch stays. apply checks every item
# again right before it removes it (and, without ALLOW_ALL, removes only
# what plan listed in ALLOW).
#
# Output, one item per line: kind TAB action TAB path TAB kb TAB files TAB reason.
# Test hooks (never this computer's sudo, Docker, package managers or
# filesystems): PTXP_CLEAN_CWDS, PTXP_CLEAN_SHARED, PTXP_CLEAN_NO_SUDO,
# PTXP_CLEAN_NO_DOCKER, PTXP_CLEAN_LOCAL_FS, PTXP_CLEAN_STORE,
# PTXP_CLEAN_CACHE_DIRS, PTXP_CLEAN_CACHE_MIN_KB, PTXP_CLEAN_PM_BUSY.
set -u
# PTXP_GIT_GUARD=0: this pass removes only worktrees it checked are clean and
# pushed; the git safety net (gitnet.rs) need not copy their build output.
export GIT_OPTIONAL_LOCKS=0 LC_ALL=C PTXP_GIT_GUARD=0
emit() { printf '%s\t%s\t%s\t%s\t%s\t%s\n' "$1" "$2" "$3" "${4:-}" "${5:-}" "${6:-}"; }
kb() { du -sk "$1" 2>/dev/null | awk '{print $1+0; exit}'; }
nfiles() { find "$1" -xdev 2>/dev/null | wc -l | tr -d ' '; }
allowed() { [ "$MODE" = plan ] || [ "${ALLOW_ALL:-0}" = 1 ] || printf '%s\n' "$ALLOW" | grep -qxF "$1"; }
oneline() { printf '%s' "$1" | tr '\t\n' '  ' | cut -c1-200; }
dfline() {
  u=$(df -Pk / 2>/dev/null | awk 'NR==2{print $3"\t"$4}')
  i=$(df -Pi / 2>/dev/null | awk 'NR==2{print $3}')
  emit df "$1" / "$u" "$i"
}
dfline before

# This box's own disk, not a filesystem shared with other boxes or hosts.
local_fs() {
  [ "${PTXP_CLEAN_LOCAL_FS:-0}" = 1 ] && return 0
  t=$(findmnt -n -o FSTYPE -T "$1" 2>/dev/null | head -n 1)
  [ -n "$t" ] || t=$(stat -f -c %T "$1" 2>/dev/null)
  case "$t" in
    '') return 1 ;;
    fuse*|nfs*|cifs|smb*|9p|virtiofs|ceph*|glusterfs|lustre|afs|davfs|sshfs) return 1 ;;
  esac
  return 0
}

# Where processes are: every process's cwd and open files (other users'
# through sudo when it asks nothing), and what running containers mount.
CWDS=$(mktemp "${TMPDIR:-/tmp}/ptxp-clean.XXXXXX")
trap 'rm -f "$CWDS" "$CWDS.wt" "$CWDS.repos" "$CWDS.cmd"' EXIT
procs='for p in /proc/[0-9]*; do readlink "$p/cwd"; for f in "$p"/fd/*; do readlink "$f"; done; done 2>/dev/null | grep "^/" | sort -u'
sh -c "$procs" > "$CWDS" 2>/dev/null
if [ "${PTXP_CLEAN_NO_SUDO:-0}" != 1 ] && sudo -n true 2>/dev/null; then
  sudo -n sh -c "$procs" >> "$CWDS" 2>/dev/null
fi
D=
if [ "${PTXP_CLEAN_NO_DOCKER:-0}" != 1 ] && command -v docker >/dev/null 2>&1; then
  if docker info >/dev/null 2>&1; then D=docker
  elif sudo -n docker info >/dev/null 2>&1; then D="sudo -n docker"; fi
fi
if [ -n "$D" ]; then
  ids=$($D ps -q 2>/dev/null)
  [ -n "$ids" ] && $D inspect -f '{{range .Mounts}}{{.Source}}{{"\n"}}{{end}}' $ids 2>/dev/null | grep '^/' >> "$CWDS"
fi
[ -n "${PTXP_CLEAN_CWDS:-}" ] && printf '%s\n' "$PTXP_CLEAN_CWDS" >> "$CWDS"
in_use() { awk -v w="$1" '$0 == w || index($0, w "/") == 1 { f = 1 } END { exit !f }' "$CWDS"; }

# A folder coding agents make worktrees in, whichever agent: a `worktrees`
# folder under a dot-folder (.claude, .codex, .cursor, .agents, .opencode,
# …), `.worktrees`, or a workspace manager's (conductor). Only the age differs.
agent_wt() {
  case "$1" in */.*/worktrees/*|*/.worktrees/*|*/conductor/workspaces/*|*/.conductor/*) return 0 ;; esac
  return 1
}
# Ignored paths a clean worktree may hold and still go: build output and
# caches of any toolchain (all rebuilt by the next install or build).
junk() {
  b=${1%/}; b=${b##*/}
  case "$b" in
    node_modules|.pnpm-store|.yarn|.next|.turbo|.nx|dist|build|out|target|coverage|.vite|.cache|.parcel-cache|.svelte-kit|.nuxt|.output|.expo|.angular|.docusaurus|.vercel|.wrangler) return 0 ;;
    __pycache__|.pytest_cache|.mypy_cache|.ruff_cache|.tox|.nox|.venv|venv|.eslintcache|.stylelintcache|test-results|playwright-report|storybook-static|.gradle|.dart_tool|_build|deps|zig-cache|.zig-cache|vendor) return 0 ;;
    *.tsbuildinfo|next-env.d.ts|.DS_Store|*.log|*.pyc|*.pyo|*.egg-info) return 0 ;;
  esac
  return 1
}

# An ignored file that is no data of the worktree's own: a link to an
# absolute path outside it (removing the worktree removes the link, never
# its target), or a byte-for-byte copy of the main worktree's file (an env
# file an agent copied in). Compared, never read out.
not_own() {
  case "$1" in */|\"*) return 1 ;; esac
  if [ -L "$wt/$1" ]; then
    t=$(readlink "$wt/$1")
    case "$t" in "$wt"/*) return 1 ;; /*) return 0 ;; *) return 1 ;; esac
  fi
  [ -f "$wt/$1" ] && [ -f "$MAIN/$1" ] && cmp -s "$wt/$1" "$MAIN/$1"
}

age_text() {
  m=$1
  if [ "$m" -eq 1440 ]; then echo day
  elif [ $((m % 1440)) -eq 0 ]; then echo "$((m / 1440)) days"
  elif [ $((m % 60)) -eq 0 ]; then echo "$((m / 60)) hours"
  else echo "$m minutes"; fi
}

# check_wt <worktree> <locked>: 0 when it may go (R says why), else 1 (R: why it stays).
# MAIN: the repository's main worktree.
check_wt() {
  wt=$1
  [ -d "$wt" ] || { R="folder gone (git worktree prune clears it)"; return 1; }
  [ "$2" = 1 ] && { R="locked"; return 1; }
  case "$wt" in "$WORK"/.ptxp-old*) R="in a backup ptxp made of /work"; return 1 ;; esac
  local_fs "$wt" || { R="on a shared filesystem: another box may be in it"; return 1; }
  in_use "$wt" && { R="in use: a process runs in it"; return 1; }
  gd=$(git -C "$wt" rev-parse --absolute-git-dir 2>/dev/null) || { R="not readable by git"; return 1; }
  if agent_wt "$wt"; then age=$AGE_MIN; else age=$AGE_OTHER_MIN; fi
  # Before git status, which may refresh the index.
  if [ "$age" -gt 0 ] && [ -n "$(find "$wt" "$gd/index" "$gd/HEAD" "$gd/logs/HEAD" -prune -mmin -"$age" 2>/dev/null | head -n 1)" ]; then
    R="touched in the last $(age_text "$age")"; return 1
  fi
  st=$(git -C "$wt" status --porcelain=v1 --ignored=traditional --untracked-files=normal 2>/dev/null) || { R="git status failed"; return 1; }
  dirty=0; keep=
  while IFS= read -r sl; do
    case "$sl" in
      '') ;;
      '!! '*) p=${sl#!! }; junk "$p" || not_own "$p" || keep=$p ;;
      *) dirty=1 ;;
    esac
  done <<EOF
$st
EOF
  [ "$dirty" = 1 ] && { R="uncommitted changes"; return 1; }
  [ -n "$keep" ] && { R="ignored file worth keeping: $keep"; return 1; }
  [ -f "$wt/.gitmodules" ] && { R="has submodules"; return 1; }
  h=$(git -C "$wt" rev-parse -q --verify HEAD 2>/dev/null) || { R="no commit"; return 1; }
  on=$(git -C "$wt" for-each-ref --contains "$h" --count=1 --format='%(refname:short)' refs/remotes 2>/dev/null)
  [ -n "$on" ] || { R="commits not on any remote"; return 1; }
  R="clean, HEAD on $on"
  return 0
}

# Placed folders (placement.sh: bind mounts from the scratch disk) under a
# worktree let go first, so git can delete their mount points; placement's
# next scan frees what they held. The git wrapper does this for a person's
# `git worktree remove`, but this pass runs git past the wrapper.
release() {
  awk -v w="$1" 'index($5, w "/") == 1 { print length($5) "\t" $5 }' /proc/self/mountinfo 2>/dev/null | sort -rn | cut -f2- |
    while IFS= read -r m; do
      if [ "$(id -u)" = 0 ]; then umount -l "$m" 2>/dev/null; elif [ "${PTXP_CLEAN_NO_SUDO:-0}" != 1 ]; then sudo -n umount -l "$m" 2>/dev/null; fi
    done
}

# ── worktrees ────────────────────────────────────────────────────────────────
# Every repository with a checkout under /work and its worktrees, from the
# list workscan.rs read from git's own registry (worktrees made anywhere, by
# any agent, are found through their repository). Without a list (an older
# caller), found the old way.
if [ "${PTXP_CLEAN_SHARED:-0}" = 1 ] || ! local_fs "$WORK"; then
  emit wt keep "$WORK" "" "" "shared /work: other boxes may be in its worktrees"
else
  if [ -n "${CHECKOUTS:-}" ] && [ -f "$CHECKOUTS" ]; then
    cut -f2 "$CHECKOUTS" | awk '!s[$0]++' > "$CWDS.repos"
  else
    find "$WORK" -maxdepth 6 \( -name node_modules -o -name '.ptxp-old*' -o -path "$WORK/.cache" -o -path "$WORK/.recovered" \) -prune -o -name .git -print -prune 2>/dev/null |
      while IFS= read -r g; do git -C "${g%/.git}" rev-parse --path-format=absolute --git-common-dir 2>/dev/null; done | sort -u > "$CWDS.repos"
  fi
  while IFS= read -r common <&3; do
    { git --git-dir="$common" worktree list --porcelain 2>/dev/null; echo; } > "$CWDS.wt" || continue
    # The first entry is the main worktree (or the bare repository): never an item.
    first=1; wt=; locked=0
    while IFS= read -r l <&4; do
      case "$l" in
        'worktree '*) wt=${l#worktree }; locked=0 ;;
        locked|'locked '*) locked=1 ;;
        '')
          if [ -n "$wt" ]; then
            if [ "$first" = 1 ]; then first=0; MAIN=$wt
            elif check_wt "$wt" "$locked" </dev/null; then
              if [ "$MODE" = plan ]; then
                emit wt remove "$wt" "$(kb "$wt")" "$(nfiles "$wt")" "$R"
              elif allowed "$wt"; then
                k=$(kb "$wt"); n=$(nfiles "$wt")
                release "$wt"
                if e=$(git --git-dir="$common" worktree remove "$wt" 2>&1 </dev/null); then emit wt removed "$wt" "$k" "$n" "$R"
                else emit wt failed "$wt" "" "" "$(oneline "$e")"; fi
              fi
            else
              emit wt keep "$wt" "" "" "$R"
            fi
          fi
          wt= ;;
      esac
    done 4< "$CWDS.wt"
    [ "$MODE" = apply ] && git --git-dir="$common" worktree prune 2>/dev/null </dev/null
  done 3< "$CWDS.repos"
fi

# ── package-manager caches ───────────────────────────────────────────────────
real() { (cd "$1" 2>/dev/null && pwd -P); }
# The pnpm store pnpm is set to use (its versioned folder's parent).
CONF=${PTXP_CLEAN_STORE-}
if [ -z "${PTXP_CLEAN_STORE+x}" ]; then
  CONF=${npm_config_store_dir:-${PNPM_STORE_DIR:-}}
  if [ -z "$CONF" ] && command -v pnpm >/dev/null 2>&1; then
    CONF=$(cd / && timeout 20 pnpm store path 2>/dev/null | tail -n 1)
    case "$CONF" in */v[0-9]*) CONF=${CONF%/v[0-9]*} ;; esac
  fi
fi
cr=; [ -n "$CONF" ] && { cr=$(real "$CONF"); [ -n "$cr" ] || cr=$CONF; }

# Every node_modules' store (pnpm writes it to .modules.yaml), read once.
MODS=
mods() {
  [ -n "$MODS" ] && return
  g=; command -v pnpm >/dev/null 2>&1 && [ -z "${PTXP_CLEAN_STORE+x}" ] && g=$(timeout 20 pnpm root -g 2>/dev/null)
  MODS=$(find "$WORK" ${g:+"$g"} -xdev \( -name .git -o -path "$WORK/.cache" \) -prune -o -type d -name node_modules -prune -print 2>/dev/null |
    while IFS= read -r d; do [ -f "$d/.modules.yaml" ] && awk -v d="$d" '/^storeDir:/ { sub(/^storeDir: */, ""); print d "\t" $0 }' "$d/.modules.yaml"; done)
  [ -n "$MODS" ] || MODS=none
}

# A second pnpm store (one an older image or setup made) goes whole when no
# node_modules was installed from it; pnpm keeps each format in its own vN.
for s in $STORES; do
  [ -d "$s" ] || continue
  sr=$(real "$s")
  if [ -n "$cr" ]; then
    case "$cr/" in "$sr"/*) continue ;; esac
    case "$sr/" in "$cr"/*) continue ;; esac
  fi
  local_fs "$s" || { emit store keep "$s" "" "" "on a shared filesystem"; continue; }
  mods
  user=$(printf '%s\n' "$MODS" | awk -F '\t' -v a="$s" -v b="$sr" 'NF == 2 && ($2 == a || index($2, a "/") == 1 || $2 == b || index($2, b "/") == 1) { print $1; exit }')
  if [ -n "$user" ]; then emit store keep "$s" "" "" "used by $user"; continue; fi
  why="a second pnpm store${CONF:+; pnpm uses $CONF}"
  if [ "$MODE" = plan ]; then
    emit store remove "$s" "$(kb "$s")" "$(nfiles "$s")" "$why"
  elif allowed "$s"; then
    k=$(kb "$s"); n=$(nfiles "$s")
    if del_paced "$s"; then emit store removed "$s" "$k" "$n" "$why"
    else emit store failed "$s" "" "" "could not remove all of it"; fi
  fi
done

# Download caches (npm, yarn, bun, uv, pip, Go's build cache) and the pnpm store's unreferenced
# packages: when the disk is filling (CACHES=1), on this box's own disk, at
# least CACHE_MIN_KB, and never while a package manager runs. Each is asked
# where its cache is; the next install fetches what it needs again.
cache_dirs() {
  if [ -n "${PTXP_CLEAN_CACHE_DIRS+x}" ]; then printf '%s\n' "$PTXP_CLEAN_CACHE_DIRS"; return; fi
  c=${npm_config_cache:-}
  [ -z "$c" ] && command -v npm >/dev/null 2>&1 && c=$(cd / && timeout 20 npm config get cache 2>/dev/null)
  [ -n "$c" ] && printf 'npm\t%s\n' "$c/_cacache"
  c=${YARN_CACHE_FOLDER:-}
  if [ -z "$c" ] && command -v yarn >/dev/null 2>&1; then
    case "$(cd / && timeout 20 yarn --version 2>/dev/null)" in 1.*) c=$(cd / && timeout 20 yarn cache dir 2>/dev/null) ;; esac
  fi
  [ -n "$c" ] && printf 'yarn\t%s\n' "$c"
  [ -d "$HOME/.yarn/berry/cache" ] && printf 'yarn\t%s\n' "$HOME/.yarn/berry/cache"
  c=${BUN_INSTALL_CACHE_DIR:-}
  [ -z "$c" ] && command -v bun >/dev/null 2>&1 && c=$(cd / && timeout 20 bun pm cache 2>/dev/null | tail -n 1)
  [ -z "$c" ] && c=${BUN_INSTALL:-$HOME/.bun}/install/cache
  printf 'bun\t%s\n' "$c"
  [ -n "$CONF" ] && printf 'pnpm\t%s\n' "$CONF"
  # Other toolchains' download and build caches, the same way.
  c=${UV_CACHE_DIR:-}; [ -z "$c" ] && command -v uv >/dev/null 2>&1 && c=$(cd / && timeout 20 uv cache dir 2>/dev/null)
  [ -n "$c" ] && printf 'uv\t%s\n' "$c"
  c=${PIP_CACHE_DIR:-}; [ -z "$c" ] && command -v pip3 >/dev/null 2>&1 && c=$(cd / && timeout 20 pip3 cache dir 2>/dev/null)
  [ -n "$c" ] && printf 'pip\t%s\n' "$c"
  c=${GOCACHE:-}; [ -z "$c" ] && command -v go >/dev/null 2>&1 && c=$(cd / && timeout 20 go env GOCACHE 2>/dev/null)
  [ -n "$c" ] && printf 'go\t%s\n' "$c"
}
# An install (or a fetch) running now, by any of them: its cache stays.
# A dev server (`bun run dev`, `npm start`) is no install.
pm_install() {
  awk '{ i = 1; n = $1; sub(/.*\//, "", n); if (n == "node" || n ~ /^python/) { i = 2; n = $2; sub(/.*\//, "", n) }
    if (n == "-m") { i = 3; n = $3 } sub(/(-cli)?\.c?js$/, "", n); s = $(i + 1)
    if (n ~ /^(npx|pnpx|bunx|corepack)$/) f = 1
    else if (n ~ /^(npm|pnpm|bun)$/ && s ~ /^(install|i|add|ci|update|up|upgrade|dlx|exec|x|rebuild|fetch)$/) f = 1
    else if (n ~ /^(yarn|yarnpkg)$/ && (s == "" || s ~ /^(install|add|up|upgrade|dlx)$/)) f = 1
    else if (n == "uv" && s ~ /^(sync|pip|add|lock|run|tool|venv)$/) f = 1
    else if (n ~ /^pip3?$/ && s ~ /^(install|download|wheel)$/) f = 1
    else if (n == "go" && s ~ /^(build|install|test|get|mod|run|vet|generate)$/) f = 1 }
    END { exit !f }'
}
pm_busy() {
  [ -n "${PTXP_CLEAN_PM_BUSY+x}" ] && { [ "$PTXP_CLEAN_PM_BUSY" = 1 ]; return; }
  for p in /proc/[0-9]*; do tr '\0' ' ' < "$p/cmdline" 2>/dev/null; echo; done | pm_install
}
if [ "${CACHES:-0}" = 1 ]; then
  MIN=${PTXP_CLEAN_CACHE_MIN_KB:-524288}
  busy=; pm_busy && busy=1
  seen=
  cache_dirs | while IFS="$(printf '\t')" read -r kind dir; do
    [ -n "$dir" ] && [ -d "$dir" ] || continue
    r=$(real "$dir"); case " $seen " in *" $r "*) continue ;; esac; seen="$seen $r"
    local_fs "$dir" || { emit cache keep "$dir" "" "" "on a shared filesystem"; continue; }
    k=$(kb "$dir")
    [ "${k:-0}" -ge "$MIN" ] || { emit cache keep "$dir" "$k" "" "small"; continue; }
    [ -n "$busy" ] && { emit cache keep "$dir" "$k" "" "a package manager is running"; continue; }
    case "$kind" in pnpm) why="pnpm store: packages no project uses" ;; go) why="go build cache" ;; *) why="$kind download cache" ;; esac
    if [ "$MODE" = plan ]; then emit cache remove "$dir" "$k" "" "$why"; continue; fi
    allowed "$dir" || continue
    if [ "$kind" = pnpm ]; then
      e=$(cd / && timeout 1800 pnpm store prune 2>&1 </dev/null) || { emit cache failed "$dir" "" "" "$(oneline "$e")"; continue; }
    else
      for x in "$dir"/* "$dir"/.[!.]*; do del_paced "$x"; done
    fi
    a=$(kb "$dir"); f=$((k - ${a:-0})); [ "$f" -gt 0 ] || f=0
    emit cache removed "$dir" "$f" "" "$why"
  done
fi

# ── Docker: dangling images and build cache; all unused build cache too
# when the disk is filling (DOCKER_ALL=1). Never a tagged image, a
# container or a volume. ─────────────────────────────────────────────────────
tokb() { awk '{ v = $0; sub(/[A-Za-z]+$/, "", v); u = substr($0, length(v) + 1); m = 1 / 1024
  if (u == "kB" || u == "KB") m = 1000 / 1024; else if (u == "MB") m = 1000000 / 1024; else if (u == "GB") m = 1000000000 / 1024; else if (u == "TB") m = 1000000000000 / 1024
  printf "%d\n", v * m }'; }
if [ -z "$D" ]; then
  emit docker keep "-" "" "" "docker is not running here"
else
  h=$((AGE_MIN / 60)); [ "$h" -gt 0 ] || h=1
  n=$($D images -q -f dangling=true 2>/dev/null | wc -l | tr -d ' ')
  bc=$($D system df --format '{{.Type}}={{.Reclaimable}}' 2>/dev/null | sed -n 's/^Build Cache=//p' | awk '{print $1}')
  all=; [ "${DOCKER_ALL:-0}" = 1 ] && all=-a
  if [ "$MODE" = plan ]; then
    if [ "$n" -gt 0 ]; then emit docker remove "dangling images" "" "$n" "untagged images no container uses, older than ${h}h"
    else emit docker keep "dangling images" "" "" "none"; fi
    case "${bc:-0B}" in 0B|0) emit docker keep "build cache" "" "" "none" ;; *) emit docker remove "build cache" "" "" "${all:+unused }build cache older than ${h}h ($bc reclaimable in all)" ;; esac
  else
    if [ "$n" -gt 0 ] && allowed "dangling images"; then
      a=$($D image prune -f --filter "until=${h}h" 2>&1 </dev/null | sed -n 's/^Total[^0-9]*//p' | tail -n 1)
      emit docker removed "dangling images" "$(printf '%s' "${a:-0B}" | tokb)" "" "reclaimed ${a:-0B}"
    fi
    case "${bc:-0B}" in 0B|0) ;; *)
      if allowed "build cache"; then
        b=$($D builder prune -f $all --filter "until=${h}h" 2>&1 </dev/null | sed -n 's/^Total[^0-9]*//p' | tail -n 1)
        emit docker removed "build cache" "$(printf '%s' "${b:-0B}" | tokb)" "" "reclaimed ${b:-0B}"
      fi ;;
    esac
  fi
fi
[ "$MODE" = apply ] && sync
dfline after
