#!/usr/bin/env bash

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
COUNT="$ROOT/infra/scripts/count-host-long-ops.sh"

idle_count="$({
  printf '%s\n' 'host-agent /usr/local/bin/host-agent'
  printf '%s\n' 'bash bash -c busy=$(pgrep -fc '\''[t]ar .*\.tar\.zst|[t]emplate-from-docker|[p]odman build|[p]odman pull'\'')'
  printf '%s\n' 'pgrep pgrep -fc [t]ar .*\.tar\.zst|[t]emplate-from-docker|[p]odman build|[p]odman pull'
} | "$COUNT" --stdin)"
[ "$idle_count" -eq 0 ] || {
  echo "embedded rollout program false-matched as $idle_count long op(s)" >&2
  exit 1
}

busy_count="$({
  printf '%s\n' 'tar tar -I zstd -T2 -cf /var/platinum/data/backups/sbx_test.tar.zst -C /var/platinum/data/vms/sbx_test .'
  printf '%s\n' 'podman podman build --network=host -t pt-build /tmp/build'
  printf '%s\n' 'podman podman pull docker.io/library/debian:bookworm'
  printf '%s\n' 'bash bash /opt/platinum/infra/scripts/template-from-docker.sh debian:bookworm pt-base'
  printf '%s\n' 'zstd zstd -T2'
} | "$COUNT" --stdin)"
[ "$busy_count" -eq 4 ] || {
  echo "expected four interruptible long ops, found $busy_count" >&2
  exit 1
}

printf 'count-host-long-ops: pass\n'
