#!/usr/bin/env bash
# Development-only isolated PostgreSQL fixture. Run as root on the Development
# CP with the bundled replication-health-e2e.ts path as $1. Never restarts or
# modifies the machine's existing PostgreSQL instance.
set -euo pipefail
[[ "${PT_API_URL:-}" == https://api-dev.platinum.dev && $EUID -eq 0 ]]
[[ $# -eq 1 && -f "$1" ]]
python3 - <<'PY'
import pathlib,subprocess
c=pathlib.Path('/etc/platinum/cp-active').read_text().strip()
assert c in ('blue','green')
p=subprocess.check_output(['systemctl','show','platinum-control-plane@'+c,'-p','MainPID','--value'],text=True).strip()
e=dict(x.split('=',1) for x in pathlib.Path('/proc/'+p+'/environ').read_text().split(chr(0)) if '=' in x)
assert e['PT_PUBLIC_API_URL']=='https://api-dev.platinum.dev', 'must run on Development CP'
PY
pgbin="$(pg_config --bindir)"
bun_bin="${PT_BUN:-/root/.bun/bin/bun}"
[[ -x "$pgbin/initdb" && -x "$bun_bin" ]]
base="$(mktemp -d /var/tmp/platinum-repl-health.XXXXXXXX)"
chgrp postgres "$base"
chmod 750 "$base"
unit="pt-repl-health-$(basename "$base" | cut -d. -f2)"
cat >"$base/stop.sh" <<EOF
#!/usr/bin/env bash
set -euo pipefail
for data in "$base/publisher" "$base/subscriber"; do
  if [[ -f "\$data/postmaster.pid" ]]; then
    runuser -u postgres -- "$pgbin/pg_ctl" -D "\$data" -m immediate stop
  fi
done
EOF
chmod 700 "$base/stop.sh"
cleanup() {
  "$base/stop.sh"
  systemctl stop "$unit.timer" 2>/dev/null || true
  rm -rf -- "$base"
  echo 'PASS disposable clusters stopped and removed'
}
trap cleanup EXIT
trap 'exit 130' INT TERM HUP
systemd-run --quiet --unit="$unit" --on-active=300s "$base/stop.sh"
read -r pub_port sub_port < <(python3 - <<'PY'
import random,socket
sockets=[]; ports=[]
while len(ports)<2:
 s=socket.socket(); p=random.randrange(55000,64000)
 try:s.bind(('127.0.0.1',p))
 except OSError:s.close();continue
 sockets.append(s);ports.append(p)
print(*ports)
PY
)
for side in publisher subscriber; do
  data="$base/$side"
  install -d -o postgres -g postgres -m 700 "$data"
  runuser -u postgres -- "$pgbin/initdb" -D "$data" --auth-local=trust --auth-host=trust --no-locale >"$base/init-$side.log"
  port="$pub_port"; [[ "$side" != subscriber ]] || port="$sub_port"
  runuser -u postgres -- "$pgbin/pg_ctl" -D "$data" -l "$data/server.log" \
    -o "-p $port -h 127.0.0.1 -k $data -c wal_level=logical -c max_connections=12 -c shared_buffers=16MB -c max_wal_senders=4 -c max_replication_slots=4 -c max_logical_replication_workers=4 -c max_wal_size=128MB" -w start
  "$pgbin/createdb" -h 127.0.0.1 -p "$port" -U postgres "pt_repl_qa_$side"
done
export PT_REPLICATION_TEST_PUBLISHER_URL="postgres://postgres@127.0.0.1:$pub_port/pt_repl_qa_publisher"
export PT_REPLICATION_TEST_SUBSCRIBER_URL="postgres://postgres@127.0.0.1:$sub_port/pt_repl_qa_subscriber"
"$bun_bin" "$1"
