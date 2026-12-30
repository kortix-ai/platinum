#!/bin/bash
# The lane CP's side of lane-store.sh, which sends it: lane-store-cp.sh install|status|remove <version> <stage> <sums>
set -euo pipefail
DO=$1; VERSION=$2; STAGE=$3; SUMS=$(printf '%s' "$4" | base64 -d)
BIN=/opt/clickhouse-$VERSION; DATA=/var/lib/platinum-lane-store; CONF=/etc/platinum-lane-store; NAME=platinum-lane-store
UNIT=/etc/systemd/system/$NAME.service; OWNER_ENV=/etc/platinum/migrate.env; CP_ENV=/etc/platinum/control-plane.env
MIN_FREE_MB=1536   # what must be left on / after the binary: a roll puts ~600 MB in /tmp for its minutes
free_mb() { df --output=avail -m / | tail -1 | tr -d ' '; }
room() { echo "store: / has $(free_mb) MB free; memory available $(awk '/MemAvailable/ {print int($2 / 1024)}' /proc/meminfo) MB"; }
# A line of an env file, set or taken out; the file keeps its inode, mode and owner. The value comes on stdin.
put() { local f=$1 k=$2 v; v=$(cat); { grep -v "^$k=" "$f" || true; [ -z "$v" ] || printf '%s=%s\n' "$k" "$v"; } > "$f.lane-store"; cat "$f.lane-store" > "$f"; rm -f "$f.lane-store"; }
url() { sed -n "s/^$2=//p" "$1" 2>/dev/null | tail -1; }
umask 077

if [ "$DO" = status ]; then
  room; systemctl is-active $NAME platinum-telemetry || true
  du -xsh "$DATA" "$BIN" 2>/dev/null || true
  systemctl show $NAME -p MemoryCurrent -p MemoryPeak -p MemoryMax -p CPUUsageNSec -p NRestarts || true
  exit 0
fi

if [ "$DO" = remove ]; then
  for k in PT_TELEMETRY_READ_URL PT_TELEMETRY_WRITE_URL; do put "$CP_ENV" "$k" < /dev/null; done
  if [ -e "$OWNER_ENV" ]; then put "$OWNER_ENV" PT_TELEMETRY_OWNER_URL < /dev/null; [ -s "$OWNER_ENV" ] || rm -f "$OWNER_ENV"; fi
  systemctl disable --now $NAME >/dev/null 2>&1 || true
  rm -rf "$UNIT" "$BIN" "$DATA" "$CONF"; systemctl daemon-reload
  id -u $NAME >/dev/null 2>&1 && userdel $NAME
  echo "store: removed. The control plane reads its settings at its next restart: roll the lane, or restart platinum-lane-cp"
  room; exit 0
fi

room
# 1. the binary, checked here as well
if ! ( cd "$BIN" 2>/dev/null && printf '%s\n' "$SUMS" | sha256sum -c --quiet ) 2>/dev/null; then
  ( cd "$STAGE" && printf '%s\n' "$SUMS" | sha256sum -c --quiet )
  left=$(( $(free_mb) ))
  [ "$left" -ge "$MIN_FREE_MB" ] || { echo "store: only $left MB would be left on /, and it wants $MIN_FREE_MB; nothing was installed"; rm -rf "$STAGE"; exit 1; }
  rm -rf "$BIN"; mkdir -m 755 "$BIN"
  mv "$STAGE/clickhouse" "$STAGE/config.xml" "$STAGE/users.xml" "$BIN/"; chmod 755 "$BIN/clickhouse"; chmod 644 "$BIN"/*.xml; chown -R root:root "$BIN"
fi
rm -rf "$STAGE"
id -u $NAME >/dev/null 2>&1 || useradd --system --home-dir "$DATA" --no-create-home --shell /usr/sbin/nologin $NAME

# 2. the logins. Made here once and kept: three users of one database, each with a password of 48 hex digits.
[ -e "$OWNER_ENV" ] || install -m 600 /dev/null "$OWNER_ENV"; chmod 600 "$OWNER_ENV"
login() { [ -n "$(url "$1" "$2")" ] || printf 'http://%s:%s@127.0.0.1:8123/telemetry' "$3" "$(openssl rand -hex 24)" | put "$1" "$2"; }
login "$OWNER_ENV" PT_TELEMETRY_OWNER_URL telemetry_owner
login "$CP_ENV" PT_TELEMETRY_READ_URL lane_read
login "$CP_ENV" PT_TELEMETRY_WRITE_URL lane_write
hash=$(url "$OWNER_ENV" PT_TELEMETRY_OWNER_URL | sed -E 's#^[^:]*://[^:]*:([^@]*)@.*#\1#' | tr -d '\n' | sha256sum | cut -c1-64)

# 3. the settings: the image's own files, and over them what this small machine and nobody else needs
install -d -m 750 -o root -g $NAME "$CONF" "$CONF/config.d" "$CONF/users.d"
install -m 640 -o root -g $NAME "$BIN/config.xml" "$BIN/users.xml" "$CONF/"
cat > "$CONF/config.d/lane.xml" <<XML
<clickhouse>
    <!-- Loopback and HTTP alone. -->
    <listen_host replace="replace">127.0.0.1</listen_host>
    <http_port replace="replace">8123</http_port>
    <tcp_port remove="remove"/><mysql_port remove="remove"/><postgresql_port remove="remove"/><interserver_http_port remove="remove"/>
    <path replace="replace">$DATA/</path>
    <tmp_path replace="replace">$DATA/tmp/</tmp_path>
    <user_files_path replace="replace">$DATA/user_files/</user_files_path>
    <format_schema_path replace="replace">$DATA/format_schemas/</format_schema_path>
    <custom_cached_disks_base_directory replace="replace">$DATA/caches/</custom_cached_disks_base_directory>
    <user_directories replace="replace"><users_xml><path>users.xml</path></users_xml><local_directory><path>$DATA/access/</path></local_directory></user_directories>
    <logger replace="replace"><level>warning</level><console>1</console></logger>
    <send_crash_reports><enabled>false</enabled></send_crash_reports>
    <!-- Under the unit's MemoryMax, so a statement is refused before the kernel ends the server. -->
    <max_server_memory_usage replace="replace">2500000000</max_server_memory_usage>
    <uncompressed_cache_size replace="replace">67108864</uncompressed_cache_size>
    <mark_cache_size replace="replace">134217728</mark_cache_size>
    <!-- It takes no row once / has less than this left: the lane's database is on the same disk. -->
    <storage_configuration><disks><default><keep_free_space_bytes>1073741824</keep_free_space_bytes></default></disks></storage_configuration>
    <!-- Of its logs about itself only the queries, for a day. -->
    <query_log replace="replace"><database>system</database><table>query_log</table><partition_by>event_date</partition_by><ttl>event_date + INTERVAL 1 DAY DELETE</ttl><flush_interval_milliseconds>7500</flush_interval_milliseconds></query_log>
$(sed -n 's/^    <\([a-z0-9_]*_log\)>.*/\1/p' "$BIN/config.xml" | sort -u | grep -vx query_log | sed 's#.*#    <& remove="remove"/>#')
</clickhouse>
XML
cat > "$CONF/users.d/lane.xml" <<XML
<clickhouse>
    <users>
        <default remove="remove"/>
        <telemetry_owner>
            <password_sha256_hex>$hash</password_sha256_hex>
            <networks><ip>127.0.0.1</ip></networks>
            <profile>default</profile><quota>default</quota>
            <access_management>1</access_management>
        </telemetry_owner>
    </users>
</clickhouse>
XML
chown root:$NAME "$CONF"/*.d/lane.xml; chmod 640 "$CONF"/*.d/lane.xml

# 4. the unit
cat > "$UNIT" <<UNIT
[Unit]
Description=The giga load lane's telemetry store (ClickHouse $VERSION, as in CI; made by lane-store.sh)
After=network.target
Before=platinum-lane-cp.service platinum-telemetry.service

[Service]
Type=notify
User=$NAME
Group=$NAME
# Without a second process that watches the first: systemd does that.
Environment=CLICKHOUSE_WATCHDOG_ENABLE=0
ExecStart=$BIN/clickhouse server --config-file=$CONF/config.xml
StateDirectory=$NAME
StateDirectoryMode=0750
TimeoutStartSec=120
TimeoutStopSec=60
Restart=always
RestartSec=5
# Behind the control plane and its database in everything: processor, disk, and whom the kernel ends first.
MemoryMax=3G
MemorySwapMax=0
OOMPolicy=kill
OOMScoreAdjust=600
Nice=10
CPUWeight=20
CPUQuota=200%
IOSchedulingPriority=7
LimitNOFILE=262144
LimitCORE=0
# Nobody but this machine reaches it, and it reaches nobody.
IPAddressDeny=any
IPAddressAllow=localhost
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
RestrictSUIDSGID=yes
CapabilityBoundingSet=
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
UNIT
chmod 644 "$UNIT"
systemctl daemon-reload; systemctl enable --quiet $NAME
if ! systemctl restart $NAME; then journalctl -u $NAME -n 30 --no-pager -o cat | cut -c1-300; echo "store: it did NOT start"; exit 1; fi

# 5. it answers its owner, and nobody without a password
ask() { printf 'user = "%s"\n' "$1" | curl -sS --max-time 10 -K - -o "${3:-/dev/null}" -w '%{http_code}' --data-binary "$2" http://127.0.0.1:8123/ || true; }
owner=$(url "$OWNER_ENV" PT_TELEMETRY_OWNER_URL | sed -E 's#^[^:]*://([^@]*)@.*#\1#')
v=$(mktemp); code=""
for _ in $(seq 60); do code=$(ask "$owner" 'SELECT version()' "$v"); [ "$code" = 200 ] && break; sleep 1; done
[ "$code" = 200 ] && [ "$(cat "$v")" = "$VERSION" ] || { echo "store: its owner gets HTTP ${code:-none}, version '$(head -c 100 "$v")', not $VERSION"; rm -f "$v"; exit 1; }
rm -f "$v"
code=$(ask default: 'SELECT 1'); [ "$code" = 401 ] || [ "$code" = 403 ] || [ "$code" = 516 ] || { echo "store: the user 'default' without a password gets HTTP $code"; exit 1; }
echo "store: ClickHouse $VERSION runs on $(ss -ltnH 'sport = :8123' | awk '{print $4}' | paste -sd, -) alone, limit 3 GB of memory; the next lane roll makes its schema and logins"
room
