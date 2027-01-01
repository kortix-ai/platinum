#!/usr/bin/env bash
# The target has Bun at /usr/local/bin/bun and root-only /etc/platinum/ci.env.
# SSH identity and pinned host keys belong in the operator's SSH configuration.
set -euo pipefail
host="${1:?usage: deploy-controller.sh <root-ssh-target>}"
root="$(cd "$(dirname "$0")/../.." && pwd)"
stage="$(mktemp -d)"
trap 'rm -rf "$stage"' EXIT
cd "$root"
bun build infra/ci/controller.ts --target bun --outfile "$stage/controller.ts"
scp "$stage/controller.ts" "$host:/var/tmp/platinum-ci-controller.ts"
scp infra/systemd/platinum-ci.service "$host:/var/tmp/platinum-ci.service"
ssh "$host" 'bash -se' <<'REMOTE'
test -x /usr/local/bin/bun
test -f /etc/platinum/ci.env
id platinum >/dev/null 2>&1 || useradd --system --create-home --home-dir /var/lib/platinum-ci --shell /usr/sbin/nologin platinum
install -d -m 755 /opt/platinum/infra/ci
install -d -o platinum -g platinum -m 700 /var/lib/platinum-ci
# Stop drains running guests and cleanup before replacing their controller.
if systemctl cat platinum-ci >/dev/null 2>&1; then systemctl stop platinum-ci; fi
install -m 644 /var/tmp/platinum-ci-controller.ts /opt/platinum/infra/ci/controller.ts
install -m 644 /var/tmp/platinum-ci.service /etc/systemd/system/platinum-ci.service
rm /var/tmp/platinum-ci-controller.ts /var/tmp/platinum-ci.service
systemctl daemon-reload
systemctl enable --now platinum-ci
systemctl is-active --quiet platinum-ci
for attempt in $(seq 30); do
  if curl -fsS http://127.0.0.1:8787/health; then exit 0; fi
  sleep 1
done
exit 1
REMOTE
