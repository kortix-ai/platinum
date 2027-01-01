# ptxp-cleanup-pass: the box's own cleanup ([`cleanup.rs`], docs/internal/storage-classes.md
# "Housekeeping"): finished worktrees, the build output of idle ones,
# package-manager caches, dangling Docker. `ptxp agent` runs it by itself, as
# dev, at a low CPU and IO priority, holding the scan lock (workscan.rs).
# The header sets MODE (plan|apply), WORK, SCR, AGE_MIN, TRIM_MIN, NOPROC_MIN,
# TRIM_MAIN, CACHES, CACHE_TARGET, DOCKER_ALL, STORES, ALLOW, ALLOW_ALL,
# CHECKOUTS (the checkout list workscan.rs read from git's registry), SEEN and
# AGENT_STARTED (where processes have been), STATE (a folder for this pass's
# cache), CLEANLOG and RULES; then come pace.sh and rebuildable.sh.
#
# Nothing the user cannot get back is ever removed:
#   - A linked worktree (never a main checkout) goes only when it is on this
#     box's own disk (never a shared or network filesystem: another box may
#     be in it), no `keep` rule covers it (`ptxp work keep`), no process runs
#     in it, holds a file open in it, names it on its command line or mounts
#     it into a container, nothing in it changed for AGE_MIN, it is clean (no
#     change, no untracked file, no ignored file but build output, links out
#     of it and copies of the main worktree's files) and its HEAD is on a
#     remote. `git worktree remove` without --force; its branch stays. Every
#     removal is a line in CLEANLOG with the branch and commit, so
#     `git worktree add <path> <branch>` makes it again.
#   - A worktree kept (its work is not saved anywhere else) loses only its
#     rebuildable folders (rebuildable.sh: node_modules, .next, .turbo,
#     target, .venv; ignored by git, no tracked file, not on the scratch disk
#     already), and only once nothing in it changed for TRIM_MIN and no
#     process is in it; with NOPROC_MIN, also once no process has been in it
#     for that long (the disk is nearly full), main checkouts too
#     (TRIM_MAIN). Locked worktrees and `keep` paths are never touched.
#   - Caches are re-downloadable: when their disk is CACHES% full, files
#     nobody used for the longest go first (least recently used), until the
#     disk is at CACHE_TARGET%, never a file used in the last hour or linked
#     from elsewhere (a hard link frees nothing and is someone's install).
#     The pnpm store is pruned by pnpm (it knows what projects use).
# apply checks every item again right before it acts (and, without
# ALLOW_ALL, acts only on what plan listed in ALLOW). Deletions are paced on
# the disk's pressure (pace.sh).
#
# Output, one item per line: kind TAB action TAB path TAB kb TAB files TAB reason.
# Test hooks (never this computer's sudo, Docker, package managers or
# filesystems): PTXP_CLEAN_CWDS, PTXP_CLEAN_SHARED, PTXP_CLEAN_NO_SUDO,
# PTXP_CLEAN_NO_DOCKER, PTXP_CLEAN_LOCAL_FS, PTXP_CLEAN_STORE,
# PTXP_CLEAN_CACHE_DIRS, PTXP_CLEAN_PM_BUSY, PTXP_CLEAN_NOW, PTXP_CLEAN_PCT,
# PTXP_CLEAN_SCR_PCT, PTXP_CLEAN_MOUNTS.
set -u
# PTXP_GIT_GUARD=0: this pass removes only worktrees it checked are clean and
# pushed; the git safety net (gitnet.rs) need not copy their build output.
export GIT_OPTIONAL_LOCKS=0 LC_ALL=C PTXP_GIT_GUARD=0
T=$(printf '\t')
NOW=${PTXP_CLEAN_NOW:-$(date +%s)}
SCR=${SCR:-/scratch}
STATE=${STATE:-${TMPDIR:-/tmp}}
CLEANLOG=${CLEANLOG:-$WORK/.pt/clean.log}
RULES=${RULES:-$WORK/.pt/storage-rules}
TRIM_MIN=${TRIM_MIN:-0}; NOPROC_MIN=${NOPROC_MIN:-0}; TRIM_MAIN=${TRIM_MAIN:-0}
# The scratch disk's own tiers (placed dependencies and build output live on
# its deps filesystem, placement.sh): the same rules, by how full it is.
DEPS=$SCR/deps
SCR_AT=${SCR_AT:-85}; SCR_URGENT=${SCR_URGENT:-95}
S_TRIM=0; S_NOPROC=0; S_MAIN=0
if [ -d "$DEPS" ] && awk -v p="$DEPS" '$5 == p { f = 1 } END { exit !f }' /proc/self/mountinfo 2>/dev/null || [ -n "${PTXP_CLEAN_SCR_PCT:-}" ]; then
  SPCT=${PTXP_CLEAN_SCR_PCT:-$(df -Pk "$DEPS" 2>/dev/null | awk 'NR == 2 { u = $3; a = $4; if (u + a > 0) printf "%d\n", (u * 100 + u + a - 1) / (u + a); else print 0 }')}
  [ "${SPCT:-0}" -ge "$SCR_AT" ] && S_TRIM=1440
  [ "${SPCT:-0}" -ge "$SCR_URGENT" ] && { S_NOPROC=60; S_MAIN=1; }
fi
HAD=$WORK/.pt/placed-installed
# A filling scratch disk trims caches too (its own: /scratch/cache, the pnpm
# store on the deps filesystem), each still only on a disk that is full.
[ "${CACHES:-0}" -gt 0 ] || { [ "$S_TRIM" -gt 0 ] && CACHES=$SCR_AT; }
CACHE_TARGET=${CACHE_TARGET:-75}; AGENT_STARTED=${AGENT_STARTED:-0}
emit() { printf '%s\t%s\t%s\t%s\t%s\t%s\n' "$1" "$2" "$3" "${4:-}" "${5:-}" "${6:-}"; }
kb() { timeout 120 du -sk "$@" 2>/dev/null | awk '{ s += $1 } END { print s + 0 }'; }
nfiles() { find "$1" -xdev 2>/dev/null | wc -l | tr -d ' '; }
# Free space of the filesystem at a path (KB): what an item freed is the
# difference, so nothing is walked twice to measure it.
avail() { df -Pk "$1" 2>/dev/null | awk 'NR == 2 { print $4 + 0 }'; }
freed() { f=$(( $(avail "$1") - $2 )); [ "$f" -gt 0 ] && echo "$f" || echo 0; }
# Percent used (space or inodes, the fuller), as df rounds it.
pct() {
  [ -n "${PTXP_CLEAN_PCT:-}" ] && { echo "$PTXP_CLEAN_PCT"; return; }
  s=$(df -Pk "$1" 2>/dev/null | awk 'NR == 2 { u = $3; a = $4; if (u + a > 0) printf "%d\n", (u * 100 + u + a - 1) / (u + a); else print 0 }')
  i=$(df -Pi "$1" 2>/dev/null | awk 'NR == 2 { u = $3; a = $4; if (u + a > 0) printf "%d\n", (u * 100 + u + a - 1) / (u + a); else print 0 }')
  [ "${i:-0}" -gt "${s:-0}" ] 2>/dev/null && echo "$i" || echo "${s:-0}"
}
allowed() { [ "$MODE" = plan ] || [ "${ALLOW_ALL:-0}" = 1 ] || printf '%s\n' "$ALLOW" | grep -qxF "$1"; }
oneline() { printf '%s' "$1" | tr '\t\n' '  ' | cut -c1-200; }
dfline() {
  u=$(df -Pk "$WORK" 2>/dev/null | awk 'NR==2{print $3"\t"$4}')
  i=$(df -Pi "$WORK" 2>/dev/null | awk 'NR==2{print $3}')
  emit df "$1" "$WORK" "$u" "$i"
}
# One line per removal in CLEANLOG (on /work, saved): time, what, path,
# branch, commit, KB, why. Enough to make any of it again.
logrm() {
  [ "$MODE" = apply ] || return 0
  mkdir -p "${CLEANLOG%/*}" 2>/dev/null
  printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$(date -u +%FT%TZ)" "$1" "$2" "${3:--}" "${4:--}" "${5:-0}" "$(oneline "${6:-}")" >> "$CLEANLOG" 2>/dev/null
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

# `keep <path>` rules (ptxp work keep; placement's too): never touched.
kept() {
  [ -f "$RULES" ] || return 1
  awk -v p="$1" '$1 == "keep" { $1 = ""; sub(/^ +/, ""); sub(/\/+$/, ""); if ($0 != "" && (p == $0 || index(p, $0 "/") == 1)) { f = 1; exit } } END { exit !f }' "$RULES"
}

# Where processes are now: every process's cwd, open files and the absolute
# paths on its command line (other users' through sudo when it asks
# nothing), and what running containers mount.
CWDS=$(mktemp "${TMPDIR:-/tmp}/ptxp-clean.XXXXXX")
trap 'rm -f "$CWDS" "$CWDS".*' EXIT
# (Never this pass itself: its command line holds the paths it may act on.)
procs='for p in /proc/[0-9]*; do readlink "$p/cwd"; for f in "$p"/fd/*; do readlink "$f"; done; c=$(tr "\0" "\n" < "$p/cmdline"); case "$c" in *ptxp-cleanup-pass*) continue ;; esac; printf "%s\n" "$c" | sed -n "s#^[^/]*=/#/#; /^\//p"; done 2>/dev/null | grep "^/" | sort -u'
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
# The same, looked at again right before something is deleted (this user's
# processes: their cwd and command line).
in_use_now() {
  local p c
  under() { W=$1 awk 'BEGIN { w = ENVIRON["W"] } $0 == w || index($0, w "/") == 1 { f = 1; exit } END { exit !f }'; }
  [ -n "${PTXP_CLEAN_CWDS:-}" ] && printf '%s\n' "$PTXP_CLEAN_CWDS" | under "$1" && return 0
  for p in /proc/[0-9]*; do
    c=$(readlink "$p/cwd" 2>/dev/null) && case "$c" in "$1"|"$1"/*) return 0 ;; esac
  done
  for p in /proc/[0-9]*; do
    c=$(tr '\0' '\n' < "$p/cmdline" 2>/dev/null); case "$c" in *ptxp-cleanup-pass*) continue ;; esac
    printf '%s\n' "$c"
  done | sed -n 's#^[^/]*=/#/#; /^\//p' | under "$1"
}
# The last time (unix s) a process was seen in it (SEEN: the agent's record,
# `path<TAB>unix seconds`), or the agent's start when it saw none: what
# happened before the agent ran is not known.
seen_at() {
  s=$(awk -F '\t' -v w="$1" '($1 == w || index($1, w "/") == 1) && $2 > m { m = $2 } END { print m + 0 }' "${SEEN:-/dev/null}" 2>/dev/null)
  [ "${s:-0}" -gt "$AGENT_STARTED" ] && echo "$s" || echo "$AGENT_STARTED"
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
  [ -f "$wt/$1" ] && [ -n "${MAIN:-}" ] && [ -f "$MAIN/$1" ] && cmp -s "$wt/$1" "$MAIN/$1"
}

age_text() {
  m=$1
  if [ "$m" -eq 1440 ]; then echo day
  elif [ "$m" -ge 1440 ] && [ $((m % 1440)) -eq 0 ]; then echo "$((m / 1440)) days"
  elif [ "$m" -eq 60 ]; then echo hour
  elif [ $((m % 60)) -eq 0 ]; then echo "$((m / 60)) hours"
  else echo "$m minutes"; fi
}
mtime() { stat -c %Y "$@" 2>/dev/null | sort -n | tail -n 1; }
key_of() { stat -c '%Y.%s.%i' "$1" 2>/dev/null; }

# A worktree found dirty, remembered by its index and one of its changed
# paths: while neither changed, it is still dirty and git status (a walk of
# its source tree) is not run again. Remembering can only keep a worktree.
SCACHE=$STATE/clean-status.tsv
[ "$MODE" = apply ] && : > "$SCACHE.new"
still_dirty() { # still_dirty <wt> <index key>
  awk -F '\t' -v w="$1" -v k="$2" '$1 == w && $2 == k { print $3 "\t" $4; f = 1; exit } END { exit !f }' "$SCACHE" 2>/dev/null > "$CWDS.sc" || return 1
  IFS="$T" read -r sp sk < "$CWDS.sc"
  [ -n "$sp" ] && [ "$(key_of "$wt/$sp")" = "$sk" ] && { [ "$MODE" = apply ] && printf '%s\t%s\t%s\t%s\n' "$1" "$2" "$sp" "$sk" >> "$SCACHE.new"; return 0; }
  return 1
}

# check_wt <worktree> <locked> <index>: 0 when it may go (R says why), else 1
# (R: why it stays). Sets LAST (unix s of the last change seen, 0 when not
# looked at), ST (git status, when it ran) and TRIM_OK (1: its rebuildable
# folders may be looked at). MAIN: the repository's main worktree.
check_wt() {
  wt=$1; LAST=0; ST=; TRIM_OK=0
  [ -d "$wt" ] || { R="folder gone (git worktree prune clears it)"; return 1; }
  [ "$2" = 1 ] && { R="locked"; return 1; }
  case "$wt" in "$WORK"/.ptxp-old*) R="in a backup ptxp made of /work"; return 1 ;; esac
  kept "$wt" && { R="a keep rule (ptxp work keep)"; return 1; }
  local_fs "$wt" || { R="on a shared filesystem: another box may be in it"; return 1; }
  in_use "$wt" && { R="in use: a process runs in it"; return 1; }
  TRIM_OK=1
  gd=$(git -C "$wt" rev-parse --absolute-git-dir 2>/dev/null) || { R="not readable by git"; TRIM_OK=0; return 1; }
  # Before git status, which may refresh the index.
  LAST=$(mtime "$wt" "$gd/index" "$gd/HEAD" "$gd/logs/HEAD"); LAST=${LAST:-0}
  if [ "$AGE_MIN" -gt 0 ] && [ $((NOW - LAST)) -lt $((AGE_MIN * 60)) ]; then
    R="touched in the last $(age_text "$AGE_MIN")"; return 1
  fi
  ik=$(key_of "${3:-$gd/index}")
  if [ -n "$ik" ] && still_dirty "$wt" "$ik"; then R="uncommitted changes"; return 1; fi
  ST=$(git -C "$wt" status --porcelain=v1 --ignored=traditional --untracked-files=normal 2>/dev/null) || { R="git status failed"; return 1; }
  dirty=; keep=
  while IFS= read -r sl; do
    case "$sl" in
      '') ;;
      '!! '*) p=${sl#!! }; junk "$p" || not_own "$p" || keep=$p ;;
      *) [ -n "$dirty" ] || { dirty=${sl#???}; dirty=${dirty##* -> }; dirty=${dirty%/}; } ;;
    esac
  done <<EOF
$ST
EOF
  if [ -n "$dirty" ]; then
    case "$dirty" in \"*) ;; *) [ "$MODE" = apply ] && [ -n "$ik" ] && printf '%s\t%s\t%s\t%s\n' "$wt" "$ik" "$dirty" "$(key_of "$wt/$dirty")" >> "$SCACHE.new" ;; esac
    R="uncommitted changes"; return 1
  fi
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
mountpoint_here() {
  [ -n "${PTXP_CLEAN_MOUNTS:-}" ] && { printf '%s\n' "$PTXP_CLEAN_MOUNTS" | grep -qxF "$1"; return; }
  awk -v p="$1" '$5 == p { f = 1 } END { exit !f }' /proc/self/mountinfo 2>/dev/null
}
branch_of() { git -C "$1" symbolic-ref --short -q HEAD 2>/dev/null || echo "(detached)"; }
head_of() { git -C "$1" rev-parse -q --short=12 --verify HEAD 2>/dev/null; }

# The rebuildable folders of a checkout with something in them:
# `kind<TAB>path`. <where> work: those on /work itself; scratch: those placed
# on the scratch disk (a mount from its deps filesystem).
trimmable() {
  rebuildable "$1" | while IFS="$T" read -r kind p; do
    [ -d "$p" ] && [ ! -L "$p" ] || continue
    if mountpoint_here "$p"; then [ "${2:-work}" = scratch ] || continue; else [ "${2:-work}" = work ] || continue; fi
    [ -n "$(ls -A "$p" 2>/dev/null | head -n 1)" ] || continue
    kept "$p" && continue
    printf '%s\t%s\n' "$kind" "$p"
  done
}

# trim <checkout> <why> [scratch]: its rebuildable folders deleted (plan:
# listed). On the scratch disk a placed folder is emptied and stays mounted,
# so its next install or build goes there again; placement is told not to
# install it again by itself (it reinstalls what was installed once).
trim() {
  local c=$1 why=$2 where=${3:-work} kind p names a n k on
  set --
  while IFS="$T" read -r kind p; do
    ignored_untracked "$c" "$p" || continue
    set -- "$@" "$p"
  done <<EOF
$(trimmable "$c" "$where")
EOF
  [ "$#" -gt 0 ] || return 0
  names=$(for p in "$@"; do printf '%s, ' "${p#"$c"/}"; done); names=${names%, }
  [ "$where" = scratch ] && names="$names on the scratch disk"
  if [ "$MODE" = plan ]; then
    emit trim remove "$c" "$(kb "$@")" "$#" "$names: $why"
    return 0
  fi
  allowed "$c" || return 0
  # Checked again right before: a process may have come.
  in_use_now "$c" && { emit trim keep "$c" "" "" "in use: a process came"; return 0; }
  on=$c; [ "$where" = scratch ] && on=$DEPS
  a=$(avail "$on"); n=0
  for p in "$@"; do
    if [ "$where" = scratch ]; then
      if [ -f "$HAD" ] && grep -qxF "$p" "$HAD"; then grep -vxF "$p" "$HAD" > "$HAD.new.$$"; mv -f "$HAD.new.$$" "$HAD" 2>/dev/null || rm -f "$HAD.new.$$"; fi
      if empty_paced "$p"; then n=$((n + 1)); else emit trim failed "$p" "" "" "could not empty all of it"; fi
    elif del_paced "$p"; then n=$((n + 1)); else emit trim failed "$p" "" "" "could not remove all of it"; fi
  done
  [ "$n" -gt 0 ] || return 0
  k=$(freed "$on" "$a")
  emit trim removed "$c" "$k" "$n" "$names: $why"
  logrm trim "$c" "$(branch_of "$c")" "$(head_of "$c")" "$k" "$names: $why (an install or build makes them again)"
}

# idle_for <checkout> <last change> [scratch]: why its build output (on
# /work, or on the scratch disk) may go now, or nothing.
idle_for() {
  local c=$1 last=$2 tm=$TRIM_MIN np=$NOPROC_MIN disk=/work
  [ "${3:-}" = scratch ] && { tm=$S_TRIM; np=$S_NOPROC; disk="the scratch disk"; }
  if [ "$tm" -gt 0 ] && [ $((NOW - last)) -ge $((tm * 60)) ]; then
    echo "nothing changed in $(age_text "$tm")"; return
  fi
  if [ "$np" -gt 0 ] && [ $((NOW - $(seen_at "$c"))) -ge $((np * 60)) ]; then
    echo "no process in it for $(age_text "$np"), $disk nearly full"
  fi
}

# last_change <wt>: the newest of its index, HEAD and changed files (from ST).
last_change() {
  local l=$LAST sl p m
  while IFS= read -r sl; do
    case "$sl" in ''|'!! '*) continue ;; esac
    p=${sl#???}; p=${p##* -> }; p=${p%/}
    case "$p" in \"*) continue ;; esac
    m=$(stat -c %Y "$1/$p" 2>/dev/null) && [ "$m" -gt "$l" ] && l=$m
  done <<EOF
$(printf '%s\n' "$ST" | head -n 500)
EOF
  echo "$l"
}

# ── worktrees ────────────────────────────────────────────────────────────────
# Every checkout of every repository with one under /work, from the list
# workscan.rs read from git's own registry (worktrees made anywhere, by any
# agent, are found through their repository). Without a list (an older
# caller), found through git.
checkout_list() {
  if [ -n "${CHECKOUTS:-}" ] && [ -f "$CHECKOUTS" ]; then cat "$CHECKOUTS"; return; fi
  find "$WORK" -maxdepth 6 \( -name node_modules -o -name '.ptxp-old*' -o -path "$WORK/.cache" -o -path "$WORK/.recovered" \) -prune -o -name .git -print -prune 2>/dev/null |
    while IFS= read -r g; do git -C "${g%/.git}" rev-parse --path-format=absolute --git-common-dir 2>/dev/null; done | sort -u |
    while IFS= read -r common; do
      git --git-dir="$common" worktree list --porcelain 2>/dev/null | awk -v c="$common" '
        /^worktree / { if (p != "") print (n++ ? "wt" : "main") "\t" c "\t" p "\t" l "\t"; p = substr($0, 10); l = 0 }
        /^bare$/ { n = -1000; p = "" }
        /^locked/ { l = 1 }
        END { if (p != "") print (n++ ? "wt" : "main") "\t" c "\t" p "\t" l "\t" }'
    done
}
if [ "${PTXP_CLEAN_SHARED:-0}" = 1 ] || ! local_fs "$WORK"; then
  emit wt keep "$WORK" "" "" "shared /work: other boxes may be in its worktrees"
else
  checkout_list > "$CWDS.co"
  awk -F '\t' '$1 == "main" { print $2 "\t" $3 }' "$CWDS.co" > "$CWDS.mains"
  while IFS="$T" read -r kind common wt locked idx <&3; do
    [ -n "$wt" ] || continue
    MAIN=$(awk -F '\t' -v c="$common" '$1 == c { print $2; exit }' "$CWDS.mains")
    if [ "$kind" = main ]; then
      # A main checkout is never removed; its build output goes only when
      # /work is nearly full and no process has been in it for NOPROC_MIN.
      { [ "$TRIM_MAIN" = 1 ] && [ "$NOPROC_MIN" -gt 0 ]; } || [ "$S_MAIN" = 1 ] || continue
      [ -d "$wt" ] && local_fs "$wt" && ! kept "$wt" && ! in_use "$wt" || continue
      if [ "$TRIM_MAIN" = 1 ] && [ "$NOPROC_MIN" -gt 0 ]; then
        why=$(idle_for "$wt" "$NOW")
        [ -n "$why" ] && trim "$wt" "$why (the main checkout)"
      fi
      if [ "$S_MAIN" = 1 ]; then
        why=$(idle_for "$wt" "$NOW" scratch)
        [ -n "$why" ] && trim "$wt" "$why (the main checkout)" scratch
      fi
      continue
    fi
    if check_wt "$wt" "$locked" "$idx" </dev/null; then
      if [ "$MODE" = plan ]; then
        emit wt remove "$wt" "$(kb "$wt")" "$(nfiles "$wt")" "$R"
      elif allowed "$wt" && in_use_now "$wt"; then
        emit wt keep "$wt" "" "" "in use: a process came"
      elif allowed "$wt"; then
        br=$(branch_of "$wt"); hd=$(head_of "$wt")
        a=$(avail "$wt")
        release "$wt"
        # Its ignored build output first, paced: the bulk of most worktrees.
        printf '%s\n' "$ST" | sed -n 's#^!! ##p' | while IFS= read -r p; do
          p=${p%/}; case "$p" in ''|\"*|..*|/*) continue ;; esac
          junk "$p" && [ -d "$wt/$p" ] && [ ! -L "$wt/$p" ] && del_paced "$wt/$p"
        done
        if e=$(git --git-dir="$common" worktree remove "$wt" 2>&1 </dev/null); then
          k=$(freed "$WORK" "$a")
          emit wt removed "$wt" "$k" "" "$R"
          logrm worktree "$wt" "$br" "$hd" "$k" "$R; git worktree add $wt $br"
        else
          emit wt failed "$wt" "" "" "$(oneline "$e")"
        fi
      fi
    else
      emit wt keep "$wt" "" "" "$R"
      # Kept: its rebuildable folders, once idle long enough.
      # The index and HEAD alone can rule it out (the newest change is at
      # least theirs) before git status reads its tree.
      if [ "$TRIM_OK" = 1 ] && [ "$LAST" -gt 0 ] && [ -n "$(idle_for "$wt" "$LAST")" ] && [ -n "$(trimmable "$wt" | head -n 1)" ]; then
        # The last change, from git status (run now if the reaper did not).
        [ -n "$ST" ] || ST=$(git -C "$wt" status --porcelain=v1 --untracked-files=normal 2>/dev/null)
        why=$(idle_for "$wt" "$(last_change "$wt")")
        [ -n "$why" ] && trim "$wt" "$why; kept: $R"
      fi
      # The same on the scratch disk, when it fills.
      if [ "$TRIM_OK" = 1 ] && [ "$LAST" -gt 0 ] && [ "$S_TRIM" -gt 0 ] && [ -n "$(idle_for "$wt" "$LAST" scratch)" ] && [ -n "$(trimmable "$wt" scratch | head -n 1)" ]; then
        [ -n "$ST" ] || ST=$(git -C "$wt" status --porcelain=v1 --untracked-files=normal 2>/dev/null)
        why=$(idle_for "$wt" "$(last_change "$wt")" scratch)
        [ -n "$why" ] && trim "$wt" "$why; kept: $R" scratch
      fi
    fi
  done 3< "$CWDS.co"
  if [ "$MODE" = apply ]; then
    cut -f2 "$CWDS.co" | sort -u | while IFS= read -r common; do git --git-dir="$common" worktree prune 2>/dev/null </dev/null; done
    mv "$SCACHE.new" "$SCACHE" 2>/dev/null
  fi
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

# Every node_modules' store (pnpm writes it to .modules.yaml), read once:
# every node_modules in every checkout, wherever its package.json is (tracked
# or not), and pnpm's global one. This looks inside checkouts, so it runs
# only when a second store is there to decide about (older layouts; rare).
MODS=
mods() {
  [ -n "$MODS" ] && return
  g=; command -v pnpm >/dev/null 2>&1 && [ -z "${PTXP_CLEAN_STORE+x}" ] && g=$(timeout 20 pnpm root -g 2>/dev/null)
  MODS=$({ if [ -f "$CWDS.co" ]; then cut -f3 "$CWDS.co" | while IFS= read -r c; do [ -d "$c" ] && find "$c" -xdev -maxdepth 6 \( -name .git -o -name .cache \) -prune -o -type d -name node_modules -prune -print 2>/dev/null; done
      else find "$WORK" -xdev \( -name .git -o -path "$WORK/.cache" \) -prune -o -type d -name node_modules -prune -print 2>/dev/null; fi
      [ -n "$g" ] && echo "$g"; } |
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
  kept "$s" && { emit store keep "$s" "" "" "a keep rule"; continue; }
  mods
  user=$(printf '%s\n' "$MODS" | awk -F '\t' -v a="$s" -v b="$sr" 'NF == 2 && ($2 == a || index($2, a "/") == 1 || $2 == b || index($2, b "/") == 1) { print $1; exit }')
  if [ -n "$user" ]; then emit store keep "$s" "" "" "used by $user"; continue; fi
  why="a second pnpm store${CONF:+; pnpm uses $CONF}"
  if [ "$MODE" = plan ]; then
    emit store remove "$s" "$(kb "$s")" "$(nfiles "$s")" "$why"
  elif allowed "$s"; then
    a=$(avail "$s")
    if del_paced "$s"; then k=$(freed "$s" "$a"); emit store removed "$s" "$k" "" "$why"; logrm store "$s" - - "$k" "$why"
    else emit store failed "$s" "" "" "could not remove all of it"; fi
  fi
done

# Download and build caches: each tool is asked where its cache is, plus
# every folder in $WORK/.cache (when it is a real folder) and the scratch
# disk's caches. Under pressure (CACHES=<percent>): least recently used first.
cache_dirs() {
  tool_caches
  [ -n "$CONF" ] && printf 'pnpm\t%s\n' "$CONF"
  # Every cache in the work disk's and the scratch disk's cache folders
  # (huggingface, Playwright's browsers, chrome-for-testing, …): re-fetched on use.
  for root in "$WORK/.cache" "$SCR/cache"; do
    [ -d "$root" ] && [ ! -L "$root" ] && [ ! -e "$root/.pt-keep" ] || continue
    for c in "$root"/* "$root"/.[!.]*; do
      [ -d "$c" ] && [ ! -L "$c" ] || continue
      case "${c##*/}" in pnpm-store|.pnpm-store) continue ;; esac
      printf '%s\t%s\n' "${c##*/}" "$c"
    done
  done
}
tool_caches() {
  if [ -n "${PTXP_CLEAN_CACHE_DIRS+x}" ]; then [ -n "$PTXP_CLEAN_CACHE_DIRS" ] && printf '%s\n' "$PTXP_CLEAN_CACHE_DIRS"; return; fi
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
  c=${UV_CACHE_DIR:-}; [ -z "$c" ] && command -v uv >/dev/null 2>&1 && c=$(cd / && timeout 20 uv cache dir 2>/dev/null)
  [ -n "$c" ] && printf 'uv\t%s\n' "$c"
  c=${PIP_CACHE_DIR:-}; [ -z "$c" ] && command -v pip3 >/dev/null 2>&1 && c=$(cd / && timeout 20 pip3 cache dir 2>/dev/null)
  [ -n "$c" ] && printf 'pip\t%s\n' "$c"
  c=${GOCACHE:-}; [ -z "$c" ] && command -v go >/dev/null 2>&1 && c=$(cd / && timeout 20 go env GOCACHE 2>/dev/null)
  [ -n "$c" ] && printf 'go\t%s\n' "$c"
  c=${GOMODCACHE:-}; [ -z "$c" ] && command -v go >/dev/null 2>&1 && c=$(cd / && timeout 20 go env GOMODCACHE 2>/dev/null)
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
# lru <fs-percent-now> <dir…>: files nobody used for the longest deleted
# first, until the filesystem frees what CACHE_TARGET needs; never one used
# in the last hour or linked from elsewhere. Prints the KB it freed.
lru() {
  first=$2
  need=$(df -Pk "$first" 2>/dev/null | awk -v t="$CACHE_TARGET" 'NR == 2 { n = $3 - ($3 + $4) * t / 100; printf "%d\n", (n > 0 ? n : 0) }')
  [ -n "${PTXP_CLEAN_LRU_NEED_KB:-}" ] && need=$PTXP_CLEAN_LRU_NEED_KB
  shift
  [ "${need:-0}" -gt 0 ] || { echo 0; return; }
  find "$@" -xdev -type f -links 1 -amin +60 -printf '%A@\t%k\t%p\n' 2>/dev/null | sort -n -t "$T" -k1,1 |
    awk -F '\t' -v need="$need" '!seen[$3]++ { s += $2; print $3; if (s >= need) exit }' > "$CWDS.lru"
  [ -s "$CWDS.lru" ] || { echo 0; return; }
  a=$(avail "$first")
  if [ "$MODE" = apply ]; then
    tr '\n' '\0' < "$CWDS.lru" | xargs -0 -r -n "$PACE_BATCH" bash -c 'pace; rm -f -- "$@" 2>/dev/null; true' _
    freed "$first" "$a"
  else
    xargs -d '\n' -r du -ck < "$CWDS.lru" 2>/dev/null | awk '$2 == "total" { s += $1 } END { print s + 0 }'
  fi
}
if [ "${CACHES:-0}" -gt 0 ]; then
  busy=; pm_busy && busy=1
  seen=
  # Grouped by the filesystem each is on: one least-recently-used order per disk.
  cache_dirs | while IFS="$T" read -r kind dir; do
    [ -n "$dir" ] && [ -d "$dir" ] || continue
    r=$(real "$dir"); case " $seen " in *" $r "*) continue ;; esac; seen="$seen $r"
    local_fs "$dir" || { emit cache keep "$dir" "" "" "on a shared filesystem"; continue; }
    kept "$dir" && { emit cache keep "$dir" "" "" "a keep rule"; continue; }
    printf '%s\t%s\t%s\n' "$(df -P "$dir" 2>/dev/null | awk 'NR == 2 { print $6 }')" "$kind" "$dir"
  done > "$CWDS.caches"
  cut -f1 "$CWDS.caches" | sort -u | while IFS= read -r fs; do
    [ -n "$fs" ] || continue
    p=$(pct "$fs")
    if [ "$p" -lt "$CACHES" ]; then
      awk -F '\t' -v f="$fs" '$1 == f { print $3 }' "$CWDS.caches" | while IFS= read -r d; do emit cache keep "$d" "" "" "$fs is $p% used"; done
      continue
    fi
    if [ -n "$busy" ]; then
      awk -F '\t' -v f="$fs" '$1 == f { print $3 }' "$CWDS.caches" | while IFS= read -r d; do emit cache keep "$d" "" "" "a package manager is running"; done
      continue
    fi
    # The pnpm store: pnpm prunes what no project uses (it keeps what
    # node_modules link to); the rest least recently used first.
    awk -F '\t' -v f="$fs" '$1 == f && $2 == "pnpm" { print $3 }' "$CWDS.caches" | while IFS= read -r d; do
      command -v pnpm >/dev/null 2>&1 || { emit cache keep "$d" "" "" "pnpm is not installed here"; continue; }
      if [ "$MODE" = plan ]; then emit cache remove "$d" "" "" "pnpm store: packages no project uses (pnpm store prune)"; continue; fi
      allowed "$d" || continue
      a=$(avail "$d")
      if e=$(cd / && timeout 1800 pnpm store prune 2>&1 </dev/null); then k=$(freed "$d" "$a"); emit cache removed "$d" "$k" "" "pnpm store: packages no project uses"; logrm cache "$d" - - "$k" "pnpm store prune"
      else emit cache failed "$d" "" "" "$(oneline "$e")"; fi
    done
    set --
    while IFS="$T" read -r f kind d; do [ "$f" = "$fs" ] && [ "$kind" != pnpm ] && allowed "$d" && set -- "$@" "$d"; done < "$CWDS.caches"
    [ "$#" -gt 0 ] || continue
    k=$(lru "$p" "$@")
    names=$(for d in "$@"; do printf '%s, ' "${d##*/}"; done); names=${names%, }
    why="least recently used files of $names, $fs $p% used, to $CACHE_TARGET%"
    if [ "$MODE" = plan ]; then
      emit cache remove "$fs" "$k" "$#" "$why"
    elif [ "${k:-0}" -gt 0 ]; then
      emit cache removed "$fs" "$k" "$#" "$why"; logrm cache "$fs" - - "$k" "$why"
    fi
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
[ "$MODE" = apply ] && sync -f "$WORK" 2>/dev/null
dfline after
