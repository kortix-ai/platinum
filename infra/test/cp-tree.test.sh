#!/usr/bin/env bash
# infra/cp-tree.sh keeps a control-plane node's label and its code on disk in
# agreement: a deploy snapshots the serving tree before writing its own, and a
# deploy that does not swap puts it back. This runs the real script on a temp
# tree with stub systemctl/bun and checks:
#
#   1. snapshot keeps the serving tree (not node_modules) and marks the new one
#      unproven;
#   2. restore after a deploy wrote its tree: the old files, the old unit file,
#      no new files, node_modules kept and reinstalled, the mark cleared;
#   3. a second snapshot while a tree is still unproven keeps the snapshot of
#      the PROVEN tree, not the unproven one;
#   4. restore with nothing staged is a no-op;
#   5. restore whose dependency install fails keeps the mark (cp-swap then
#      keeps refusing to start a colour on it).
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
fail() { echo "FAIL: $1"; [ -f "$T/out" ] && sed 's/^/    /' "$T/out"; exit 1; }
command -v rsync >/dev/null || { echo "FAIL: rsync is required"; exit 1; }

mkdir -p "$T/bin"
printf '#!/usr/bin/env bash\necho "systemctl $*" >> "$EVENTS"\n' > "$T/bin/systemctl"
printf '#!/usr/bin/env bash\nexit 0\n' > "$T/bin/flock"
cat > "$T/bin/bun" <<'STUB'
#!/usr/bin/env bash
echo "bun $* in $PWD" >> "$EVENTS"
[ ! -e "$BUN_FAILS" ]
STUB
chmod +x "$T/bin/"*

tree="$T/opt/platinum"
seed() {   # a node serving v1
  rm -rf "${T:?}/opt" "${T:?}/etc" "${T:?}/units"; mkdir -p "$tree/apps/api/node_modules/dep" "$tree/infra/systemd" "$T/units"
  echo v1 > "$tree/apps/api/server.ts"
  echo nm > "$tree/apps/api/node_modules/dep/index.js"
  echo unit-v1 > "$tree/infra/systemd/platinum-control-plane@.service"
  : > "$T/events"; rm -f "$T/bun-fails"
}
deploy_v2() {   # what prepare_node does to the tree: rename-replace, add, install the unit
  echo v2 > "$tree/apps/api/server.ts.tmp"; mv "$tree/apps/api/server.ts.tmp" "$tree/apps/api/server.ts"
  echo new > "$tree/apps/api/added.ts"
  echo unit-v2 > "$tree/infra/systemd/platinum-control-plane@.service.tmp"
  mv "$tree/infra/systemd/platinum-control-plane@.service.tmp" "$tree/infra/systemd/platinum-control-plane@.service"
  cp "$tree/infra/systemd/platinum-control-plane@.service" "$T/units/"
}
cptree() {
  set +e
  env PATH="$T/bin:$PATH" EVENTS="$T/events" BUN_FAILS="$T/bun-fails" PT_CP_TREE="$tree" PT_CP_TREE_PREV="$T/opt/platinum.prev" \
    PT_CP_SWAP_ETC="$T/etc" PT_CP_SWAP_LOCK="$T/lock" PT_CP_UNIT_DIR="$T/units" PT_CP_BUN=bun \
    bash "$root/infra/cp-tree.sh" "$@" > "$T/out" 2>&1
  local rc=$?; set -e; return "$rc"
}

echo "== 1. snapshot keeps the serving tree and marks the new one unproven =="
seed
cptree snapshot git:v2 || fail "snapshot failed"
[ "$(cat "$T/opt/platinum.prev/apps/api/server.ts")" = v1 ] || fail "the snapshot does not hold the serving tree"
[ ! -e "$T/opt/platinum.prev/apps/api/node_modules" ] || fail "node_modules must not be snapshotted"
[ "$(cat "$T/etc/cp-tree-pending")" = git:v2 ] || fail "the new tree was not marked unproven"

echo "== 2. restore after the deploy wrote its tree =="
deploy_v2
[ "$(cat "$T/opt/platinum.prev/apps/api/server.ts")" = v1 ] || fail "a rename-replace in the tree changed the (hard-linked) snapshot"
cptree restore || fail "restore failed"
[ "$(cat "$tree/apps/api/server.ts")" = v1 ] || fail "the old code is not back"
[ ! -e "$tree/apps/api/added.ts" ] || fail "a file of the failed tree survived"
[ -e "$tree/apps/api/node_modules/dep/index.js" ] || fail "node_modules was deleted"
[ "$(cat "$T/units/platinum-control-plane@.service")" = unit-v1 ] || fail "the old unit file is not back"
grep -q '^systemctl daemon-reload$' "$T/events" || fail "no daemon-reload after the unit file"
grep -q "^bun install --frozen-lockfile --force in $tree/apps/api$" "$T/events" || fail "the old lockfile's dependencies were not reinstalled"
[ ! -e "$T/etc/cp-tree-pending" ] || fail "the mark was not cleared"

echo "== 3. a snapshot while a tree is still unproven keeps the proven one =="
seed
cptree snapshot git:v2 || fail "snapshot failed"
deploy_v2   # ... and that deploy was killed before it swapped or restored
cptree snapshot git:v3 || fail "the second snapshot failed"
[ "$(cat "$T/opt/platinum.prev/apps/api/server.ts")" = v1 ] || fail "the snapshot of the proven tree was replaced by the unproven one"
grep -q 'keeping the snapshot of the proven one' "$T/out" || fail "the kept snapshot was not reported"
cptree restore || fail "restore failed"
[ "$(cat "$tree/apps/api/server.ts")" = v1 ] || fail "restore did not go back to the proven tree"

echo "== 4. restore with nothing staged is a no-op =="
seed
cptree restore || fail "a no-op restore failed"
[ ! -s "$T/events" ] || fail "a no-op restore touched something"
[ "$(cat "$tree/apps/api/server.ts")" = v1 ] || fail "a no-op restore changed the tree"

echo "== 5. a restore whose dependencies fail to install keeps the mark =="
seed
cptree snapshot git:v2 || fail "snapshot failed"
deploy_v2
: > "$T/bun-fails"
if cptree restore; then fail "a failed dependency install must fail the restore"; fi
[ -e "$T/etc/cp-tree-pending" ] || fail "the mark was cleared over a tree whose dependencies did not install"

echo "cp-tree: a deploy that does not swap leaves the proven tree on disk"
