# ptxp gc (docs/internal/ptxp-v2.md §7): finished agent worktrees, duplicate
# pnpm stores, dangling Docker. Runs as dev on the box. The header ([`gc.rs`])
# sets MODE (plan|apply), WORK, AGE_MIN, AGE_TEXT, ALL, STORES, ALLOW.
#
# Nothing with work in it is removed: a worktree goes only when it is clean
# (no change, no untracked file, no ignored file but build output, links
# out of it and copies of the main worktree's files), its HEAD
# is on a remote, nothing runs in it, and it is untouched for AGE_MIN. apply
# re-checks every item and removes only what plan listed (ALLOW). Output, one
# item per line: kind TAB action TAB path TAB kb TAB files TAB reason.
# Tests set PTXP_GC_STORE, PTXP_GC_CWDS, PTXP_GC_SHARED, PTXP_GC_NO_SUDO and
# PTXP_GC_NO_DOCKER (never this computer's sudo or Docker).
set -u
export GIT_OPTIONAL_LOCKS=0 LC_ALL=C
CONF=${PTXP_GC_STORE:-${npm_config_store_dir:-${PNPM_STORE_DIR:-}}}
emit() { printf '%s\t%s\t%s\t%s\t%s\t%s\n' "$1" "$2" "$3" "${4:-}" "${5:-}" "${6:-}"; }
kb() { du -sk "$1" 2>/dev/null | awk '{print $1+0; exit}'; }
nfiles() { find "$1" -xdev 2>/dev/null | wc -l | tr -d ' '; }
allowed() { [ "$MODE" = plan ] || printf '%s\n' "$ALLOW" | grep -qxF "$1"; }
dfline() {
  u=$(df -Pk "$WORK" 2>/dev/null | awk 'NR==2{print $3"\t"$4}')
  i=$(df -Pi "$WORK" 2>/dev/null | awk 'NR==2{print $3}')
  emit df "$1" "$WORK" "$u" "$i"
}
dfline before

# Every process's cwd (other users' through sudo when it asks nothing).
CWDS=$(mktemp "${TMPDIR:-/tmp}/ptxp-gc.XXXXXX")
trap 'rm -f "$CWDS" "$CWDS.wt" "$CWDS.repos"' EXIT
for p in /proc/[0-9]*; do readlink "$p/cwd" 2>/dev/null; done > "$CWDS"
if [ "${PTXP_GC_NO_SUDO:-0}" != 1 ] && sudo -n true 2>/dev/null; then
  sudo -n sh -c 'for p in /proc/[0-9]*; do readlink "$p/cwd" 2>/dev/null; done' >> "$CWDS" 2>/dev/null
fi
[ -n "${PTXP_GC_CWDS:-}" ] && printf '%s\n' "$PTXP_GC_CWDS" >> "$CWDS"
in_use() { awk -v w="$1" '$0 == w || index($0, w "/") == 1 { f = 1 } END { exit !f }' "$CWDS"; }

agent_wt() {
  case "$1" in */.claude/worktrees/*|*/.codex/worktrees/*|*/.cursor/worktrees/*|*/.agents/worktrees/*|*/.worktrees/*|*/.conductor/*) return 0 ;; esac
  return 1
}
# Ignored paths a clean worktree may hold and still go: build output and caches.
junk() {
  b=${1%/}; b=${b##*/}
  case "$b" in
    node_modules|.next|.turbo|dist|build|out|target|coverage|.vite|.cache|.parcel-cache|.svelte-kit|.nuxt|.output|.expo) return 0 ;;
    __pycache__|.pytest_cache|.mypy_cache|.ruff_cache|.venv|venv|.eslintcache|test-results|playwright-report|storybook-static) return 0 ;;
    *.tsbuildinfo|next-env.d.ts|.DS_Store|*.log|*.pyc) return 0 ;;
  esac
  return 1
}

# An ignored file that is no data of the worktree's own: a link to an
# absolute path outside it (`ptxp move` links env files to ~/.pt/secrets;
# removing the worktree removes the link, never its target), or a
# byte-for-byte copy of the main worktree's file. Compared, never read out.
not_own() {
  case "$1" in */|\"*) return 1 ;; esac
  if [ -L "$wt/$1" ]; then
    t=$(readlink "$wt/$1")
    case "$t" in "$wt"/*) return 1 ;; /*) return 0 ;; *) return 1 ;; esac
  fi
  [ -f "$wt/$1" ] && [ -f "$MAIN/$1" ] && cmp -s "$wt/$1" "$MAIN/$1"
}

# check_wt <worktree> <locked>: 0 when it may go (R says why), else 1 (R: why it stays).
# MAIN: the repository's main worktree.
check_wt() {
  wt=$1
  [ -d "$wt" ] || { R="folder gone (git worktree prune clears it)"; return 1; }
  [ "$2" = 1 ] && { R="locked"; return 1; }
  case "$wt" in "$WORK"/.*) R="under a hidden folder of $WORK"; return 1 ;; esac
  if [ "$ALL" != 1 ] && ! agent_wt "$wt"; then R="not an agent worktree (--all-worktrees)"; return 1; fi
  in_use "$wt" && { R="in use: a process runs in it"; return 1; }
  gd=$(git -C "$wt" rev-parse --absolute-git-dir 2>/dev/null) || { R="not readable by git"; return 1; }
  # Before git status, which may refresh the index.
  if [ "$AGE_MIN" -gt 0 ] && [ -n "$(find "$wt" "$gd/index" "$gd/HEAD" "$gd/logs/HEAD" -prune -mmin -"$AGE_MIN" 2>/dev/null | head -n 1)" ]; then
    R="touched in the last $AGE_TEXT"; return 1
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

# ── worktrees ────────────────────────────────────────────────────────────────
if [ "${PTXP_GC_SHARED:-0}" = 1 ] || awk -v w="$WORK" '$5==w{f=1} END{exit !f}' /proc/self/mountinfo 2>/dev/null; then
  emit wt keep "$WORK" "" "" "shared /work: other boxes may be in its worktrees"
else
  find "$WORK" -maxdepth 5 \( -name node_modules -o -name '.ptxp-old*' -o -path "$WORK/.cache" \) -prune -o -name .git -type d -print -prune 2>/dev/null | sort > "$CWDS.repos"
  while IFS= read -r g <&3; do
    repo=${g%/.git}
    { git -C "$repo" worktree list --porcelain 2>/dev/null; echo; } > "$CWDS.wt" || continue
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
                if e=$(git -C "$repo" worktree remove "$wt" 2>&1 </dev/null); then emit wt removed "$wt" "$k" "$n" "$R"
                else emit wt failed "$wt" "" "" "$(printf '%s' "$e" | tr '\t\n' '  ' | cut -c1-200)"; fi
              fi
            else
              emit wt keep "$wt" "" "" "$R"
            fi
          fi
          wt= ;;
      esac
    done 4< "$CWDS.wt"
    [ "$MODE" = apply ] && git -C "$repo" worktree prune 2>/dev/null </dev/null
  done 3< "$CWDS.repos"
fi

# ── pnpm stores: one per box ─────────────────────────────────────────────────
real() { (cd "$1" 2>/dev/null && pwd -P); }
if [ -z "$CONF" ]; then
  emit store keep "-" "" "" "no pnpm store configured here"
else
  cr=$(real "$CONF"); [ -n "$cr" ] || cr=$CONF
  MODS=
  for s in $STORES; do
    [ -d "$s" ] || continue
    sr=$(real "$s")
    case "$cr/" in "$sr"/*) emit store keep "$s" "" "" "the store pnpm uses"; continue ;; esac
    case "$sr/" in "$cr"/*) emit store keep "$s" "" "" "inside the store pnpm uses"; continue ;; esac
    if [ -z "$MODS" ]; then
      # Every node_modules' store (pnpm writes it to .modules.yaml), read once.
      MODS=$(find "$WORK" /opt/pt/pnpm/global -xdev \( -name .git -o -path "$WORK/.cache" \) -prune -o -type d -name node_modules -prune -print 2>/dev/null |
        while IFS= read -r d; do [ -f "$d/.modules.yaml" ] && awk -v d="$d" '/^storeDir:/ { sub(/^storeDir: */, ""); print d "\t" $0 }' "$d/.modules.yaml"; done)
      [ -n "$MODS" ] || MODS=none
    fi
    user=$(printf '%s\n' "$MODS" | awk -F '\t' -v a="$s" -v b="$sr" 'NF == 2 && ($2 == a || index($2, a "/") == 1 || $2 == b || index($2, b "/") == 1) { print $1; exit }')
    if [ -n "$user" ]; then emit store keep "$s" "" "" "used by $user"; continue; fi
    if [ "$MODE" = plan ]; then
      emit store remove "$s" "$(kb "$s")" "$(nfiles "$s")" "a second store; pnpm uses $CONF"
    elif allowed "$s"; then
      k=$(kb "$s"); n=$(nfiles "$s")
      if e=$(rm -rf -- "$s" 2>&1); then emit store removed "$s" "$k" "$n" "a second store; pnpm uses $CONF"
      else emit store failed "$s" "" "" "$(printf '%s' "$e" | tr '\t\n' '  ' | cut -c1-200)"; fi
    fi
  done
fi

# ── Docker: dangling images and build cache only ─────────────────────────────
D=
if [ "${PTXP_GC_NO_DOCKER:-0}" != 1 ] && command -v docker >/dev/null 2>&1; then
  if docker info >/dev/null 2>&1; then D=docker
  elif sudo -n docker info >/dev/null 2>&1; then D="sudo -n docker"; fi
fi
if [ -z "$D" ]; then
  emit docker keep "-" "" "" "docker is not running here"
else
  h=$((AGE_MIN / 60)); [ "$h" -gt 0 ] || h=1
  n=$($D images -q -f dangling=true 2>/dev/null | wc -l | tr -d ' ')
  bc=$($D system df --format '{{.Type}}={{.Reclaimable}}' 2>/dev/null | sed -n 's/^Build Cache=//p')
  if [ "$MODE" = plan ]; then
    if [ "$n" -gt 0 ]; then emit docker remove "dangling images" "" "$n" "untagged images no container uses, older than ${h}h"
    else emit docker keep "dangling images" "" "" "none"; fi
    case "${bc:-0B}" in 0B|0) emit docker keep "build cache" "" "" "none" ;; *) emit docker remove "build cache" "" "" "dangling build cache older than ${h}h ($bc reclaimable in all)" ;; esac
  else
    if allowed "dangling images"; then
      a=$($D image prune -f --filter "until=${h}h" 2>&1 </dev/null | sed -n 's/^Total[^0-9]*//p' | tail -n 1)
      emit docker removed "dangling images" "" "" "reclaimed ${a:-0B}"
    fi
    if allowed "build cache"; then
      b=$($D builder prune -f --filter "until=${h}h" 2>&1 </dev/null | sed -n 's/^Total[^0-9]*//p' | tail -n 1)
      emit docker removed "build cache" "" "" "reclaimed ${b:-0B}"
    fi
  fi
fi
[ "$MODE" = apply ] && sync
dfline after
