#!/usr/bin/env bash
# Filesystem-semantic acceptance for the disposable local JuiceFS rig. It never
# contacts a Platinum API, Development, CAS, object-FUSE, or a host agent.
set -euo pipefail

readonly PROJECT='pt-juicefs-rig-20260828'
RIG_ROOT=$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
STATE="$RIG_ROOT/.state"
readonly ROOT='/mnt/jfs/rig-e2e'
readonly GIT_EXPORT_A="$ROOT/git/export-a"
readonly GIT_EXPORT_B="$ROOT/git/export-b"
# The canonical bare repository is deliberately inside the real CE namespace.
# `/system` is the host-only portion of the shared filesystem contract: client
# commands below model host work and never export it to the guest-visible trees.
readonly GIT_BARE='/mnt/jfs/system/git/rig-project.git'
readonly GIT_BARE_PATH='/system/git/rig-project.git'
readonly GIT_DIR_A="$GIT_BARE/workspaces/host-a.git"
readonly GIT_DIR_B="$GIT_BARE/workspaces/host-b.git"
readonly GIT_DIR_MERGE="$GIT_BARE/workspaces/merge.git"
readonly GIT_WORK_MERGE="$GIT_BARE/worktrees/merge"
# shellcheck source=lib.sh
source "$RIG_ROOT/lib.sh"

die() { echo "juicefs-rig verify: $*" >&2; exit 64; }
[[ "$RIG_ROOT" == */infra/test/juicefs-rig ]] || die 'refusing to run outside infra/test/juicefs-rig'
[[ "$STATE" == "$RIG_ROOT/.state" && "$(dirname -- "$STATE")" == "$RIG_ROOT" ]] || die 'unsafe state path'
[[ -f "$STATE/rig-id" && ! -L "$STATE/rig-id" && "$(<"$STATE/rig-id")" == "$PROJECT" ]] || die 'fixed rig state marker is absent or mismatched'
[[ "$ROOT" == /mnt/jfs/rig-e2e ]] || die 'unsafe fixed JuiceFS test root'

compose() { juicefs_rig_compose --project-name "$PROJECT" --project-directory "$RIG_ROOT" -f "$RIG_ROOT/compose.yaml" "$@"; }
# `docker compose exec` starts a new process, so it cannot inherit the mount
# daemon's environment. Source the root-only runtime file without passing a
# secret in an argv or metadata URL.
client() { compose exec -T "$1" sh -eu -c '. /run/juicefs-meta.env; export META_PASSWORD; exec sh -eu -c "$1"' sh "$2"; }
minio_namespace_bytes() {
  # Only emit an aggregate byte count. The dedicated MinIO path and credentials
  # remain inside this one-off labeled container and never enter test output.
  compose run --rm --no-deps --entrypoint /bin/sh minio-bucket -ec '
    mc alias set rig "$MINIO_ENDPOINT" "$MINIO_ROOT_USER" "$MINIO_ROOT_PASSWORD" >/dev/null
    # The pinned mc image intentionally contains only mc and /bin/sh: parse
    # its single JSON usage record with POSIX shell expansion, not sed/awk.
    [ "$JFS_PREFIX" = "$JFS_FILESYSTEM_NAME" ] || exit 2
    # CE writes under the formatted filesystem name, not a synthetic suffix
    # supplied to --bucket. This is the physical namespace the policy must
    # isolate from CAS/object-FUSE siblings.
    result=$(mc du --json "rig/$JFS_BUCKET/$JFS_FILESYSTEM_NAME") || exit $?
    case "$result" in
      *\"size\":*) bytes=${result#*\"size\":}; bytes=${bytes%%,*} ;;
      *) exit 1 ;;
    esac
    case "$bytes" in
      ""|*[!0-9]*) exit 1 ;;
      *) printf "%s\\n" "$bytes" ;;
    esac
  '
}
minio_physical_namespace_present() {
  compose run --rm --no-deps --entrypoint /bin/sh minio-bucket -ec '
    mc alias set rig "$MINIO_ENDPOINT" "$MINIO_ROOT_USER" "$MINIO_ROOT_PASSWORD" >/dev/null
    [ "$JFS_PREFIX" = "$JFS_FILESYSTEM_NAME" ] || exit 2
    # A nonempty listing proves CE materialized its real filesystem-name
    # namespace. Keep the object names and storage coordinates out of output.
    listing=$(mc ls "rig/$JFS_BUCKET/$JFS_FILESYSTEM_NAME/") || exit $?
    [ -n "$listing" ]
  '
}
now_ms() { python3 -c 'import time; print(time.time_ns() // 1_000_000)'; }
EVIDENCE="$STATE/evidence.tsv"
umask 077
: >"$EVIDENCE"
printf 'step\tstarted_ms\tfinished_ms\tresult\n' >"$EVIDENCE"
record() { printf '%s\t%s\t%s\t%s\n' "$1" "$2" "$3" "$4" >>"$EVIDENCE"; }
step() {
  local name=$1 start finish
  shift
  start=$(now_ms)
  "$@"
  finish=$(now_ms)
  record "$name" "$start" "$finish" pass
  printf 'pass %-34s %sms\n' "$name" "$((finish - start))"
}
wait_for() {
  local service=$1 attempt=0 id state
  id=$(compose ps -q "$service")
  [[ -n "$id" ]] || return 1
  until [[ "$(juicefs_rig_docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$id")" == healthy ]]; do
    attempt=$((attempt + 1))
    [[ "$attempt" -lt 90 ]] || return 1
    sleep 1
  done
}
wait_for_client_read() {
  local service=$1 path=$2 expected=$3 attempt=0 actual
  until actual=$(client "$service" "sha256sum '$path' | awk '{print \$1}'" 2>/dev/null); do
    attempt=$((attempt + 1))
    [[ "$attempt" -lt 90 ]] || return 1
    sleep 1
  done
  [[ "$actual" == "$expected" ]]
}

"$RIG_ROOT/status.sh" >/dev/null
[ "${JFS_PREFIX:-}" = "${JFS_FILESYSTEM_NAME:-}" ] || die 'configured JuiceFS policy prefix must equal CE physical filesystem prefix'
platform=$(<"$STATE/platform")
printf '%s\n' "$platform"
if [[ "$platform" == platform=container-substitute-no-kvm ]]; then
  printf 'note: macOS/no-KVM: privileged Linux client containers prove FUSE filesystem semantics only; no guest or virtiofs result is claimed.\n'
fi

step physical_object_namespace minio_physical_namespace_present

step clean_fixture client client-a "if [ -e '$ROOT' ]; then juicefs rmr --skip-trash '$ROOT'; fi; mkdir -p '$ROOT/shared' '$ROOT/atomic' '$ROOT/locks' '$ROOT/quota' '$ROOT/checkpoint'"

concurrent_rw() {
  client client-a "dd if=/dev/zero of='$ROOT/shared/client-a.bin' bs=1M count=8 status=none; sha256sum '$ROOT/shared/client-a.bin' > '$ROOT/shared/client-a.sha'" &
  local a=$!
  client client-b "dd if=/dev/zero of='$ROOT/shared/client-b.bin' bs=1M count=8 status=none; sha256sum '$ROOT/shared/client-b.bin' > '$ROOT/shared/client-b.sha'" &
  local b=$!
  wait "$a" "$b"
  client client-a "sha256sum -c '$ROOT/shared/client-b.sha'"
  client client-b "sha256sum -c '$ROOT/shared/client-a.sha'"
}
step concurrent_separate_file_rw concurrent_rw

atomic_rename() {
  client client-a "i=1; while [ \$i -le 200 ]; do printf 'generation-%s\\n' \$i > '$ROOT/atomic/.next'; mv '$ROOT/atomic/.next' '$ROOT/atomic/current'; i=\$((i + 1)); done" &
  local writer=$!
  client client-b "i=1; while [ \$i -le 400 ]; do if [ -f '$ROOT/atomic/current' ]; then grep -Eq '^generation-[0-9]+$' '$ROOT/atomic/current'; fi; i=\$((i + 1)); done"
  wait "$writer"
}
step atomic_rename atomic_rename

flock_counter() {
  client client-a "printf 0 > '$ROOT/locks/counter'; for i in \$(seq 1 20); do flock '$ROOT/locks/counter.lock' sh -ec 'n=\$(cat \"$ROOT/locks/counter\"); printf %s \$((n + 1)) > \"$ROOT/locks/.counter\"; mv \"$ROOT/locks/.counter\" \"$ROOT/locks/counter\"'; done" &
  local a=$!
  client client-b "for i in \$(seq 1 20); do flock '$ROOT/locks/counter.lock' sh -ec 'n=\$(cat \"$ROOT/locks/counter\"); printf %s \$((n + 1)) > \"$ROOT/locks/.counter\"; mv \"$ROOT/locks/.counter\" \"$ROOT/locks/counter\"'; done" &
  local b=$!
  wait "$a" "$b"
  [[ "$(client client-a "cat '$ROOT/locks/counter'")" == 40 ]]
}
step flock_counter flock_counter

fcntl_counter() {
  client client-a "printf 0 > '$ROOT/locks/fcntl-counter'"
  client client-a "python3 /opt/rig/fcntl-counter.py '$ROOT/locks/fcntl-counter' 20" &
  local a=$!
  client client-b "python3 /opt/rig/fcntl-counter.py '$ROOT/locks/fcntl-counter' 20" &
  local b=$!
  wait "$a" "$b"
  [[ "$(client client-a "cat '$ROOT/locks/fcntl-counter'")" == 40 ]]
}
step fcntl_posix_lock_counter fcntl_counter

unlocked_same_file() {
  # This is deliberately observational. Independent uncoordinated writes have
  # no application-level atomicity contract; record a checksum but never turn a
  # last-writer/mixed result into an asserted data-integrity guarantee.
  client client-a "dd if=/dev/zero of='$ROOT/shared/unlocked.bin' bs=1M count=8 conv=notrunc status=none" &
  local a=$!
  client client-b "dd if=/dev/urandom of='$ROOT/shared/unlocked.bin' bs=1M count=8 conv=notrunc status=none" &
  local b=$!
  wait "$a" "$b"
  client client-a "sha256sum '$ROOT/shared/unlocked.bin' >/dev/null"
}
step unlocked_same_file_observed unlocked_same_file

# O_APPEND from two clients.
#
# This is the semantic a shared filesystem is most often assumed to have and the
# one this stack does not provide. An `open(O_APPEND)` write does not ask the
# filesystem to append: the kernel derives the offset from the inode's cached
# length and sends an ordinary offset write. One client's writes are therefore
# serialised (one inode, one inode_lock) and two clients' are not — they compute
# the same offset and land on each other, which is silent: every write returns
# success.
#
# The rig's clients mount with --attr-cache 0 --entry-cache 0 --dir-entry-cache 0,
# which is TIGHTER than the deployed host mount (1/1/1 in
# infra/scripts/juicefs-mount.sh). Whatever loss is recorded here is therefore a
# LOWER bound on the deployed loss, never a measurement of it.
readonly APPEND_LINES=200
append_writer() {
  # One line per iteration, tagged by client, flushed by the shell's own write.
  local service=$1 tag=$2 guard=$3 target=$4
  local body="i=1; while [ \$i -le $APPEND_LINES ]; do printf '%s-%s\\n' $tag \$i >> '$target'; i=\$((i + 1)); done"
  if [ "$guard" = locked ]; then
    body="i=1; while [ \$i -le $APPEND_LINES ]; do flock '$target.lock' sh -ec \"printf '%s-%s\\n' $tag \$i >> '$target'\"; i=\$((i + 1)); done"
  fi
  client "$service" "$body"
}
# Count lines that are exactly one whole record. Anything else is a tear: a line
# carrying two writers' bytes, or a fragment of one.
append_intact() { client client-a "grep -cxE '(a|b)-[0-9]+' '$1' || true"; }
append_total() { client client-a "wc -l < '$1' | tr -d ' '"; }

guarded_append() {
  local target="$ROOT/shared/append-locked"
  client client-a ": > '$target'; : > '$target.lock'"
  append_writer client-a a locked "$target" &
  local a=$!
  append_writer client-b b locked "$target" &
  local b=$!
  wait "$a" "$b"
  local total intact
  total=$(append_total "$target"); intact=$(append_intact "$target")
  printf '     guarded append: %s/%s lines, %s intact\n' "$total" "$((APPEND_LINES * 2))" "$intact"
  # flock IS correct across JuiceFS clients (see flock_counter above), so an
  # application that serialises its own appends loses nothing. This is the only
  # multi-writer append pattern this filesystem supports, and it is asserted.
  [[ "$total" == "$((APPEND_LINES * 2))" && "$intact" == "$((APPEND_LINES * 2))" ]]
}
step guarded_cross_client_append guarded_append

unguarded_append() {
  local target="$ROOT/shared/append-unlocked"
  client client-a ": > '$target'"
  append_writer client-a a plain "$target" &
  local a=$!
  append_writer client-b b plain "$target" &
  local b=$!
  wait "$a" "$b"
  local total intact
  total=$(append_total "$target"); intact=$(append_intact "$target")
  printf '     unguarded append: %s/%s lines, %s intact, %s torn\n' \
    "$total" "$((APPEND_LINES * 2))" "$intact" "$((total - intact))"
  record unguarded_append_intact "$intact" "$((APPEND_LINES * 2))" observed
  # Deliberately not asserted in either direction. Asserting completeness would
  # claim a guarantee that does not exist; asserting loss would make a passing
  # run depend on losing a race. The counts are the evidence — a run that
  # reports 400/400 here is a result to investigate, not a result to celebrate.
  [[ "$total" -ge 0 ]]
}
step unguarded_cross_client_append_observed unguarded_append

ro_denial() {
  if client client-ro "printf denied > '$ROOT/ro-denied'" >/dev/null 2>&1; then
    echo 'read-only client unexpectedly wrote' >&2
    return 1
  fi
  client client-a "test ! -e '$ROOT/ro-denied'"
}
step read_only_denial ro_denial

# These are real CE-backed Git worktrees. The canonical bare repository and
# independent per-host gitdirs live under /system/git/rig-project.git, while
# each exported directory holds project files only. No network remote is ever
# configured: host-side fetch/push uses the canonical bare path for that one
# command, and the guest-visible tree deliberately cannot discover .git.
GIT_A_HEAD=
GIT_B_HEAD=
GIT_A_WORKTREE_SHA=
git_project_bootstrap() {
  client client-a "if [ -e '$GIT_BARE' ]; then juicefs rmr --skip-trash '$GIT_BARE'; fi; mkdir -p '$GIT_BARE'; juicefs quota set \"\$JFS_META_URL\" --path '$GIT_BARE_PATH' --capacity 1 --inodes 2048 >/dev/null; git init --bare --initial-branch=main '$GIT_BARE' >/dev/null; mkdir -p '$GIT_BARE/workspaces' '$GIT_BARE/worktrees'; seed=\$(mktemp -d); trap 'rm -rf -- \"\$seed\"' EXIT HUP INT TERM; git -C \"\$seed\" init --initial-branch=main >/dev/null; git -C \"\$seed\" config user.name juicefs-rig-host; git -C \"\$seed\" config user.email juicefs-rig-host@invalid; printf 'juicefs-rig baseline\\n' > \"\$seed/README.md\"; printf 'baseline\\n' > \"\$seed/conflict.txt\"; git -C \"\$seed\" add README.md conflict.txt; git -C \"\$seed\" commit -m baseline >/dev/null; git -C \"\$seed\" -c protocol.file.allow=always push '$GIT_BARE' HEAD:refs/heads/main >/dev/null; rm -rf -- \"\$seed\"; trap - EXIT HUP INT TERM; juicefs quota check \"\$JFS_META_URL\" --path '$GIT_BARE_PATH' --repair >/dev/null; juicefs quota get \"\$JFS_META_URL\" --path '$GIT_BARE_PATH' | grep -Fq '$GIT_BARE_PATH'; git --git-dir='$GIT_BARE' rev-parse refs/heads/main | grep -Eq '^[0-9a-f]{40}$'"
}
git_workspace_open() {
  local service=$1 gitdir=$2 worktree=$3 branch=$4 base=$5 gitdir_path=${2#/mnt/jfs}
  client "$service" "if [ -e '$gitdir' ]; then juicefs rmr --skip-trash '$gitdir'; fi; mkdir -p '$gitdir' '$worktree'; git --git-dir='$gitdir' init --bare --initial-branch='$branch' >/dev/null; git --git-dir='$gitdir' config user.name juicefs-rig-host; git --git-dir='$gitdir' config user.email juicefs-rig-host@invalid; git --git-dir='$gitdir' -c protocol.file.allow=always fetch '$GIT_BARE' '$base' >/dev/null; git --git-dir='$gitdir' --work-tree='$worktree' checkout -f -B '$branch' FETCH_HEAD >/dev/null; test ! -e '$worktree/.git'; test ! -e '$worktree/.gitdir'; test ! -e '$worktree/system'; test ! -e '$worktree/.platinum-org'; ! git -C '$worktree' rev-parse --git-dir >/dev/null 2>&1; test -z \"\$(git --git-dir='$gitdir' remote)\""
}
git_checkpoint() {
  local service=$1 gitdir=$2 worktree=$3 branch=$4 message=$5
  client "$service" "git --git-dir='$gitdir' --work-tree='$worktree' add -A; git --git-dir='$gitdir' --work-tree='$worktree' commit -m '$message' >/dev/null; git --git-dir='$gitdir' -c protocol.file.allow=always push '$GIT_BARE' HEAD:refs/heads/'$branch' >/dev/null; git --git-dir='$gitdir' rev-parse HEAD"
}
git_semantics() {
  git_project_bootstrap
  git_workspace_open client-a "$GIT_DIR_A" "$GIT_EXPORT_A" branch-a refs/heads/main
  git_workspace_open client-b "$GIT_DIR_B" "$GIT_EXPORT_B" branch-b refs/heads/main
  client client-a "printf branch-a > '$GIT_EXPORT_A/conflict.txt'; git --git-dir='$GIT_DIR_A' --work-tree='$GIT_EXPORT_A' status --porcelain | grep -Fq conflict.txt; git --git-dir='$GIT_DIR_A' --work-tree='$GIT_EXPORT_A' diff -- conflict.txt | grep -Fq branch-a"
  client client-b "printf branch-b > '$GIT_EXPORT_B/conflict.txt'; git --git-dir='$GIT_DIR_B' --work-tree='$GIT_EXPORT_B' status --porcelain | grep -Fq conflict.txt; git --git-dir='$GIT_DIR_B' --work-tree='$GIT_EXPORT_B' diff -- conflict.txt | grep -Fq branch-b"
  GIT_A_HEAD=$(git_checkpoint client-a "$GIT_DIR_A" "$GIT_EXPORT_A" branch-a checkpoint-a)
  GIT_B_HEAD=$(git_checkpoint client-b "$GIT_DIR_B" "$GIT_EXPORT_B" branch-b checkpoint-b)
  [[ "$GIT_A_HEAD" =~ ^[0-9a-f]{40}$ && "$GIT_B_HEAD" =~ ^[0-9a-f]{40}$ ]]
  # Repeating the same push is the bounded local analogue of a checkpoint
  # retry: it must preserve the already-recorded head.
  [[ "$(client client-a "git --git-dir='$GIT_DIR_A' -c protocol.file.allow=always push '$GIT_BARE' HEAD:refs/heads/branch-a >/dev/null; git --git-dir='$GIT_DIR_A' rev-parse HEAD")" == "$GIT_A_HEAD" ]]
  client client-a "if [ -e '$GIT_DIR_MERGE' ]; then juicefs rmr --skip-trash '$GIT_DIR_MERGE'; fi; if [ -e '$GIT_WORK_MERGE' ]; then juicefs rmr --skip-trash '$GIT_WORK_MERGE'; fi; mkdir -p '$GIT_DIR_MERGE' '$GIT_WORK_MERGE'; git --git-dir='$GIT_DIR_MERGE' init --bare --initial-branch=main >/dev/null; git --git-dir='$GIT_DIR_MERGE' config user.name juicefs-rig-host; git --git-dir='$GIT_DIR_MERGE' config user.email juicefs-rig-host@invalid; git --git-dir='$GIT_DIR_MERGE' -c protocol.file.allow=always fetch '$GIT_BARE' refs/heads/main:refs/remotes/canonical/main refs/heads/branch-a:refs/remotes/canonical/branch-a refs/heads/branch-b:refs/remotes/canonical/branch-b >/dev/null; git --git-dir='$GIT_DIR_MERGE' --work-tree='$GIT_WORK_MERGE' checkout -f -B main refs/remotes/canonical/main >/dev/null; git --git-dir='$GIT_DIR_MERGE' --work-tree='$GIT_WORK_MERGE' merge --no-edit refs/remotes/canonical/branch-a >/dev/null; git --git-dir='$GIT_DIR_MERGE' -c protocol.file.allow=always push '$GIT_BARE' HEAD:refs/heads/main >/dev/null; git --git-dir='$GIT_DIR_MERGE' log --oneline -2 | grep -Fq checkpoint-a; if git --git-dir='$GIT_DIR_MERGE' --work-tree='$GIT_WORK_MERGE' merge --no-edit refs/remotes/canonical/branch-b >/dev/null 2>&1; then exit 1; fi; git --git-dir='$GIT_DIR_MERGE' --work-tree='$GIT_WORK_MERGE' diff --name-only --diff-filter=U | grep -Fxq conflict.txt; git --git-dir='$GIT_DIR_MERGE' --work-tree='$GIT_WORK_MERGE' merge --abort; test -z \"\$(git --git-dir='$GIT_DIR_MERGE' remote)\"; juicefs quota check \"\$JFS_META_URL\" --path '$GIT_BARE_PATH' --repair >/dev/null; juicefs quota get \"\$JFS_META_URL\" --path '$GIT_BARE_PATH' | grep -Fq '$GIT_BARE_PATH'"
  # Restore is a host-side checkout into the exported tree. The project
  # directory remains a plain directory before and after that restore.
  client client-a "printf changed-after-checkpoint > '$GIT_EXPORT_A/conflict.txt'; git --git-dir='$GIT_DIR_A' --work-tree='$GIT_EXPORT_A' reset --hard '$GIT_A_HEAD' >/dev/null; test \"\$(cat '$GIT_EXPORT_A/conflict.txt')\" = branch-a; test ! -e '$GIT_EXPORT_A/.git'; ! git -C '$GIT_EXPORT_A' remote -v >/dev/null 2>&1"
  GIT_A_WORKTREE_SHA=$(client client-a "sha256sum '$GIT_EXPORT_A/conflict.txt' | awk '{print \$1}'")
  [[ "$GIT_A_WORKTREE_SHA" =~ ^[0-9a-f]{64}$ ]]
  # The exported Git tree is governed by a real JuiceFS directory quota. The
  # hard quota failure is asserted separately by quota_behaviour below.
  client client-a "juicefs quota set \"\$JFS_META_URL\" --path '/rig-e2e/git' --capacity 1 --inodes 64 >/dev/null; juicefs quota get \"\$JFS_META_URL\" --path '/rig-e2e/git' | grep -Fq '/rig-e2e/git'"
}
step hidden_git_worktrees_checkpoint_merge_conflict_restore git_semantics

quota_behaviour() {
  local q="$ROOT/quota" quota_path='/rig-e2e/quota' object_bytes
  # The JuiceFS quota CLI expects a path relative to the filesystem root,
  # whereas file IO above uses the client's mounted path.
  # CE accepts binary-unit quota strings (`32M`, `16M`) and stores the parsed
  # bytes. Keep the fixture small while exercising a real FUSE write rather
  # than a sparse inode whose apparent length can be reconciled without any
  # corresponding data-block allocation.
  client client-a "juicefs quota set \"\$JFS_META_URL\" --path '$quota_path' --capacity 32M --inodes 64 >/dev/null; juicefs quota get \"\$JFS_META_URL\" --path '$quota_path' | grep -Fq '$quota_path'"
  client client-a "dd if=/dev/urandom of='$q/payload.bin' bs=1M count=12 conv=fsync status=none"
  local payload
  payload=$(client client-a "sha256sum '$q/payload.bin' | awk '{print \$1}'")
  # quota get is the metadata enforcement authority. Its nonzero used-byte and
  # used-inode columns prove a MinIO-backed object write cannot bypass the
  # JuiceFS accounted namespace.
  # CE 1.4.1 requires an explicit quota consistency reconciliation to account
  # writes that preceded the quota. Prove the logical-byte/inode readback
  # after it, then lower the quota with a strict fresh summary before asserting
  # the kernel errno from the client write.
  client client-a "juicefs quota check \"\$JFS_META_URL\" --path '$quota_path' --repair --strict >/dev/null; juicefs quota get \"\$JFS_META_URL\" --path '$quota_path' | awk -F'|' -v p='$quota_path' '\$0 ~ p { gsub(/ /, \"\", \$4); gsub(/ /, \"\", \$7); if (\$4 ~ /^[1-9]/ && \$7 ~ /^[1-9]/) ok=1 } END { exit ok ? 0 : 1 }'"
  # The MinIO namespace stays bounded while the directory quota reports the
  # same real guest data. Object bytes are evidence only, never the capacity
  # enforcement authority.
  object_bytes=$(minio_namespace_bytes)
  [[ "$object_bytes" =~ ^[0-9]+$ && "$object_bytes" -lt $((64 * 1024 * 1024)) ]]
  client client-a "juicefs quota set \"\$JFS_META_URL\" --path '$quota_path' --capacity 16M --inodes 64 --strict >/dev/null; juicefs quota get \"\$JFS_META_URL\" --path '$quota_path' | awk -F'|' -v p='$quota_path' '\$0 ~ p { gsub(/ /,x,\$3); gsub(/ /,x,\$4); gsub(/ /,x,\$5); if (\$3 == \"16MiB\" && \$4 ~ /^[1-9]/ && \$5 ~ /^[1-9][0-9]*%\$/) ok=1 } END { exit ok ? 0 : 1 }'"
  # Restart the exact guest-side client after the metadata readback. This
  # avoids treating an old mount's cached quota as an enforcement result and
  # proves a freshly mounted guest receives the hard lower quota.
  compose restart client-a >/dev/null
  wait_for client-a
  [[ "$(client client-a "sha256sum '$q/payload.bin' | awk '{print \$1}'")" == "$payload" ]]
  client client-a "timeout 30 python3 /opt/rig/quota-failure.py '$q/growth.bin' bytes" | grep -Eq '^(EDQUOT|ENOSPC)$'
  [[ "$(client client-b "sha256sum '$q/payload.bin' | awk '{print \$1}'")" == "$payload" ]]
  client client-a "rm -f '$q/payload.bin' '$q/growth.bin'; juicefs quota check \"\$JFS_META_URL\" --path '$quota_path' --repair >/dev/null"
  client client-a "timeout 30 python3 /opt/rig/quota-failure.py '$q/inode' inodes" | grep -Eq '^(EDQUOT|ENOSPC)$'
  # The inode failure fixture creates empty directories.  Remove only those
  # exact, empty children; `rm -f` would falsely fail on them under `set -e`.
  client client-a "for inode_dir in '$q'/inode-*; do [ ! -d \"\$inode_dir\" ] || rmdir -- \"\$inode_dir\"; done; printf recovered > '$q/recovered'; test -s '$q/recovered'"
}
step capacity_inode_quota_lowering_recovery quota_behaviour

checkpoint_clone_restore() {
  local source="$ROOT/checkpoint/volumes/org-rig/vol-rig/live"
  local stage="$ROOT/checkpoint/volumes/org-rig/vol-rig/versions/.staging-snap-rig-op-rig"
  local version="$ROOT/checkpoint/volumes/org-rig/vol-rig/versions/snap-rig"
  local restored="$ROOT/checkpoint/volumes/org-rig/vol-rig-fork/live"
  local disposable="$ROOT/checkpoint/volumes/org-rig/vol-rig/versions/disposable-clone"
  # JuiceFS clone requires a non-existent destination.  Create only the
  # source/staging parent, then publish the immutable clone into a fresh
  # restore target.
  client client-a "if [ -e '$ROOT/checkpoint' ]; then juicefs rmr --skip-trash '$ROOT/checkpoint'; fi; mkdir -p '$source' \"\$(dirname '$stage')\" \"\$(dirname '$restored')\"; juicefs quota set \"\$JFS_META_URL\" --path '/rig-e2e/checkpoint' --capacity 1 --inodes 1024 >/dev/null; printf interrupted > '$stage.partial'; juicefs rmr --skip-trash '$stage.partial'; test ! -e '$stage.partial'; printf immutable > '$source/payload'; juicefs clone -p '$source' '$stage'; test -f '$stage/payload'; mv '$stage' '$version'; test ! -e '$stage'; printf mutated > '$source/payload'; juicefs clone -p '$version' '$restored'; test \"\$(cat '$version/payload')\" = immutable; test \"\$(cat '$restored/payload')\" = immutable; test \"\$(cat '$source/payload')\" = mutated; juicefs quota check \"\$JFS_META_URL\" --path '/rig-e2e/checkpoint' --repair >/dev/null; juicefs quota get \"\$JFS_META_URL\" --path '/rig-e2e/checkpoint' | grep -Fq '/rig-e2e/checkpoint'; juicefs clone -p '$version' '$disposable'; test -f '$disposable/payload'; juicefs quota check \"\$JFS_META_URL\" --path '/rig-e2e/checkpoint' --repair >/dev/null; juicefs quota get \"\$JFS_META_URL\" --path '/rig-e2e/checkpoint' | grep -Fq '/rig-e2e/checkpoint'; juicefs rmr --skip-trash '$disposable'; test ! -e '$disposable'; juicefs quota check \"\$JFS_META_URL\" --path '/rig-e2e/checkpoint' --repair >/dev/null; juicefs quota get \"\$JFS_META_URL\" --path '/rig-e2e/checkpoint' | grep -Fq '/rig-e2e/checkpoint'; test \"\$(cat '$version/payload')\" = immutable; test \"\$(cat '$restored/payload')\" = immutable"
}
step checkpoint_staged_clone_restore_immutability checkpoint_clone_restore

uncached_outage_recovery() {
  local object_dir="$ROOT/recovery" object_path="$ROOT/recovery/object-after-minio" outage_path="$ROOT/recovery/object-during-minio-outage.bin" metadata_path='/rig-e2e/quota'
  # Establish the directory while the mount is healthy.  Otherwise an ENOENT
  # from a missing parent could be mistaken for an object-store outage.
  client client-a "mkdir -p '$object_dir'; sync; test -d '$object_dir'"
  client client-b "test -d '$object_dir'"
  compose stop minio >/dev/null
  # A new 8 MiB fsync/sync is deliberately too large to prove merely an
  # inline/cached metadata update.  Do not remove a possibly staged partial
  # until MinIO has recovered.
  if client client-a "timeout 25 sh -ec 'dd if=/dev/urandom of=\"$outage_path\" bs=1M count=8 conv=fsync status=none; sync'" >/dev/null 2>&1; then
    echo 'new nontrivial object write unexpectedly succeeded while MinIO was down' >&2
    return 1
  fi
  compose start minio >/dev/null
  wait_for minio
  client client-a "rm -f '$outage_path'; printf recovered-after-minio > '$object_path'; sync; test \"\$(cat '$object_path')\" = recovered-after-minio"
  compose stop postgres >/dev/null
  if client client-a "timeout 12 juicefs quota get \"\$JFS_META_URL\" --path '$metadata_path'" >/dev/null 2>&1; then
    echo 'uncached metadata quota get unexpectedly succeeded while PostgreSQL was down' >&2
    return 1
  fi
  compose start postgres >/dev/null
  wait_for postgres
  client client-a "juicefs quota get \"\$JFS_META_URL\" --path '$metadata_path' | grep -Fq '$metadata_path'"
}
step uncached_metadata_object_outage_recovery uncached_outage_recovery

restart_recovery() {
  local path="$ROOT/shared/client-a.bin" checksum
  checksum=$(client client-a "sha256sum '$path' | awk '{print \$1}'")
  compose kill -s KILL client-b >/dev/null
  compose up --detach client-b >/dev/null
  wait_for client-b
  wait_for_client_read client-b "$path" "$checksum"
  compose restart minio >/dev/null
  wait_for minio
  wait_for_client_read client-a "$path" "$checksum"
  compose restart postgres >/dev/null
  wait_for postgres
  wait_for_client_read client-b "$path" "$checksum"
  client client-a "git --git-dir='$GIT_DIR_A' -c protocol.file.allow=always fetch '$GIT_BARE' refs/heads/branch-a >/dev/null; git --git-dir='$GIT_DIR_A' log -1 --format=%H | grep -Fxq '$GIT_A_HEAD'; test \"\$(sha256sum '$GIT_EXPORT_A/conflict.txt' | awk '{print \$1}')\" = '$GIT_A_WORKTREE_SHA'; test -z \"\$(git --git-dir='$GIT_DIR_A' remote)\""
  client client-b "git --git-dir='$GIT_DIR_B' -c protocol.file.allow=always fetch '$GIT_BARE' refs/heads/branch-b >/dev/null; git --git-dir='$GIT_DIR_B' log -1 --format=%H | grep -Fxq '$GIT_B_HEAD'; test ! -e '$GIT_EXPORT_B/.git'; test ! -e '$GIT_EXPORT_B/.gitdir'; ! git -C '$GIT_EXPORT_B' remote -v >/dev/null 2>&1; test -z \"\$(git --git-dir='$GIT_DIR_B' remote)\""
}
step client_mount_postgres_minio_hidden_git_restart_recovery restart_recovery

printf 'all local JuiceFS rig filesystem semantics passed; evidence=%s\n' "$EVIDENCE"
