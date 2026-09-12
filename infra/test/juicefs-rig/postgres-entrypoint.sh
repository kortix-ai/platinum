#!/bin/sh
set -eu

# Docker Desktop exposes bind-mounted files as the host user. PostgreSQL will
# not accept that owner for a private key, so copy the generated local-only
# cert/key into a postgres-owned container directory before the official
# entrypoint drops privileges. The key never enters an image or a named volume.
if [ "${1:-}" = postgres ]; then
  test -s /tls/server.crt
  test -s /tls/server.key
  install -d -m 0700 -o postgres -g postgres /var/lib/postgresql/juicefs-rig-tls
  install -m 0644 -o postgres -g postgres /tls/server.crt /var/lib/postgresql/juicefs-rig-tls/server.crt
  install -m 0600 -o postgres -g postgres /tls/server.key /var/lib/postgresql/juicefs-rig-tls/server.key
fi

exec /usr/local/bin/docker-entrypoint.sh "$@"
