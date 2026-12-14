# placement.sh: where each byte lives on a box (docs/internal/storage-classes.md).
#
# Run as root by placement.rs, from `ptxp agent` (every SCAN_EVERY), at box
# start before anything else (ensure_box_services) and right after a
# `git worktree add` or `git clone` (the git wrapper). The header placement.rs
# writes sets MODE (ensure|scan|plan), WORK, SCR, PT_USER, ONLY, MIGRATE,
# REHYDRATE, MAX_MIGRATE and CHECKOUTS (the checkout list workscan.rs found
# without walking /work), and starts with pace.sh (del_paced) and
# rebuildable.sh (rebuildable, ignored_untracked).
#
# Rules, in this order, for every repository and worktree under $WORK:
#   - Rebuildable output has a known name next to the file that makes it:
#     node_modules (a lockfile, or a package.json at the repository root),
#     .next (next.config.*), .turbo (turbo.json), target (the top
#     Cargo.toml), .venv (uv.lock, or a .venv already there).
#   - Git must ignore it AND hold none of its files: whatever git tracks, or
#     does not ignore, is the user's and stays on the saved disk.
#   - A `keep <path>` rule (in $WORK/.pt/storage-rules) keeps it on the saved
#     disk. `off` turns placement off for the box. `scratch <path>` places one
#     more ignored, untracked folder.
#   - It is bind-mounted from the deps filesystem ($SCR/deps). A link would be
#     simpler, but tools that resolve real paths reject one that leaves the
#     project (Turbopack, Astro/Vite through pnpm: measured, the doc says so).
#     The deps filesystem is XFS with reflink in a sparse file on the scratch
#     disk: pnpm's store lives on it too, and a clone (reflink) crosses
#     bind mounts of one filesystem where a hard link cannot (EXDEV).
#   - The mount list is recorded in $WORK/.pt/placed (saved with /work), so
#     every start (same host or not) mounts each again before anything runs.
#
# Output: one line per decision, `place<TAB>action<TAB>path<TAB>detail`.
set -u
umask 022
MODE=${MODE:-scan}
WORK=${WORK:-/work}
SCR=${SCR:-/scratch}
U=${PT_USER:-dev}
ONLY=${ONLY:-}
MIGRATE=${MIGRATE:-1}
REHYDRATE=${REHYDRATE:-1}
DEPS=$SCR/deps
IMG=$SCR/.pt/deps.xfs
MAN=$WORK/.pt/placed
HAD=$WORK/.pt/placed-installed   # node_modules seen installed once: rehydrated when emptied
RULES=$WORK/.pt/storage-rules
TRASH=$WORK/.pt/trash
LOG=$SCR/.pt/rehydrate.log
UNSETTLE=$SCR/.pt/unsettle
MAX_MIGRATE=${MAX_MIGRATE:-2}
MOUNTINFO=${PT_MOUNTINFO:-/proc/self/mountinfo}
T=$(printf '\t')

emit() { printf 'place\t%s\t%s\t%s\n' "$1" "$2" "${3:-}"; }
mounted() { awk -v p="$1" '$5 == p { f = 1 } END { exit !f }' "$MOUNTINFO" 2>/dev/null; }
as_user() { if [ "$(id -u)" = 0 ] && [ "$U" != root ]; then runuser -u "$U" -- "$@"; else "$@"; fi; }
mkdir_user() { install -d -m 755 -o "$U" -g "$U" "$@" 2>/dev/null || install -d -m 755 "$@"; }

# A path is never placed when it has whitespace or a newline (mountinfo
# escapes them; nothing here does).
plain() { case "$1" in *[[:space:]]*|'') return 1 ;; esac; return 0; }

rule() { # rule <kind>: the paths of that kind, one per line
  [ -f "$RULES" ] && awk -v k="$1" '$1 == k { $1 = ""; sub(/^ +/, ""); print }' "$RULES"
}
off() { [ -f "$RULES" ] && grep -qx '[[:space:]]*off[[:space:]]*' "$RULES"; }
kept() { # kept <path>: a keep rule names it or a folder above it
  rule keep | while IFS= read -r k; do
    k=${k%/}; [ -n "$k" ] || continue
    case "$1" in "$k"|"$k"/*) echo y; break ;; esac
  done | grep -q y
}

# A package manager or a build that writes rebuildable output runs now: a
# folder is never moved under one. `busy <root>`: one whose working folder or
# command line is in that checkout (a build in one worktree writes nothing of
# another's: on a box with many agents some build nearly always runs, and a
# box-wide check held every move back; main2, 2026-12-03). `busy` alone: any.
# One look at every process is a second or two: kept for 10 s (a file, as
# the callers run in subshells).
busy() {
  [ -n "${PTXP_PLACE_BUSY+x}" ] && { [ "$PTXP_PLACE_BUSY" = 1 ]; return; }
  bf=$SCR/.pt/busy.$$
  if ! [ -f "$bf" ] || [ $(( $(date +%s) - $(stat -c %Y "$bf" 2>/dev/null || echo 0) )) -ge 10 ]; then busy_now > "$bf.new"; mv "$bf.new" "$bf"; fi
  [ -s "$bf" ] || return 1
  [ -n "${1:-}" ] || return 0
  R=$1 awk -F '\t' 'BEGIN { r = ENVIRON["R"] } $1 == r || index($1, r "/") == 1 || index($2, r "/") > 0 || index($2, r " ") > 0 { f = 1; exit } END { exit !f }' "$bf"
}
# busy_now: `cwd<TAB>command line` of each install or build running now.
busy_now() {
  # Not this script itself: its own command line (bash -c, and the sudo,
  # nice and timeout above it) holds every name below.
  # (PTXP_PLACE_PROCS: a test's `cwd<TAB>command line` list instead of /proc.)
  if [ -n "${PTXP_PLACE_PROCS:-}" ]; then cat "$PTXP_PLACE_PROCS"; else
  for p in /proc/[0-9]*; do
    c=$(tr '\0' ' ' 2>/dev/null < "$p/cmdline")
    case "$c" in *"placement.sh: where each byte"*|'') continue ;; esac
    printf '%s\t%s\n' "$(readlink "$p/cwd" 2>/dev/null)" "$c"
  done; fi | awk -F '\t' '
    { split($2, a, " "); n = a[1]; sub(/.*\//, "", n); s = a[2]
      if ((n ~ /^(pnpm|npm|yarn|bun|uv|pip|pip3|poetry)$/ && s ~ /^(install|i|add|ci|update|up|upgrade|remove|rm|rebuild|sync|link|dedupe|prune)$/) ||
          (n == "node" && $2 ~ /(pnpm|npm|yarn)(\.c?js)? (install|i|add|ci|update|remove|rebuild)( |$)/) ||
          (n == "cargo" && s ~ /^(build|b|test|t|check|c|run|r|clippy|install|doc|bench)$/) || n == "rustc" ||
          ($2 ~ /next(\.js)? build/) || ($2 ~ /turbo(\.js)? (run|build)/)) print }'
}

# ── the deps filesystem ──────────────────────────────────────────────────────
# XFS with reflink in a sparse file on the scratch disk, at $SCR/deps. Without
# mkfs.xfs or the xfs module it is a plain folder on the scratch disk (tools
# then copy instead of cloning: slower, still never on a saved disk). A deps
# filesystem that does not mount is made again: it holds nothing that is
# anyone's only copy.
deps_fs() {
  mounted "$DEPS" && return 0
  mkdir -p "$SCR/.pt" "$DEPS"
  # A box from an image before xfsprogs: installed once per boot, in the
  # background of nothing (a minute at most); without it the plain folder.
  if ! command -v mkfs.xfs >/dev/null 2>&1 && [ "${PTXP_PLACE_NO_XFS:-0}" != 1 ] && [ "$MODE" != ensure ] &&
     command -v apt-get >/dev/null 2>&1 && [ ! -e /run/pt/xfsprogs-tried ]; then
    mkdir -p /run/pt; : > /run/pt/xfsprogs-tried
    DEBIAN_FRONTEND=noninteractive timeout 300 apt-get install -y -q xfsprogs >/dev/null 2>&1 ||
      { DEBIAN_FRONTEND=noninteractive timeout 300 apt-get update -q >/dev/null 2>&1 && DEBIAN_FRONTEND=noninteractive timeout 300 apt-get install -y -q xfsprogs >/dev/null 2>&1; }
    command -v mkfs.xfs >/dev/null 2>&1 && emit installed xfsprogs "for the deps filesystem"
  fi
  if [ "${PTXP_PLACE_NO_XFS:-0}" != 1 ] && command -v mkfs.xfs >/dev/null 2>&1 && command -v losetup >/dev/null 2>&1 &&
     { grep -qw xfs /proc/filesystems 2>/dev/null || modprobe xfs 2>/dev/null; }; then
    size=$(df -B1 --output=size "$SCR" 2>/dev/null | tail -n 1 | tr -d ' ')
    want=$(( ${size:-0} / 10 * 9 / 4096 * 4096 ))
    for try in 1 2; do
      if [ ! -f "$IMG" ]; then
        rm -f "$IMG.new"
        truncate -s "$want" "$IMG.new" && mkfs.xfs -q -f -m reflink=1 -s size=4096 -L pt-deps "$IMG.new" >/dev/null 2>&1 && mv "$IMG.new" "$IMG" || { rm -f "$IMG.new"; break; }
        emit made "$DEPS" "xfs reflink, $(( want / 1073741824 )) GB sparse"
      fi
      have=$(stat -c %s "$IMG" 2>/dev/null || echo 0)
      [ "$have" -lt "$want" ] && truncate -s "$want" "$IMG" && grow=1 || grow=
      dev=$(losetup -j "$IMG" 2>/dev/null | head -n 1 | cut -d: -f1)
      [ -n "$dev" ] || dev=$(losetup -f --show --direct-io=on "$IMG" 2>/dev/null || losetup -f --show "$IMG" 2>/dev/null)
      [ -n "$grow" ] && [ -n "$dev" ] && losetup -c "$dev" 2>/dev/null
      # What a tool wrote to the plain folder before the filesystem existed:
      # rebuildable, and hidden for good once mounted over. Gone first.
      [ -n "$dev" ] && [ -n "$(ls -A "$DEPS" 2>/dev/null)" ] && find "$DEPS" -mindepth 1 -maxdepth 1 -exec rm -rf {} + 2>/dev/null
      if [ -n "$dev" ] && mount -t xfs -o noatime,discard "$dev" "$DEPS" 2>/dev/null; then
        [ -n "$grow" ] && xfs_growfs "$DEPS" >/dev/null 2>&1
        break
      fi
      # It did not mount: a crash left it beyond its own log replay. Rebuilt.
      [ -n "$dev" ] && losetup -d "$dev" 2>/dev/null
      emit remade "$DEPS" "the deps filesystem did not mount; made again (rebuildable only)"
      rm -f "$IMG"
    done
  fi
  chown "$U:$U" "$DEPS" 2>/dev/null
  mkdir_user "$DEPS/store" "$DEPS/p" "$DEPS/bun" "$DEPS/uv"
  # Shells that started before this box was moved here still name the old
  # store under /work/.cache (now a link to $SCR/cache): the same store.
  mkdir_user "$SCR/cache"
  [ -e "$SCR/cache/pnpm-store" ] || [ -L "$SCR/cache/pnpm-store" ] || ln -s "$DEPS/store" "$SCR/cache/pnpm-store"
  [ -e "$SCR/pnpm-store" ] && [ ! -L "$SCR/pnpm-store" ] && [ -z "$(ls -A "$SCR/pnpm-store" 2>/dev/null)" ] && rmdir "$SCR/pnpm-store" 2>/dev/null
  [ -e "$SCR/pnpm-store" ] || ln -s "$DEPS/store" "$SCR/pnpm-store"
  return 0
}

# The mount-point folder's target on the deps filesystem: one folder per
# placed path, named by the path (readable) and a hash (unique).
target_of() {
  h=$(printf '%s' "$1" | sha1sum | cut -c1-10)
  b=$(printf '%s' "${1#"$WORK"/}" | tr '/' '_' | cut -c1-80)
  echo "$DEPS/p/$b-$h"
}

record() { # record <link> <target> <kind>
  mkdir -p "${MAN%/*}"
  grep -q "^$1$T" "$MAN" 2>/dev/null && return 0
  printf '%s\t%s\t%s\n' "$1" "$2" "$3" >> "$MAN"
}
unrecord() {
  [ -f "$MAN" ] || return 0
  awk -F '\t' -v p="$1" '$1 != p' "$MAN" > "$MAN.new" && mv "$MAN.new" "$MAN"
}

bind() { # bind <link> <target>: the folder and the mount, nothing else
  mkdir_user "$2"
  [ -d "$1" ] || as_user mkdir -p "$1" 2>/dev/null || mkdir_user "$1"
  mounted "$1" || mount --bind "$2" "$1"
}

# ── ensure: every recorded placement mounted (box start, every scan) ─────────
ensure() {
  deps_fs
  [ -f "$MAN" ] || return 0
  while IFS="$T" read -r link tgt kind; do
    [ -n "$link" ] || continue
    plain "$link" || continue
    case "$tgt" in "$DEPS"/p/*) ;; *) continue ;; esac
    if mounted "$link"; then continue; fi
    parent=${link%/*}
    [ -d "$parent" ] || continue                  # its worktree is gone: the scan's GC
    if [ -L "$link" ] || { [ -e "$link" ] && [ ! -d "$link" ]; }; then
      emit keep "$link" "no longer a folder here"; continue
    fi
    if [ -d "$link" ] && [ -n "$(ls -A "$link" 2>/dev/null)" ]; then
      # Written while unmounted (a tool ran before this box's agent): moved
      # to the deps filesystem by the next scan, never mounted over.
      : > "$UNSETTLE"; emit pending "$link" "has files on the saved disk; the next scan moves them"; continue
    fi
    bind "$link" "$tgt" && emit mounted "$link" "$kind"
  done < "$MAN"
}

# ── candidates in one worktree ───────────────────────────────────────────────
# The rules are rebuildable.sh's (shared with the cleanup), read from git's
# index; git runs as the box's user.
rgit() { as_user git "$@"; }
# candidates <root>: `<kind><TAB><path>` for each folder the rules name, and
# every `scratch <path>` rule under it.
candidates() {
  rebuildable "$1"
  rule scratch | while IFS= read -r p; do p=${p%/}; case "$p" in "$1"/*) printf 'rule\t%s\n' "$p" ;; esac; done
}

# procs_in <root>: a process has its working folder, an open file or a path
# on its command line in it (every user's: this runs as root). Never this
# scan or the cleanup (their command lines name the folders they act on).
# One look at every process, kept for 10 s (a file: callers run in subshells).
# (PTXP_PLACE_PROCPATHS: a test's list of such paths instead of /proc.)
procs_in() {
  pf=$SCR/.pt/procs.$$
  if ! [ -f "$pf" ] || [ $(( $(date +%s) - $(stat -c %Y "$pf" 2>/dev/null || echo 0) )) -ge 10 ]; then
    if [ -n "${PTXP_PLACE_PROCPATHS:-}" ]; then cat "$PTXP_PLACE_PROCPATHS"; else
      for q in /proc/[0-9]*; do
        c=$(tr '\0' '\n' < "$q/cmdline" 2>/dev/null)
        case "$c" in *"placement.sh: where each byte"*|*ptxp-cleanup-pass*|'') continue ;; esac
        readlink "$q/cwd"; for f in "$q"/fd/*; do readlink "$f"; done
        printf '%s\n' "$c" | sed -n 's#^[^/]*=/#/#; /^\//p'
      done 2>/dev/null | grep '^/' | sort -u
    fi > "$pf.new"
    mv "$pf.new" "$pf"
  fi
  R=$1 awk 'BEGIN { r = ENVIRON["R"] } $0 == r || index($0, r "/") == 1 { f = 1; exit } END { exit !f }' "$pf"
}

# reinstall <root> <node_modules> <target> <backoff>: a pnpm node_modules
# moved off /work by installing it again on the deps filesystem, never by a
# copy. Its files are hard links into pnpm's store: a copy makes every
# package a full copy of its own (main2, 2026-12-03: 5.5-5.9 GB per suna
# worktree; the deps filesystem went from 24 to 80 GB in 45 min while /work
# fell 4 points). pnpm installs from the store on the same filesystem
# (clones or links: no package is stored twice), offline when it has every
# package. Only while no process is in the worktree: its node_modules is
# empty until the install is done. A failed install puts the old one back.
reinstall() {
  r=$1 p=$2 tgt=$3 bo=$4 d=${2%/node_modules}
  procs_in "$r" && { emit pending "$p" "a process is in its worktree (a pnpm node_modules is installed again, never copied)"; return; }
  as_user bash -lc 'command -v pnpm' >/dev/null 2>&1 || { emit pending "$p" "pnpm is not installed here (a pnpm node_modules is never copied)"; return; }
  free=$(df -k --output=avail "$DEPS" 2>/dev/null | tail -n 1 | tr -d ' ')
  [ "${free:-0}" -ge 4194304 ] || { emit pending "$p" "the scratch disk has under 4 GB free"; return; }
  mkdir -p "${bo%/*}" "$TRASH"
  del_paced "$tgt"; mkdir_user "$tgt"
  t=$TRASH/$(date +%s)-$(printf '%s' "$p" | sha1sum | cut -c1-8)
  pm=$(stat -c %y "${p%/*}" 2>/dev/null)
  mv "$p" "$t" || { emit failed "$p" "could not move it aside"; return; }
  bind "$p" "$tgt" || { rmdir "$p" 2>/dev/null; mv "$t" "$p"; emit failed "$p" "mount failed; put back"; return; }
  t0=$(date +%s)
  printf '%s %s: pnpm install (moving node_modules off /work)\n' "$(date -u +%FT%TZ)" "$d" >> "$LOG"
  how=offline
  if ! as_user nice -n 10 bash -lc "cd '$d' && CI=1 timeout 1800 pnpm install --frozen-lockfile --offline --store-dir '$DEPS/store'" >> "$LOG" 2>&1 </dev/null; then
    how="from the registry"
    as_user nice -n 10 bash -lc "cd '$d' && CI=1 timeout 1800 pnpm install --frozen-lockfile --prefer-offline --store-dir '$DEPS/store'" >> "$LOG" 2>&1 </dev/null || how=
  fi
  if [ -n "$how" ] && installed "$p"; then
    record "$p" "$tgt" "$kind"; echo "$p" >> "$MOVED"
    emit moved "$p" "$kind, installed again ($how) in $(( $(date +%s) - t0 )) s, $(du -sk "$tgt" 2>/dev/null | cut -f1) KB on the deps filesystem"
  else
    # Exactly as it was: the old folder back, the half-made one gone.
    umount "$p" 2>/dev/null || umount -l "$p" 2>/dev/null
    rmdir "$p" 2>/dev/null && mv "$t" "$p"
    del_paced "$tgt"; : > "$bo"
    emit failed "$p" "pnpm install failed (see $LOG); the old node_modules is back"
  fi
  # A move is no change of the user's: the folder holding it keeps its time
  # (the cleanup reads a worktree's idleness from it).
  [ -n "$pm" ] && touch -d "$pm" "${p%/*}" 2>/dev/null
}

# Moves this scan made (a file: the loops below run in subshells).
MOVED=$SCR/.pt/moved.$$
moved_n() { if [ -f "$MOVED" ]; then wc -l < "$MOVED" | tr -d ' '; else echo 0; fi; }
# place <root> <kind> <path>
place() {
  r=$1 kind=$2 p=$3
  plain "$p" || { emit keep "$p" "a name with spaces"; return; }
  kept "$p" && { emit keep "$p" "a keep rule"; return; }
  tgt=$(target_of "$p")
  if mounted "$p"; then record "$p" "$tgt" "$kind"; return; fi
  [ -L "$p" ] && { emit keep "$p" "a link already (yours, or ptxp work localize)"; return; }
  [ -e "$p" ] && [ ! -d "$p" ] && { emit keep "$p" "not a folder"; return; }
  ignored_untracked "$r" "$p" || { emit keep "$p" "git does not ignore it, or tracks files in it"; return; }
  if [ ! -d "$p" ] || [ -z "$(ls -A "$p" 2>/dev/null)" ]; then
    [ "$MODE" = plan ] && { emit would-place "$p" "$kind"; return; }
    # An empty folder may be one an install just made and holds open: never
    # mounted over while one runs. A missing one is made here first.
    [ -d "$p" ] && busy "$r" && { emit pending "$p" "a package manager or build is running in it"; return; }
    pm=$(stat -c %y "${p%/*}" 2>/dev/null)
    bind "$p" "$tgt" && record "$p" "$tgt" "$kind" && emit placed "$p" "$kind"
    [ -n "$pm" ] && touch -d "$pm" "${p%/*}" 2>/dev/null
    return
  fi
  # Full, on the saved disk: copied to the deps filesystem, checked that
  # nothing wrote it meanwhile, then swapped. A process that holds files in
  # it keeps them (the old folder goes to the trash, deleted after).
  [ "$MODE" = plan ] && { emit would-move "$p" "$kind"; return; }
  [ "$MIGRATE" = 1 ] || { emit keep "$p" "moving existing folders is off on this box"; return; }
  [ "$(moved_n)" -lt "$MAX_MIGRATE" ] || { emit pending "$p" "moved by a later scan"; return; }
  busy "$r" && { emit pending "$p" "a package manager or build is running in it"; return; }
  # A move abandoned (written during its copy, or it failed) waits 30 min:
  # a folder something keeps writing is never copied over and over.
  bo=$SCR/.pt/backoff/$(printf '%s' "$p" | sha1sum | cut -c1-12)
  if [ -n "$(find "$bo" -mmin -30 2>/dev/null)" ]; then emit pending "$p" "tried less than 30 min ago"; return; fi
  if [ -n "$(find "$p" -newermt '-120 seconds' -print -quit 2>/dev/null)" ]; then emit pending "$p" "written in the last 2 minutes"; return; fi
  if [ "$kind" = node_modules ] && [ -f "$p/.modules.yaml" ] && [ -f "${p%/node_modules}/pnpm-lock.yaml" ]; then
    reinstall "$r" "$p" "$tgt" "$bo"; return
  fi
  need=$(du -sk "$p" 2>/dev/null | cut -f1); free=$(df -k --output=avail "$DEPS" 2>/dev/null | tail -n 1 | tr -d ' ')
  if [ "${free:-0}" -lt $(( ${need:-0} * 12 / 10 + 1048576 )) ]; then emit pending "$p" "the scratch disk has no room for it ($(( ${need:-0} / 1024 )) MB)"; mkdir -p "${bo%/*}"; : > "$bo"; return; fi
  stamp=$SCR/.pt/stamp.$$; : > "$stamp"
  del_paced "$tgt"; mkdir_user "$tgt"
  mkdir -p "${bo%/*}"
  if ! cp -a --reflink=auto "$p/." "$tgt/" 2>/dev/null; then del_paced "$tgt"; rm -f "$stamp"; : > "$bo"; emit failed "$p" "copy to the deps filesystem failed"; return; fi
  if [ -n "$(find "$p" -newer "$stamp" -print -quit 2>/dev/null)" ]; then del_paced "$tgt"; rm -f "$stamp"; : > "$bo"; emit pending "$p" "written during the copy"; return; fi
  rm -f "$stamp"
  mkdir -p "$TRASH"; t=$TRASH/$(date +%s)-$(printf '%s' "$p" | sha1sum | cut -c1-8)
  pm=$(stat -c %y "${p%/*}" 2>/dev/null)
  mv "$p" "$t" || { del_paced "$tgt"; emit failed "$p" "could not move it aside"; return; }
  if bind "$p" "$tgt"; then
    record "$p" "$tgt" "$kind"; echo "$p" >> "$MOVED"
    emit moved "$p" "$kind, $(du -sk "$tgt" 2>/dev/null | cut -f1) KB"
  else
    rmdir "$p" 2>/dev/null; mv "$t" "$p"; del_paced "$tgt"; emit failed "$p" "mount failed; put back"
  fi
  [ -n "$pm" ] && touch -d "$pm" "${p%/*}" 2>/dev/null
}

# ── caches the box's older layouts left on saved disks ───────────────────────
caches() {
  # /work/.cache as a real folder (boxes set up before the scratch disk):
  # pure caches, never copied, moved aside and deleted.
  if [ -d "$WORK/.cache" ] && [ ! -L "$WORK/.cache" ] && [ ! -e "$WORK/.cache/.pt-keep" ]; then
    if [ "$MODE" = plan ]; then emit would-move "$WORK/.cache" "caches"
    elif [ "$MIGRATE" = 1 ] && ! busy; then
      mkdir -p "$TRASH"; t=$TRASH/$(date +%s)-cache
      if mv "$WORK/.cache" "$t"; then ln -s "$SCR/cache" "$WORK/.cache" && chown -h "$U:$U" "$WORK/.cache"; emit moved "$WORK/.cache" "caches: $SCR/cache"; fi
    fi
  fi
  # cargo's registry and git checkouts (CARGO_HOME is on the machine disk).
  ch=${CARGO_HOME:-/opt/pt/cargo}
  for d in registry git; do
    [ -d "$ch" ] || continue
    if [ -d "$ch/$d" ] && [ ! -L "$ch/$d" ]; then
      [ "$MODE" = plan ] && { emit would-move "$ch/$d" "cargo $d"; continue; }
      [ "$MIGRATE" = 1 ] || continue
      busy && continue
      mkdir_user "$SCR/cache/cargo/$d"
      t="$ch/.pt-trash-$d-$(date +%s)"
      mv "$ch/$d" "$t" && ln -s "$SCR/cache/cargo/$d" "$ch/$d" && chown -h "$U:$U" "$ch/$d" && emit moved "$ch/$d" "cargo $d: refetched on use" && (del_paced "$t" >/dev/null 2>&1 &)
    elif [ ! -e "$ch/$d" ] && [ "$MODE" != plan ]; then
      mkdir_user "$SCR/cache/cargo/$d"; ln -s "$SCR/cache/cargo/$d" "$ch/$d" && chown -h "$U:$U" "$ch/$d"
    fi
  done
  # The env names scratch paths when the mode file says scratch.
  if [ "$MODE" != plan ] && [ -w /etc/pt-experience ] && [ "$(cat /etc/pt-experience/work 2>/dev/null)" = local ]; then
    echo scratch > /etc/pt-experience/work && emit set /etc/pt-experience/work "scratch: new shells use the scratch caches"
  fi
}

# ── GC: placements whose worktree is gone ────────────────────────────────────
# in_checkout <dir>: a .git (folder or file) at or above it, under $WORK.
in_checkout() {
  d=$1
  while :; do
    [ -e "$d/.git" ] && return 0
    case "$d" in "$WORK"|/|'') return 1 ;; esac
    d=${d%/*}
  done
}
gc() {
  [ -f "$MAN" ] || return 0
  while IFS="$T" read -r link tgt kind; do
    [ -n "$link" ] || continue
    in_checkout "${link%/*}" && continue
    [ "$MODE" = plan ] && { emit would-free "$link" "$kind"; continue; }
    mounted "$link" && umount -l "$link" 2>/dev/null
    [ -d "$link" ] && rmdir "$link" 2>/dev/null
    # The empty folders the removal left behind it, up to its worktree.
    d=${link%/*}
    while [ "$d" != "$WORK" ] && [ -d "$d" ] && [ -z "$(ls -A "$d" 2>/dev/null)" ]; do rmdir "$d" 2>/dev/null || break; d=${d%/*}; done
    case "$tgt" in "$DEPS"/p/*) del_paced "$tgt" ;; esac
    unrecord "$link"
    if [ -f "$HAD" ]; then grep -vxF "$link" "$HAD" > "$HAD.new"; mv "$HAD.new" "$HAD"; fi
    emit freed "$link" "$kind"
  done < "$MAN"
  # Targets no placement names (a crash between copy and record).
  if [ -d "$DEPS/p" ] && [ "$MODE" != plan ]; then
    for tg in "$DEPS"/p/*; do
      [ -d "$tg" ] || continue
      grep -q "$T$tg$T" "$MAN" 2>/dev/null || { [ -n "$(find "$tg" -maxdepth 0 -mmin +60 2>/dev/null)" ] && del_paced "$tg"; }
    done
  fi
  # The trash: what placement moved aside, deleted paced on the disk's pressure.
  if [ -d "$TRASH" ] && [ "$MODE" != plan ]; then
    for x in "$TRASH"/*; do [ -e "$x" ] && del_paced "$x"; done
  fi
}

# ── rehydrate: dependencies back after a start on an empty scratch disk ──────
# Only node_modules, only with a lockfile, only for worktrees used in the
# last 7 days, one install per scan, never while another runs. Build output
# (.next, target, .turbo) comes back by itself at the next build.
installed() { # installed <node_modules>: a finished install's marker, newer than the lockfile
  m=; for f in .modules.yaml .package-lock.json .yarn-integrity .yarn-state.yml .bun-tag; do [ -e "$1/$f" ] && m="$1/$f" && break; done
  d=${1%/node_modules}
  [ -n "$m" ] || { [ -n "$(ls -A "$1" 2>/dev/null)" ] && { [ -e "$d/bun.lock" ] || [ -e "$d/bun.lockb" ]; }; return; }
  for l in pnpm-lock.yaml package-lock.json yarn.lock bun.lock bun.lockb; do
    [ -e "$d/$l" ] && [ "$d/$l" -nt "$m" ] && return 1
  done
  return 0
}
rehydrate() {
  [ -f "$MAN" ] || return 0
  [ "$MODE" = plan ] && return 0
  # What was installed once is remembered on /work (saved): after a start on
  # an empty scratch disk it is what comes back, and nothing else.
  awk -F '\t' '$3 == "node_modules" { print $1 }' "$MAN" | while IFS= read -r nm; do
    mounted "$nm" && installed "$nm" && ! grep -qxF "$nm" "$HAD" 2>/dev/null && echo "$nm" >> "$HAD"
  done
  [ "$REHYDRATE" = 1 ] || return 0
  busy && return 0
  [ -f "$HAD" ] || return 0
  awk -F '\t' '$3 == "node_modules" { print $1 }' "$MAN" | grep -xF -f "$HAD" | while IFS= read -r nm; do
    d=${nm%/node_modules}
    mounted "$nm" || continue
    installed "$nm" && continue
    root=$(as_user git -C "$d" rev-parse --show-toplevel 2>/dev/null) || continue
    gd=$(as_user git -C "$d" rev-parse --absolute-git-dir 2>/dev/null)
    [ -n "$(find "$root" "$gd/HEAD" "$gd/index" -maxdepth 0 -mtime -7 -print -quit 2>/dev/null)" ] || { emit later "$nm" "unused for 7 days: installs at its next use"; continue; }
    if [ -e "$d/pnpm-lock.yaml" ]; then c="pnpm install --frozen-lockfile --prefer-offline"
    elif [ -e "$d/bun.lock" ] || [ -e "$d/bun.lockb" ]; then c="bun install --frozen-lockfile"
    elif [ -e "$d/yarn.lock" ]; then c="yarn install --frozen-lockfile --prefer-offline"
    elif [ -e "$d/package-lock.json" ]; then c="npm install --prefer-offline --no-audit --no-fund"
    else continue; fi
    t0=$(date +%s)
    printf '%s %s: %s\n' "$(date -u +%FT%TZ)" "$d" "$c" >> "$LOG"
    if as_user nice -n 10 bash -lc "cd '$d' && CI=1 timeout 1800 $c" >> "$LOG" 2>&1 </dev/null; then
      emit rehydrated "$nm" "$c in $(( $(date +%s) - t0 )) s"
    else
      emit failed "$nm" "$c failed (see $LOG); it runs again at the next scan"
    fi
    break
  done
}

# ── main ─────────────────────────────────────────────────────────────────────
if ! mounted "$SCR"; then emit skip "$SCR" "no scratch disk on this box"; exit 0; fi
if [ "$(cat /etc/pt-experience/work 2>/dev/null)" = shared ]; then emit skip "$WORK" "a shared /work: each box keeps its own (ptxp work localize)"; exit 0; fi
if off; then emit skip "$WORK" "off ($RULES)"; exit 0; fi
[ "$MODE" = plan ] || mkdir -p "$SCR/.pt"
case "$MODE" in
  ensure) ensure; exit 0 ;;
  plan) ;;
  *) ensure ;;
esac
# The checkouts: from the list workscan.rs wrote (git's own registry, no walk
# of /work), else (an older caller) found the old way.
checkouts() {
  if [ -n "${CHECKOUTS:-}" ] && [ -f "$CHECKOUTS" ]; then
    awk -F '\t' -v w="$WORK" 'index($3, w "/") == 1 { print $3 "\t" $5 }' "$CHECKOUTS"
  else
    find "$WORK" -maxdepth 6 \( -name node_modules -o -name target -o -name .next -o -name '.ptxp-old*' -o -path "$WORK/.cache" -o -path "$WORK/.recovered" -o -path "$WORK/.pt" -o -name lost+found \) -prune -o -name .git -print -prune 2>/dev/null |
      while IFS= read -r g; do printf '%s\t\n' "${g%/.git}"; done
  fi
}
# A worktree whose decisions were all final last time (every candidate placed
# or kept, nothing waiting) is skipped while its index and the rules are the
# same files: an idle box's scan stats a few hundred files instead of reading
# trees. Only a full scan uses and writes this (not --plan, not one checkout).
SETTLED=$SCR/.pt/settled
key_of() { stat -c '%Y.%s.%i' "$1" 2>/dev/null; }
CACHE=0; [ "$MODE" = scan ] && [ -z "$ONLY" ] && CACHE=1
if [ "$CACHE" = 1 ]; then
  RKEY=rules:$(key_of "$RULES")
  # New rules, or a placed folder written while unmounted (ensure): all again.
  if [ "$(head -n 1 "$SETTLED" 2>/dev/null)" != "$RKEY" ] || [ -e "$UNSETTLE" ]; then : > "$SETTLED"; fi
  rm -f "$UNSETTLE"
  echo "$RKEY" > "$SETTLED.new"
fi
checkouts | while IFS="$T" read -r r idx; do
    [ -n "$ONLY" ] && case "$r" in "$ONLY"|"$ONLY"/*) ;; *) continue ;; esac
    [ -d "$r" ] || continue
    k=; [ "$CACHE" = 1 ] && [ -n "$idx" ] && k=$(key_of "$idx")
    if [ -n "$k" ] && grep -qxF "$r$T$k" "$SETTLED" 2>/dev/null; then echo "$r$T$k" >> "$SETTLED.new"; continue; fi
    o=$(candidates "$r" | while IFS="$T" read -r kind p; do place "$r" "$kind" "$p"; done)
    [ -n "$o" ] && printf '%s\n' "$o"
    case "$o" in *"${T}pending${T}"*|*"${T}failed${T}"*) ;; *) [ -n "$k" ] && echo "$r$T$k" >> "$SETTLED.new" ;; esac
  done
[ "$CACHE" = 1 ] && mv "$SETTLED.new" "$SETTLED"
caches
gc
rm -f "$MOVED"
rehydrate
rm -f "$SCR/.pt/busy.$$" "$SCR/.pt/busy.$$.new" "$SCR/.pt/procs.$$" "$SCR/.pt/procs.$$.new"
exit 0
