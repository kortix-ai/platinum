#!/usr/bin/env bash
# Runs ON a dev host (as root). Builds the gv-base template rootfs from the
# seed image in /var/platinum/gv-seed (kept outside the template dir, which
# the agent reaps) and injects the host's current invm-agent plus the pt-vol
# multicall link.
#   usage: sudo bash host-mktemplate.sh [size]   (size for truncate, e.g. 8G)
set -euo pipefail
seed=/var/platinum/gv-seed/ubuntu-rootfs.ext4
agent=/var/platinum/data/builds/invm-agent
dir=/var/platinum/data/templates/gv__gv-base
size="${1:-}"

[ -f "$seed" ] || { echo "missing seed $seed" >&2; exit 1; }
[ -x "$agent" ] || { echo "missing $agent" >&2; exit 1; }
mkdir -p "$dir"
tmp="$dir/rootfs.ext4.tmp"
cp --reflink=auto --sparse=always "$seed" "$tmp"
if [ -n "$size" ]; then
  truncate -s "$size" "$tmp"
  e2fsck -fy "$tmp" >/dev/null || true
  resize2fs "$tmp" >/dev/null
fi
debugfs -w -R "rm /usr/local/bin/invm-agent" "$tmp" >/dev/null 2>&1 || true
debugfs -w -R "rm /usr/local/bin/pt-vol" "$tmp" >/dev/null 2>&1 || true
debugfs -w -R "write $agent /usr/local/bin/invm-agent" "$tmp" >/dev/null
debugfs -w -R "sif /usr/local/bin/invm-agent mode 0100755" "$tmp" >/dev/null
debugfs -w -R "symlink /usr/local/bin/pt-vol /usr/local/bin/invm-agent" "$tmp" >/dev/null
e2fsck -fn "$tmp" | tail -1
chown root:root "$tmp"
mv "$tmp" "$dir/rootfs.ext4"
ls -la "$dir"
