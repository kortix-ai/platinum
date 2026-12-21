#!/bin/sh
# Reserve the uid/gid range PT_CH_UID_PER_VM=1 runs each Cloud Hypervisor in
# (hosts/host-agent/cmd/host-agent/ch_pervm_uid.go). Idempotent.
#
# One line, root:1610612736:65536, in /etc/subuid and in /etc/subgid: the ids
# 0x60000000 up, one per VM (the last is the agent's readiness probe). They have
# no /etc/passwd entry; the line only claims the range, so useradd never hands
# any of it to a new user's subordinate ids. It is clear of every uid, of the
# ubuntu user's 100000:65536, pt-builder's 1073741824:268435456 and the build
# user namespaces' 2147483647:4194304. Any OTHER line that overlaps it is an
# error (exit 1): the agent's readiness check refuses that host too.
#
# An existing line is never edited or removed; ours is appended only when that
# exact line is missing. Inert until the flag is set. Called by
# ensure-ch-vmm-user.sh (host-install.sh, 01-bootstrap.sh, every deploy-hosts.sh
# roll). The numbers must match chPerVMUIDBase/chPerVMUIDCount
# (infra/test/ch-uid-range.test.sh).
#
# --exclusive: also exit 1 unless nobody else uses the range: no account or group
# in it, every file readable, and nothing running as one of its uids but our own
# hypervisors. For an install that turns the flag on (/install.sh --gpu): the agent
# takes whatever else runs in the range for a leaked hypervisor and kills it.
set -eu
exclusive=0
if [ "${1:-}" = --exclusive ]; then exclusive=1; fi
dir=${PT_SUBID_DIR:-/etc}
first=1610612736
count=65536
line="root:$first:$count"
for f in "$dir/subuid" "$dir/subgid"; do
  [ -e "$f" ] || { : > "$f"; chmod 0644 "$f"; }
  clash=$(awk -F: -v f="$first" -v c="$count" -v l="$line" '
    $0 == l || NF != 3 { next }
    ($2 + 0) < f + c && f < ($2 + 0) + ($3 + 0) { print; exit }' "$f")
  if [ -n "$clash" ]; then
    echo "ch uid range: '$clash' in $f overlaps $line; PT_CH_UID_PER_VM cannot run here" >&2
    exit 1
  fi
  if ! grep -qxF "$line" "$f"; then
    # A last line without its newline would join ours onto it.
    if [ -s "$f" ] && [ -n "$(tail -c 1 "$f")" ]; then echo >> "$f"; fi
    echo "$line" >> "$f"
  fi
  echo "ch uid range: $line in $f"
done
[ "$exclusive" = 1 ] || exit 0

refuse() { echo "ch uid range: $*; PT_CH_UID_PER_VM cannot run here" >&2; exit 1; }
for f in passwd group; do
  body=$(cat "$dir/$f") && [ -n "$body" ] || refuse "cannot read $dir/$f"
  # The gid is the 4th field of passwd; that of group, its 3rd, is where a uid is.
  clash=$(printf '%s\n' "$body" | awk -F: -v f="$first" -v c="$count" -v gid="$([ "$f" = passwd ] && echo 4 || echo 3)" '
    function in_range(n) { return n ~ /^[0-9]+$/ && n + 0 >= f && n + 0 < f + c }
    in_range($3) || in_range($gid) { print $1; exit }')
  [ -z "$clash" ] || refuse "'$clash' in $dir/$f has an id between $first and $((first + count - 1))"
done

# The pids that run as a uid of the range and are not a hypervisor of ours: the
# agent execs that one path as a per-VM uid (chPrivDropBinary), replaced by a rename
# on an upgrade.
proc=${PT_PROC_DIR:-/proc}
strangers() {
  # cat, not awk's own reads: a process that exits meanwhile is no error.
  { cat "$proc"/[0-9]*/status 2>/dev/null || true; } | awk -v f="$first" -v c="$count" '
    $1 == "State:" { dead = ($2 ~ /^[ZX]/) }
    $1 == "Pid:" { pid = $2; seen = 1 }
    $1 == "Uid:" && !dead { for (i = 2; i <= 5; i++) if ($i + 0 >= f && $i + 0 < f + c) { print pid; break } }
    END { if (!seen) print "none" }' | while read -r pid; do
    [ "$pid" != none ] || { echo "cannot read $proc"; break; }
    exe=$(readlink "$proc/$pid/exe" 2>/dev/null) || exe=
    case "$exe" in
      /var/lib/platinum/ch-privdrop/cloud-hypervisor | "/var/lib/platinum/ch-privdrop/cloud-hypervisor (deleted)") ;;
      *) [ ! -e "$proc/$pid/status" ] || echo "pid $pid (${exe:-unknown program})" ;;
    esac
  done
}
found=$(strangers)
# A VM being launched passes through the range as setpriv or sh: look twice.
if [ -n "$found" ]; then sleep 3; found=$(strangers); fi
[ -z "$found" ] || refuse "in use by another program: $(printf '%s' "$found" | tr '\n' ',')"
echo "ch uid range: used by nobody else"
