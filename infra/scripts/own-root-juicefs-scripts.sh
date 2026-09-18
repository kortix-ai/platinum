#!/usr/bin/env bash
# Root-own every JuiceFS helper the host agent executes as root.
#
# These arrive by rsync of /opt/platinum and therefore carry the deploy user's
# ownership. Two things go wrong if they stay that way. The obvious one is
# privilege: a user who can deploy can rewrite a script root runs. The one that
# actually bit us is subtler — the transport-closure inventory refuses a
# safe-log script it does not own, so a Development host silently could not
# prove a closure until the ownership was corrected by hand.
#
# Single source of truth, called by BOTH the fresh-host installer
# (host-install.sh) and the rolling deploy (deploy-hosts.sh), so the two paths
# cannot drift. infra/test/juicefs-root-owned-scripts.test.sh asserts that.
set -euo pipefail
REPO_DIR="${PT_REPO:-/opt/platinum}"

PT_ROOT_EXECUTED_JUICEFS_SCRIPTS=(
  juicefs-bootstrap.sh
  juicefs-identity.sh
  juicefs-mount.sh
  juicefs-umount.sh
  juicefs-health.sh
  juicefs-safe-log.sh
  juicefs-with-meta-password.sh
  juicefs-meta-backup.sh
  juicefs-restore-set-object-secret.sh
  configure-fusermount-apparmor.sh
)

for script in "${PT_ROOT_EXECUTED_JUICEFS_SCRIPTS[@]}"; do
  path="$REPO_DIR/infra/scripts/$script"
  [ -e "$path" ] || continue
  chown root:root "$path"
  chmod 0755 "$path"
done
