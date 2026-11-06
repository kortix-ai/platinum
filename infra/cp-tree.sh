#!/usr/bin/env bash
# The control-plane code tree: keep the proven one until a new one is proven.
#
#   cp-tree.sh snapshot <version>   before a deploy writes into /opt/platinum
#   cp-tree.sh restore              after a deploy that did not swap
#
# Runs ON a control-plane node as root. deploy-bundle.sh drives both; an
# operator may run `restore` by hand (cp-swap.sh says when).
#
# WHY. Both colours run from ONE tree, /opt/platinum, and a deploy rsyncs the
# new tree into it (and installs its unit file) BEFORE the swap gates the new
# colour. When the deploy then stopped short (a gate failure, the sweep
# refusal, a failed migration, another region's failed phase 1), the old
# process kept serving from memory while the disk held the code that had just
# failed, and deploy-bundle put the OLD version back into PT_SOURCE_VERSION. So
# the node's label named code that was no longer on its disk, and the next
# thing to start a colour (a Restart=always crash restart, an OOM kill, a
# reboot, the memory self-heal, an operator restart) booted the failed code
# under the old label, and the swap's gate, which checks that label, passed it.
#
# A tree per colour would also fix that, but every timer, installer and the
# /install bundle read /opt/platinum. The smaller change: snapshot the tree
# before it is overwritten, put it back when the deploy does not swap, and
# mark the window in between so cp-swap.sh refuses to start a colour on an
# unproven tree unless the deploy that staged it asks (PT_SWAP_STAGED_TREE=1).
# cp-swap clears the mark the moment a colour passes its gate on the new tree.
#
# The snapshot is hard links (rsync --link-dest), so it costs inodes, not
# space: rsync replaces a changed file by rename and install(1) unlinks first,
# so the snapshot keeps the old content. node_modules is not snapshotted;
# restore reinstalls it from the restored lockfile, as every deploy does.
set -euo pipefail

# Overridable ONLY for infra/test/cp-tree.test.sh; nothing on a box sets them.
TREE="${PT_CP_TREE:-/opt/platinum}"
PREV="${PT_CP_TREE_PREV:-/opt/platinum.prev}"
ETC="${PT_CP_SWAP_ETC:-/etc/platinum}"
LOCK="${PT_CP_SWAP_LOCK:-/run/platinum-cp-swap.lock}"
UNIT_DIR="${PT_CP_UNIT_DIR:-/etc/systemd/system}"
BUN="${PT_CP_BUN:-/root/.bun/bin/bun}"
PENDING="$ETC/cp-tree-pending"
UNIT=platinum-control-plane@.service

# The swap lock: a snapshot or a restore never overlaps a swap (a self-heal
# that started before the mark existed finishes first; one after it refuses).
exec 9>"$LOCK"
if ! flock -w 300 9; then
  echo "✗ cp-tree: a swap has held the lock for >300s — refusing to change the tree under it"
  exit 1
fi
mkdir -p "$ETC"

case "${1:-}" in
  snapshot)
    version="${2:?usage: cp-tree.sh snapshot <version>}"
    if [ -e "$PENDING" ]; then
      # A deploy before this one wrote its tree and neither swapped nor put the
      # old one back (killed mid-roll). The snapshot is still the tree the
      # serving colour came from; this tree is not. Keep it.
      echo "▶ cp-tree: an unproven tree ($(cat "$PENDING")) is already staged; keeping the snapshot of the proven one"
    elif [ -d "$TREE/apps/api" ]; then
      rm -rf "$PREV.new"
      rsync -a --delete --link-dest="$TREE" --exclude 'node_modules/' "$TREE/" "$PREV.new/"
      rm -rf "$PREV"
      mv "$PREV.new" "$PREV"
      echo "▶ cp-tree: snapshot of the serving tree at $PREV"
    else
      # A fresh box: no tree, nothing serving from one, nothing to put back.
      echo "▶ cp-tree: no tree at $TREE yet — nothing to snapshot"
      exit 0
    fi
    printf '%s\n' "$version" > "$PENDING"
    ;;
  restore)
    if [ ! -e "$PENDING" ]; then
      echo "▶ cp-tree: no unproven tree staged — nothing to restore"
      exit 0
    fi
    if [ ! -d "$PREV/apps/api" ]; then
      echo "✗ cp-tree: an unproven tree ($(cat "$PENDING")) is staged but there is no snapshot at $PREV to put back"
      exit 1
    fi
    echo "▶ cp-tree: putting the proven tree back (the deploy of $(cat "$PENDING") did not swap)"
    # --checksum: a file of the failed tree may share the old one's size and
    # mtime second, and rsync's quick check would then keep the failed copy.
    rsync -a --checksum --delete --filter 'protect node_modules/' "$PREV/" "$TREE/"
    if [ -f "$TREE/infra/systemd/$UNIT" ]; then
      install -m 0644 "$TREE/infra/systemd/$UNIT" "$UNIT_DIR/$UNIT"
      systemctl daemon-reload
    fi
    # The restored lockfile's dependencies, exactly as a deploy installs them.
    # A failure keeps the mark: the tree is not one a colour should start on.
    if ! ( cd "$TREE/apps/api" && "$BUN" install --frozen-lockfile --force </dev/null >/dev/null ); then
      echo "✗ cp-tree: the tree is back but its dependencies did not install; cp-swap keeps refusing until a deploy succeeds"
      exit 1
    fi
    rm -f "$PENDING"
    echo "✓ cp-tree: the proven tree is back on disk"
    ;;
  *)
    echo "usage: cp-tree.sh snapshot <version> | restore" >&2
    exit 2
    ;;
esac
