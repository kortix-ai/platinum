#!/bin/sh
# Give root the subordinate id range that template-from-docker.sh --userns
# (PT_BUILD_USERNS=1) maps its package-install chroot onto. Idempotent.
#
# One line, root:2147483647:4194304, in /etc/subuid and in /etc/subgid: 64 slots
# of 65536 ids, far above every uid and the ubuntu user's 100000:65536. It is
# root's because the wrapper's `unshare --map-users` writes the map through
# newuidmap, which grants only the caller's own subordinate ids, and the host
# agent builds as root. An existing line is never edited or removed; the range
# is appended only when that exact line is missing. Inert until the flag is set.
#
# host-install.sh and 01-bootstrap.sh run this at install, deploy-hosts.sh on
# every roll. The range must match _PT_USERNS_FIRST and _PT_USERNS_SLOTS in
# template-from-docker.sh (infra/test/template-chroot-userns.test.sh).
set -eu
dir=${PT_SUBID_DIR:-/etc}
line="root:2147483647:4194304"
for f in "$dir/subuid" "$dir/subgid"; do
  [ -e "$f" ] || { : > "$f"; chmod 0644 "$f"; }
  if ! grep -qxF "$line" "$f"; then
    # A last line without its newline would join ours onto it.
    if [ -s "$f" ] && [ -n "$(tail -c 1 "$f")" ]; then echo >> "$f"; fi
    echo "$line" >> "$f"
  fi
  echo "build userns: $line in $f"
done
