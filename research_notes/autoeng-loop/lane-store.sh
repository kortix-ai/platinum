#!/usr/bin/env bash
# lane-store.sh: the telemetry store of the giga load lane (saved logs, metrics and traces of apps).
#
#   research_notes/autoeng-loop/lane-store.sh install    on the bench CP, as root, inside lane-run
#   research_notes/autoeng-loop/lane-store.sh status
#   research_notes/autoeng-loop/lane-store.sh remove     deletes the store, its data and its logins
#
# One ClickHouse on the lane CP, on loopback alone: the very binary, config.xml and users.xml of the image that CI's
# integration tests run (tests.yml "Start ClickHouse", by digest), each checked by its sha256 on the lane too. Release
# features name checks that need such a store, and a check that skips fails the release (report.py features_gate).
#
# install writes, as a real installation has them (docs/env-management.md):
#   /etc/platinum/migrate.env         PT_TELEMETRY_OWNER_URL, root's alone; no service loads it
#   /etc/platinum/control-plane.env   PT_TELEMETRY_READ_URL and PT_TELEMETRY_WRITE_URL (one line each)
# The passwords are made on the lane CP, never leave it and are never printed; the store holds their hashes. The next
# lane roll applies the schema, makes the read and write logins and starts the telemetry process (lane-roll.sh). Run
# again, install keeps the data and the passwords.
#
# It stays through a lane roll and a reboot. `remove` takes everything away; then roll once, and the lane has no
# telemetry process either.
set -euo pipefail
IMAGE=mirror.gcr.io/clickhouse/clickhouse-server:26.3@sha256:60aadc8d1d0a0ca166512d0d89e1f80d253101c423586405d99118bb5576e5c4
VERSION=26.3.85.2
SUMS="aee354b370ab6fe642b8c3d0fa74b963498c9a745b8b679ed2ac4d1a026c8bb3  clickhouse
10400a900207404a0ebaedda29cc834e99f36817ee545f67e4bb42788cd0d65d  config.xml
2340372983292aafb1c94cf869958cc707a1c42451f7b93c2507799a57e54ae1  users.xml"
LANE_CP=${LANE_CP:-root@78.232.61.154}
SSHO=(-i "${LANE_KEY:-/root/.ssh/lane_cp_ed25519}" -o BatchMode=yes -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=15 -o ServerAliveInterval=15)
HERE=$(cd "$(dirname "$0")" && pwd)
do=${1:-}; case "$do" in install|status|remove) ;; *) sed -n '2,8p' "$0"; exit 2 ;; esac
STAGE=/var/tmp/lane-store-$VERSION
if [ "$do" = install ] && ! ssh "${SSHO[@]}" "$LANE_CP" "cd /opt/clickhouse-$VERSION 2>/dev/null && printf '%s\n' '$SUMS' | sha256sum -c --quiet" 2>/dev/null; then
  W=$(mktemp -d /var/tmp/lane-store.XXXXXX); c=lane-store-$$
  trap 'podman rm -f "$c" >/dev/null 2>&1 || true; podman rmi "$IMAGE" >/dev/null 2>&1 || true; rm -rf "$W"' EXIT
  podman pull -q "$IMAGE" >/dev/null
  podman create --name "$c" "$IMAGE" >/dev/null
  podman cp "$c:/usr/bin/clickhouse" "$W/clickhouse"
  for f in config.xml users.xml; do podman cp "$c:/etc/clickhouse-server/$f" "$W/$f"; done
  ( cd "$W" && printf '%s\n' "$SUMS" | sha256sum -c --quiet )
  ssh "${SSHO[@]}" "$LANE_CP" "rm -rf $STAGE && install -d -m 700 $STAGE"
  scp -q "${SSHO[@]}" "$W/clickhouse" "$W/config.xml" "$W/users.xml" "$LANE_CP:$STAGE/"
fi
ssh "${SSHO[@]}" "$LANE_CP" "bash -s -- $do $VERSION $STAGE $(printf '%s\n' "$SUMS" | base64 -w0)" < "$HERE/lane-store-cp.sh"
