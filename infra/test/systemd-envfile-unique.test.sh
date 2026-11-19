#!/usr/bin/env bash
# A unit lists each EnvironmentFile once. platinum-host-agent.service carried
# `EnvironmentFile=-/etc/platinum/host.env` twice after the dnah -> platinum
# rename rewrote its old-path line onto the new path: harmless (the same file
# read twice) but it read as if two files were layered, and it hid that the
# old path was gone.
set -eu
HERE="$(cd "$(dirname "$0")" && pwd)"
FAILED=0
for unit in "$HERE"/../systemd/*.service; do
  dups="$(grep -E '^EnvironmentFile=' "$unit" | sort | uniq -d)"
  if [ -n "$dups" ]; then
    echo "  FAIL $(basename "$unit") lists the same EnvironmentFile more than once: $dups"
    FAILED=1
  fi
done
[ "$FAILED" = 0 ] && echo "systemd-envfile-unique: pass" || { echo "systemd-envfile-unique: FAIL"; exit 1; }
