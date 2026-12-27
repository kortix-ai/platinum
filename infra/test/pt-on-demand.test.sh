#!/bin/bash
# THE DOCKER DAEMON STARTS ON ITS FIRST CLIENT, NOT AT BOOT (2026-12-27).
#
# infra/templates/docker-on-demand/pt-on-demand is a stateful template's
# entrypoint: it binds the daemon's socket at boot and execs the daemon only when
# a client connects, so the capture holds a waiting perl instead of dockerd and
# containerd (102 of node22-us's 272 MiB on prod us-east). This suite runs the
# script exactly as shipped, with a stand-in daemon that does what dockerd -H fd://
# does (sd_listen_fds: LISTEN_PID must be its own PID, the socket is fd 3):
#   1. the socket exists, with the asked mode and group, and NO daemon runs
#      until a client connects (the whole point);
#   2. the first client is answered by the daemon, which runs under the
#      activator's PID (exec in place) and saw LISTEN_FDS=1, LISTEN_PID=its
#      own PID and fd 3 as a listening unix socket; nothing was lost;
#   3. a second client is answered by the same daemon (no second start);
#   4. a stale socket file from an earlier boot is replaced, not refused;
#   5. usage errors (a socket path past 107 bytes among them) exit 2 and leave
#      no socket behind; a daemon that cannot be executed exits 1;
#   6. the recipe (spec.py): the on-demand template copies this exact script,
#      loads br_netfilter at boot (as dockerd at boot does: a Docker preflight
#      reads the modules before its first docker command), runs dockerd -H fd://
#      under it and is captured on the socket, never on
#      `docker info` (a client would start dockerd before the capture); the boot
#      recipe is node22-us's own; the warm command's zero-touch is a dd buffer
#      that the kernel frees even if dd is killed (a tmpfs file outlived its
#      filler on prod 2026-12-27 and every restore of that capture hung).
set -u
cd "$(dirname "$0")/.."
fail=0
pass() { echo "  PASS $*"; }
bad() { echo "  FAIL $*"; fail=1; }

ACT=${PT_ON_DEMAND:-templates/docker-on-demand/pt-on-demand}
[ -f "$ACT" ] || { echo "  FAIL $ACT is missing"; exit 1; }
WORK=$(mktemp -d); pids=""
cleanup() { for p in $pids; do kill "$p" 2>/dev/null; done; rm -rf "$WORK"; }
trap cleanup EXIT

# The stand-in daemon: checks what sd_listen_fds checks, then answers each client
# one line ("pid=<pid> listen_pid=<LISTEN_PID> fds=<LISTEN_FDS> n=<client count>").
cat > "$WORK/daemon.pl" <<'EOF'
use strict; use warnings; use Socket;
open(my $marker, '>', $ARGV[0]) or die; print $marker "$$\n"; close $marker;
die "LISTEN_PID=$ENV{LISTEN_PID} is not my pid $$\n" unless ($ENV{LISTEN_PID} // '') eq "$$";
die "LISTEN_FDS=$ENV{LISTEN_FDS}\n" unless ($ENV{LISTEN_FDS} // '') eq '1';
open(my $l, '+<&=', 3) or die "fd 3: $!\n";
my $type = unpack('i', getsockopt($l, SOL_SOCKET, SO_TYPE) // die "fd 3 is not a socket\n");
die "fd 3 is not a stream socket\n" unless $type == SOCK_STREAM;
my $n = 0;
while (accept(my $c, $l)) { $n++; select((select($c), $| = 1)[0]); print $c "pid=$$ listen_pid=$ENV{LISTEN_PID} fds=$ENV{LISTEN_FDS} names=$ENV{LISTEN_FDNAMES} n=$n\n"; close $c }
EOF
# client <socket>: connect, read one line, print it (a client that is queued waits for the daemon).
client() { perl -MSocket -e 'socket(my $s, PF_UNIX, SOCK_STREAM, 0) or die; connect($s, pack_sockaddr_un($ARGV[0])) or die "connect: $!\n"; print scalar <$s>' "$1"; }
wait_for() { local i=0; while [ $i -lt 50 ]; do eval "$1" && return 0; sleep 0.1; i=$((i+1)); done; return 1; }

# --- 1. socket at once, no daemon until a client -----------------------------------
SOCK="$WORK/run/docker.sock"
grp=$(id -gn)
perl "$ACT" --socket "$SOCK" --group "$grp" --mode 0660 -- perl "$WORK/daemon.pl" "$WORK/started" 2>"$WORK/act.log" &
act=$!; pids="$pids $act"
wait_for '[ -S "$SOCK" ]' && pass "the socket is there before any client" || bad "no socket at $SOCK: $(cat "$WORK/act.log")"
m=$(stat -c %a "$SOCK" 2>/dev/null); [ "$m" = 660 ] && pass "socket mode 0660" || bad "socket mode $m, want 660"
g=$(stat -c %G "$SOCK" 2>/dev/null); [ "$g" = "$grp" ] && pass "socket group $grp" || bad "socket group $g, want $grp"
sleep 0.5
[ ! -e "$WORK/started" ] && pass "no daemon runs before the first client" || bad "the daemon started with no client"
grep -q "^perl" "/proc/$act/cmdline" 2>/dev/null && tr '\0' ' ' < "/proc/$act/cmdline" | grep -q "pt-on-demand" \
  && pass "the waiting process is the activator" || bad "pid $act is not the waiting activator: $(tr '\0' ' ' < /proc/$act/cmdline 2>/dev/null)"

# --- 2. the first client is the daemon's --------------------------------------------
first=$(timeout 10 bash -c "$(declare -f client); client '$SOCK'")
case "$first" in
  "pid=$act listen_pid=$act fds=1 names=docker.sock n=1") pass "first client answered by the daemon under the activator's PID ($first)";;
  *) bad "first client got '$first', want 'pid=$act listen_pid=$act fds=1 names=docker.sock n=1' (log: $(tail -n 3 "$WORK/act.log"))";;
esac
[ "$(cat "$WORK/started" 2>/dev/null)" = "$act" ] && pass "the daemon is the activator's process, exec'd in place" || bad "daemon pid $(cat "$WORK/started" 2>/dev/null) is not $act"
grep -q "first client on $SOCK; exec perl" "$WORK/act.log" && pass "the activator logged the handover" || bad "no handover line: $(cat "$WORK/act.log")"

# --- 3. a second client, same daemon -------------------------------------------------
second=$(timeout 10 bash -c "$(declare -f client); client '$SOCK'")
[ "$second" = "pid=$act listen_pid=$act fds=1 names=docker.sock n=2" ] && pass "second client served by the same daemon" || bad "second client got '$second'"
kill "$act" 2>/dev/null; wait "$act" 2>/dev/null

# --- 4. a stale socket file is replaced ---------------------------------------------
SOCK2="$WORK/stale/docker.sock"; mkdir -p "$WORK/stale"
perl -MSocket -e 'socket(my $s, PF_UNIX, SOCK_STREAM, 0) or die; bind($s, pack_sockaddr_un($ARGV[0])) or die' "$SOCK2"
[ -S "$SOCK2" ] || bad "could not leave a stale socket"
rm -f "$WORK/started"
perl "$ACT" --socket "$SOCK2" -- perl "$WORK/daemon.pl" "$WORK/started" 2>"$WORK/act2.log" &
act2=$!; pids="$pids $act2"
# The path already holds a socket, so wait for the activator's own line, not for -S.
wait_for 'grep -q "listening on $SOCK2" "$WORK/act2.log"' || bad "the activator never listened over a stale socket: $(cat "$WORK/act2.log")"
got=$(timeout 10 bash -c "$(declare -f client); client '$SOCK2'")
case "$got" in "pid=$act2 "*) pass "a stale socket from an earlier boot is replaced";; *) bad "stale socket: client got '$got' ($(cat "$WORK/act2.log"))";; esac
kill "$act2" 2>/dev/null; wait "$act2" 2>/dev/null

# --- 5. usage errors ----------------------------------------------------------------
perl "$ACT" --socket "$WORK/u1.sock" 2>/dev/null; rc=$?
[ $rc = 2 ] && [ ! -e "$WORK/u1.sock" ] && pass "no daemon command: exit 2, no socket" || bad "no daemon command: exit $rc, socket $(ls "$WORK/u1.sock" 2>&1)"
perl "$ACT" -- true 2>/dev/null; rc=$?
[ $rc = 2 ] && pass "no --socket: exit 2" || bad "no --socket: exit $rc"
perl "$ACT" --socket "$WORK/u2.sock" --mode 99x -- true 2>/dev/null; rc=$?
[ $rc = 2 ] && [ ! -e "$WORK/u2.sock" ] && pass "bad --mode: exit 2, no socket" || bad "bad --mode: exit $rc"
long="$WORK/$(printf 'x%.0s' $(seq 1 110))"
perl "$ACT" --socket "$long" -- true 2>/dev/null; rc=$?
[ $rc = 2 ] && [ -z "$(ls -A "$WORK" | grep -E '^x{100}|\.pt-od\.')" ] && pass "a socket path past 107 bytes: exit 2, nothing left" || bad "long path: exit $rc, left $(ls -A "$WORK")"
perl "$ACT" --socket "$WORK/x.sock" -- /nonexistent/daemon 2>/dev/null & xp=$!
wait_for '[ -S "$WORK/x.sock" ]'
timeout 5 bash -c "$(declare -f client); client '$WORK/x.sock'" >/dev/null 2>&1
wait "$xp"; rc=$?
[ $rc = 1 ] && pass "a daemon that cannot be executed: exit 1, not the usage error's 2" || bad "exec failure exit $rc"

# --- 6. the recipe ------------------------------------------------------------------
SPEC=templates/docker-on-demand/spec.py
out=$(python3 - "$SPEC" "$ACT" <<'PY'
import base64, json, subprocess, sys
spec, act = sys.argv[1], sys.argv[2]
run = lambda *a: subprocess.run(["python3", spec, *a], capture_output=True, text=True, check=True).stdout
od = json.loads(run("--name", "t", "--region", "us-east", "--on-demand"))
boot = json.loads(run("--name", "t"))
warm = run("--name", "t", "--warm").strip()
copy = [s for s in od["steps"] if s.get("op") == "copy"]
bad = []
if len(copy) != 1 or copy[0]["dst"] != "/usr/local/bin/pt-on-demand" or copy[0]["mode"] != "0755":
    bad.append(f"copy step {copy}")
elif base64.b64decode(copy[0]["content_b64"]) != open(act, "rb").read():
    bad.append("the copied activator is not this script")
if not od["entrypoint"].startswith("modprobe br_netfilter 2>/dev/null; rm -f /var/run/docker.pid /var/run/docker/containerd/containerd.pid; exec /usr/local/bin/pt-on-demand --socket /var/run/docker.sock --group docker -- dockerd -H fd://"):
    bad.append(f"entrypoint {od['entrypoint']!r}")
if od["capture_condition"]["cmd"] != "test -S /var/run/docker.sock" or "docker" in od["capture_condition"]["cmd"].replace("docker.sock", ""):
    bad.append(f"on-demand capture condition {od['capture_condition']}")
if od.get("region") != "us-east" or od["capture"] != "stateful":
    bad.append("region/capture")
if boot["entrypoint"] != "dockerd >/var/log/dockerd.log 2>&1" or boot["capture_condition"]["cmd"] != "docker info >/dev/null 2>&1":
    bad.append("the boot recipe is not node22-us's")
if [s for s in boot["steps"] if s.get("op") == "copy"] or boot["steps"] != od["steps"][:2]:
    bad.append("the two recipes install different packages")
for want in ("drop_caches", "oom_score_adj", "dd if=/dev/zero of=/dev/null", "node -v"):
    if want not in warm: bad.append(f"warm command lacks {want!r}")
if "mount" in warm or "/dev/shm" in warm:
    bad.append("warm command leaves a file system behind its filler")
print("ok" if not bad else "; ".join(bad))
PY
)
[ "$out" = ok ] && pass "the recipe: this script, dockerd -H fd://, captured on the socket; boot recipe unchanged; warm frees its filler" || bad "the recipe: $out"

[ $fail = 0 ] && echo "pt-on-demand: all claims hold" || echo "pt-on-demand: FAILED"
exit $fail
