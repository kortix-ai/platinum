#!/usr/bin/env bash
# Atomically replace the edge proxy's database URL from stdin without exposing
# it in argv, logs, or shell history.
set -euo pipefail

if [ "$(id -u)" -ne 0 ]; then
  echo "update-edge-database-url must run as root" >&2
  exit 1
fi

env_file="/etc/platinum/edge-proxy.env"
IFS= read -r database_url
if [ -z "$database_url" ]; then
  echo "database URL is required on stdin" >&2
  exit 1
fi
if [ ! -f "$env_file" ]; then
  echo "$env_file is missing" >&2
  exit 1
fi

backup="${env_file}.bak.$(date -u +%Y%m%dT%H%M%SZ)"
cp -a "$env_file" "$backup"
umask 077
tmp="$(mktemp /etc/platinum/edge-proxy.env.XXXXXX)"
trap 'rm -f "$tmp"; unset database_url' EXIT

awk -v replacement="DATABASE_URL=$database_url" '
  BEGIN { replaced = 0 }
  /^DATABASE_URL=/ {
    if (!replaced) print replacement
    replaced = 1
    next
  }
  { print }
  END {
    if (!replaced) print replacement
  }
' "$env_file" > "$tmp"
chown root:root "$tmp"
chmod 0600 "$tmp"
mv "$tmp" "$env_file"
unset database_url

systemctl restart platinum-edge-proxy.service
systemctl is-active --quiet platinum-edge-proxy.service
printf 'edge database URL updated; rollback=%s\n' "$backup"
