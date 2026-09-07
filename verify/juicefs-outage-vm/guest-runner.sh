#!/usr/bin/env bash
# Runs only in a disposable QEMU/KVM guest created by run-qemu-fixture.sh.
set -euo pipefail

root=/opt/platinum-outage-vm-fixture
driver="$root/verify/juicefs-outage-driver.py"
installer="$root/verify/install-juicefs-outage-driver.sh"
state=/var/lib/platinum-outage-vm-fixture
gate=/run/platinum-outage-vm-fixture
unit=platinum-juicefs-mount.service
foreign=platinum_outage_fixture_foreign

die() { echo "fixture: $*" >&2; exit 2; }
# shellcheck disable=SC1091
source "$root/nft-proof.sh"
# shellcheck disable=SC1091
source "$root/nft-text-diagnostic.sh"
[[ $(id -u) = 0 ]] || die 'root required inside guest'
[[ $(systemd-detect-virt || true) =~ ^(kvm|qemu)$ ]] || die 'refusing non-QEMU/KVM guest'
[[ -f /etc/platinum-outage-vm-fixture && ! -L /etc/platinum-outage-vm-fixture ]] || die 'missing guest marker'
[[ $(stat -c '%U:%a' /etc/platinum-outage-vm-fixture) = root:600 ]] || die 'unsafe guest marker'
[[ $(cat /etc/platinum-outage-vm-fixture) = 'isolated-juicefs-outage-fixture-v1' ]] || die 'wrong guest marker'
for x in systemctl systemd-run nft ss python3 go timeout sha256sum; do command -v "$x" >/dev/null || die "missing $x"; done
[[ -f "$driver" && ! -L "$driver" && -f "$installer" && ! -L "$installer" ]] || die 'candidate source is unsafe'
expected_driver=$(cat "$root/driver.sha256")
expected_installer=$(cat "$root/installer.sha256")
[[ $(sha256sum "$driver" | awk '{print $1}') = "$expected_driver" ]] || die 'candidate driver source identity mismatch'
[[ $(sha256sum "$installer" | awk '{print $1}') = "$expected_installer" ]] || die 'candidate installer source identity mismatch'

rm -rf "$state" "$gate"
install -d -m 700 -o root -g root "$state" "$gate" /etc/platinum /var/lib/platinum
export GOCACHE=/var/cache/platinum-outage-vm-fixture-go
install -d -m 700 -o root -g root "$GOCACHE"
install -m 600 -o root -g root /dev/null /etc/platinum/juicefs.env
cat >/etc/platinum/juicefs.env <<'EOF'
PT_JUICEFS_VOLUMES_ENABLED=1
PT_JUICEFS_ENVIRONMENT=development
PT_JUICEFS_META_URL=postgres://juicefs_dev@jfs-meta.fixture/juicefs_dev
PT_JUICEFS_S3_ENDPOINT=https://jfs-object.fixture
EOF
printf '%s\n' host_01M1FV3T27AK58Z8VPSBP232Y8 >/var/lib/platinum/host-id
chmod 644 /var/lib/platinum/host-id
grep -q 'jfs-meta.fixture' /etc/hosts || printf '%s\n' '127.0.0.2 jfs-meta.fixture' '127.0.0.3 jfs-object.fixture' >>/etc/hosts
go build -trimpath -o /usr/local/bin/juicefs "$root/fake-juicefs-client.go"
chown root:root /usr/local/bin/juicefs; chmod 755 /usr/local/bin/juicefs

cat >"$state/listeners.py" <<'PY'
import pathlib, signal, socket, threading
root=pathlib.Path('/var/lib/platinum-outage-vm-fixture')
def listen(ip, port, name):
    s=socket.socket(); s.setsockopt(socket.SOL_SOCKET,socket.SO_REUSEADDR,1); s.bind((ip,port)); s.listen()
    def accept():
        while True:
            c,_=s.accept()
            def consume(c=c):
                with c:
                    while c.recv(4096):
                        with (root/(name+'.count')).open('ab') as f: f.write(b'x')
            threading.Thread(target=consume,daemon=True).start()
    threading.Thread(target=accept,daemon=True).start()
for spec in [('127.0.0.2',5432,'meta'),('127.0.0.3',443,'object'),('127.0.0.4',8443,'unrelated')]: listen(*spec)
signal.pause()
PY
python3 "$state/listeners.py" >"$state/listeners.log" 2>&1 & echo $! >"$state/listeners.pid"
cat >/etc/systemd/system/$unit <<EOF
[Unit]
Description=guest-only fake JuiceFS service
[Service]
Type=simple
Delegate=no
ExecStart=/usr/local/bin/juicefs 127.0.0.2:5432 127.0.0.3:443 127.0.0.4:8443 $gate
EOF
systemctl daemon-reload; systemctl start "$unit"
for _ in {1..50}; do ss -Htnp state established | grep -q 'juicefs' && break; sleep .1; done
systemctl is-active --quiet "$unit" || die 'fixture service did not start'

# A prior fault boot can leave a durable prepared record before the immutable
# driver applies its nft document. Recover only records that prove they belong
# to this disposable fixture, through that exact prior installed driver. Do not
# delete state or synthesize terminal evidence: rollback writes its own receipt.
recover_tokens=()
if [[ -d /var/lib/platinum/juicefs-outage ]]; then
  recovery_text=$(python3 - <<'PY'
import hashlib, json, os, re, stat
from pathlib import Path
state = Path('/var/lib/platinum/juicefs-outage')
terminal = {'rolled_back', 'rolled_back_before_activation'}
token_re = re.compile(r'^[a-f0-9]{24}$')
expected = {'metadata': [['127.0.0.2'], 5432], 'object': [['127.0.0.3'], 443]}
pending = []
for path in sorted(state.glob('*.json')):
    st = path.stat(follow_symlinks=False)
    if not stat.S_ISREG(st.st_mode) or st.st_uid != 0 or (st.st_mode & 0o777) != 0o600:
        raise SystemExit(f'unsafe prior outage state: {path}')
    data = json.loads(path.read_text(encoding='utf-8'))
    token, kind = data.get('token'), data.get('kind')
    if not isinstance(token, str) or not token_re.fullmatch(token) or path.name != token + '.json':
        raise SystemExit(f'unsafe prior outage token: {path}')
    if kind not in expected or data.get('table') != 'platinum_jfs_outage_' + token:
        raise SystemExit(f'prior outage is not fixture-owned: {path}')
    if data.get('dependencies') != expected or data.get('targets') != expected[kind][0] or data.get('port') != expected[kind][1]:
        raise SystemExit(f'prior outage dependencies differ from fixture: {path}')
    if data.get('status') not in terminal:
        pending.append(token)
if not pending:
    raise SystemExit(0)
host = Path('/var/lib/platinum/host-id').read_text(encoding='utf-8').strip()
if host != 'host_01M1FV3T27AK58Z8VPSBP232Y8':
    raise SystemExit('fixture canonical host identity changed')
active = Path('/opt/platinum/verify/juicefs-outage-driver.active.json')
ast = active.stat(follow_symlinks=False)
if not stat.S_ISREG(ast.st_mode) or ast.st_uid != 0 or (ast.st_mode & 0o777) != 0o600:
    raise SystemExit('unsafe prior active driver manifest')
manifest = json.loads(active.read_text(encoding='utf-8'))
digest, value = manifest.get('sha256'), manifest.get('path')
if not isinstance(digest, str) or not re.fullmatch(r'[a-f0-9]{64}', digest) or not isinstance(value, str):
    raise SystemExit('invalid prior active driver manifest')
driver = Path(value)
dst = driver.stat(follow_symlinks=False)
if driver.parent != Path('/opt/platinum/verify') or driver.name != f'juicefs-outage-driver-{digest}.py' or not stat.S_ISREG(dst.st_mode) or dst.st_uid != 0 or (dst.st_mode & 0o777) != 0o700:
    raise SystemExit('unsafe prior immutable driver')
if hashlib.sha256(driver.read_bytes()).hexdigest() != digest:
    raise SystemExit('prior immutable driver digest mismatch')
print(driver)
for token in pending: print(token)
PY
  ) || die 'prior fixture outage validation failed'
  if [[ -n $recovery_text ]]; then
    mapfile -t recovery <<<"$recovery_text"
    prior_driver=${recovery[0]}
    for token in "${recovery[@]:1}"; do
      recovery_stdout="$state/prior-rollback-${token}.stdout"
      recovery_stderr="$state/prior-rollback-${token}.stderr"
      if ! "$prior_driver" rollback "$token" >"$recovery_stdout" 2>"$recovery_stderr"; then
        echo "fixture diagnostic: prior rollback command failed for $token" >&2
        cat "$recovery_stderr" >&2
      fi
      if nft list tables >"$state/prior-rollback-${token}.tables" 2>"$state/prior-rollback-${token}.tables.stderr"; then
        echo "fixture diagnostic: tables after prior rollback for $token:" >&2
        awk '$1 == "table" && $2 == "inet" && $3 ~ /^platinum_jfs_outage_/ { print }' "$state/prior-rollback-${token}.tables" >&2
      else
        echo "fixture diagnostic: nft inventory failed after prior rollback for $token" >&2
        cat "$state/prior-rollback-${token}.tables.stderr" >&2
      fi
      python3 - "$token" <<'PY'
import json, sys
from pathlib import Path
d=json.loads((Path('/var/lib/platinum/juicefs-outage')/(sys.argv[1]+'.json')).read_text())
print('fixture diagnostic: prior rollback state', {k:d.get(k) for k in ('token','table','kind','status','terminal_cancelled','rollback_error')}, file=sys.stderr)
PY
      fixture_table_absent "platinum_jfs_outage_$token" || die 'prior owned table survived supported rollback'
      python3 - "$token" <<'PY'
import json, sys
from pathlib import Path
data=json.loads((Path('/var/lib/platinum/juicefs-outage')/(sys.argv[1]+'.json')).read_text())
if data.get('status') not in {'rolled_back','rolled_back_before_activation'} or not data.get('terminal_cancelled'):
    raise SystemExit('prior rollback did not write terminal evidence')
PY
    done
  fi
fi
bash "$installer" "$root"
active=$(python3 -c 'import json; print(json.load(open("/opt/platinum/verify/juicefs-outage-driver.active.json"))["path"])')
[[ -x "$active" ]] || die 'immutable candidate install failed'

count() { wc -c <"$state/$1.count" 2>/dev/null || echo 0; }
advance() { local n=$1 before=$2; for _ in {1..50}; do (( $(count "$n") > before )) && return; sleep .1; done; die "$n traffic did not advance"; }
owned_tables_readback() {
  local listing
  listing=$(nft list tables) || { echo 'fixture diagnostic: nft table inventory failed' >&2; return 2; }
  awk '$1 == "table" && $2 == "inet" && $3 ~ /^platinum_jfs_outage_/ { print }' <<<"$listing"
}
diagnose_arm_failure() {
  local ruleset="$state/arm-failure-ruleset.json" tables=""
  echo 'fixture diagnostic: arm failed; collecting guest-local owned-rule evidence' >&2
  if nft -j list ruleset >"$ruleset"; then
    # Keep only this fixture's table/chain/rule objects or loopback peer data.
    # The guest has no real carrier configuration, but filtering is deliberate.
    python3 - "$ruleset" <<'PY'
import json, sys
doc=json.load(open(sys.argv[1], encoding='utf-8'))
needles=('platinum_jfs_outage_', '127.0.0.2', '127.0.0.3', '127.0.0.4')
def owns(value):
    if isinstance(value, str): return any(n in value for n in needles)
    if isinstance(value, list): return any(owns(v) for v in value)
    if isinstance(value, dict): return any(owns(v) for v in value.values())
    return False
print(json.dumps({'nftables':[v for v in doc.get('nftables',[]) if owns(v)]}, sort_keys=True))
PY
  else
    echo 'fixture diagnostic: nft JSON ruleset readback failed' >&2
  fi
  fixture_diagnose_textual_owned_tables "$state" || true
  # arm schedules its independent rollback before applying nft. Do not clear
  # the state/table manually: wait beyond the 12-second fixture arm duration.
  for _ in {1..80}; do
    tables=$(owned_tables_readback) || return 2
    [[ -z $tables ]] && break
    sleep .25
  done
  printf 'fixture diagnostic: owned tables after rollback timer:\n%s\n' "$tables" >&2
  [[ -z $tables ]] || echo 'fixture diagnostic: timer did not clear owned table within bound' >&2
}
arm() {
  local kind=$1
  : >"$state/arm.out"; : >"$state/arm.err"
  "$active" arm "$kind" --duration-seconds 12 >"$state/arm.out" 2>"$state/arm.err" & arm_pid=$!
  for _ in {1..50}; do [[ -s "$state/arm.out" ]] && { token=$(head -1 "$state/arm.out"); return; }; sleep .1; done
  cat "$state/arm.err" >&2
  diagnose_arm_failure || true
  die 'arm did not activate'
}
diagnose_wait_absent_failure() {
  local token=$1 stage=$2 name="platinum_jfs_outage_$1" service="platinum-juicefs-outage-rollback-$1"
  echo "fixture diagnostic: rollback wait timed out stage=$stage token=$token" >&2
  if nft -j list table inet "$name" >"$state/wait-${token}.json" 2>"$state/wait-${token}.json.stderr"; then
    cat "$state/wait-${token}.json" >&2
  else cat "$state/wait-${token}.json.stderr" >&2; fi
  if nft -nn list table inet "$name" >"$state/wait-${token}.nft" 2>"$state/wait-${token}.nft.stderr"; then
    cat "$state/wait-${token}.nft" >&2
  else cat "$state/wait-${token}.nft.stderr" >&2; fi
  systemctl status --no-pager "$service.service" "$service.timer" >&2 || true
  journalctl --no-pager -u "$service.service" -u "$service.timer" -n 80 >&2 || true
}
wait_absent() {
  local token=$1 stage=$2
  for _ in {1..80}; do
    if fixture_table_absent "platinum_jfs_outage_$token"; then
      echo "fixture diagnostic: rollback wait passed stage=$stage token=$token" >&2
      return
    fi
    sleep .25
  done
  diagnose_wait_absent_failure "$token" "$stage"; die 'owned table survived rollback'
}

# Selected metadata is blocked for existing and newly requested client sockets;
# object and unrelated sockets continue inside the same systemd cgroup.
object=$(count object); arm metadata
# Token output occurs after the nft ownership readback. Allow pre-apply data
# already in a loopback receive queue to drain, then require a quiet interval.
sleep .5; meta=$(count meta); sleep 1
[[ $(count meta) = "$meta" ]] || die 'existing selected traffic continued'
advance object "$object"
touch "$gate/new-metadata" "$gate/unrelated"; sleep 1
[[ $(count meta) = "$meta" ]] || die 'new selected traffic connected'
unrelated=$(count unrelated); advance unrelated "$unrelated"
timeout 2 bash -c '</dev/tcp/127.0.0.2/5432' || die 'non-cgroup peer was blocked'

# SIGKILL after post-apply activation: the independently scheduled systemd timer
# must remove only the owned table. A repeated rollback must be idempotent.
kill -KILL "$arm_pid"; wait "$arm_pid" 2>/dev/null || true; wait_absent "$token" metadata-sigkill
"$active" rollback "$token"; fixture_table_absent "platinum_jfs_outage_$token" || die 'repeat rollback was not idempotent'

# Mirror the same socket/cgroup check for the object endpoint.  The metadata
# peer must continue; a non-cgroup object connection must also survive.
rm -f "$gate/new-metadata" "$gate/unrelated"; systemctl restart "$unit"
for _ in {1..50}; do ss -Htnp state established | grep -q 'juicefs' && break; sleep .1; done
meta=$(count meta); arm object
sleep .5; object=$(count object); touch "$gate/new-object"; sleep 1
[[ $(count object) = "$object" ]] || die 'existing selected object traffic continued'
advance meta "$meta"
timeout 2 bash -c '</dev/tcp/127.0.0.3/443' || die 'non-cgroup object peer was blocked'
kill -KILL "$arm_pid"; wait "$arm_pid" 2>/dev/null || true; wait_absent "$token" object-sigkill
"$active" rollback "$token"; fixture_table_absent "platinum_jfs_outage_$token" || die 'object repeat rollback was not idempotent'

# A service restart changes identity; the live arm loop must release its rule,
# while the unrelated table remains untouched.
nft add table inet "$foreign"; nft list table inet "$foreign" >/dev/null
# The first run deliberately opened an unrelated socket. Restart before the
# second preflight so the driver's established-peer guard sees only its two
# carrier-derived dependencies; the later restart is the identity-drift test.
rm -f "$gate/new-metadata" "$gate/new-object" "$gate/unrelated"; systemctl restart "$unit"
for _ in {1..50}; do ss -Htnp state established | grep -q 'juicefs' && break; sleep .1; done
arm metadata; systemctl restart "$unit"; wait_absent "$token" identity-drift
fixture_table_present "$foreign" || die 'foreign table was removed'

# PASS is emitted only after a positive guest-local cleanup readback.
systemctl stop "$unit"
[[ $(systemctl show "$unit" --property=ActiveState --value) = inactive ]] || die 'fixture service remained active during cleanup'
listener_pid=$(cat "$state/listeners.pid")
[[ $listener_pid =~ ^[1-9][0-9]*$ ]] || die 'invalid listener PID'
kill "$listener_pid"
set +e; wait "$listener_pid" 2>/dev/null; listener_wait=$?; set -e
[[ $listener_wait = 0 || $listener_wait = 143 ]] || die 'listener exited with an unknown cleanup status'
! kill -0 "$listener_pid" 2>/dev/null || die 'listener remained alive during cleanup'
nft delete table inet "$foreign"
fixture_table_absent "$foreign" || die 'foreign fixture table survived cleanup'
fixture_all_owned_absent || die 'an owned outage table survived cleanup'
echo 'PASS: isolated guest outage driver runtime tests'
