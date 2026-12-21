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
# The first line of $1 that overlaps the range and is not ours.
overlap() {
  awk -F: -v f="$first" -v c="$count" -v l="$line" '
    $0 == l || NF != 3 { next }
    ($2 + 0) < f + c && f < ($2 + 0) + ($3 + 0) { print; exit }' "$1"
}

# All of --exclusive comes before the first write: a refusal changes nothing.
exclusive_or_exit() {
  refuse() { echo "ch uid range: $*; PT_CH_UID_PER_VM cannot run here" >&2; exit 1; }
  for f in "$dir/subuid" "$dir/subgid"; do
    [ -e "$f" ] || continue
    cat "$f" >/dev/null || refuse "cannot read $f"
    clash=$(overlap "$f") || refuse "cannot check $f"
    [ -z "$clash" ] || refuse "'$clash' in $f overlaps $line"
  done
  for f in passwd group; do
    body=$(cat "$dir/$f") && [ -n "$body" ] || refuse "cannot read $dir/$f"
    # The gid is the 4th field of passwd; that of group, its 3rd, is where a uid is.
    clash=$(printf '%s\n' "$body" | awk -F: -v f="$first" -v c="$count" -v gid="$([ "$f" = passwd ] && echo 4 || echo 3)" '
      function in_range(n) { return n ~ /^[0-9]+$/ && n + 0 >= f && n + 0 < f + c }
      in_range($3) || in_range($gid) { print $1; exit }') || refuse "cannot check $dir/$f"
    [ -z "$clash" ] || refuse "'$clash' in $dir/$f has an id between $first and $((first + count - 1))"
  done

  # The pids that run as a uid of the range and are not a hypervisor of ours: the
  # agent execs that one path as a per-VM uid (chPrivDropBinary), replaced by a rename
  # on an upgrade.
  proc=${PT_PROC_DIR:-/proc}
  strangers() {
    any=0
    for d in "$proc"/[0-9]*; do
      [ -d "$d" ] || continue
      any=1; state=; uids=
      while read -r key value; do
        case "$key" in State:) state=$value ;; Uid:) uids=$value; break ;; esac
      done 2>/dev/null < "$d/status" || :
      # Without a Uid line it was not read: no answer, unless the process is gone.
      case "$uids" in
        [0-9]*) ;;
        *) [ ! -e "$d" ] || echo "pid ${d##*/} (cannot read $d/status)"; continue ;;
      esac
      case "$state" in [ZX]*) continue ;; esac
      for u in $uids; do
        if [ "$u" -ge "$first" ] && [ "$u" -lt $((first + count)) ]; then
          case "$(readlink "$d/exe" 2>/dev/null)" in
            /var/lib/platinum/ch-privdrop/cloud-hypervisor | "/var/lib/platinum/ch-privdrop/cloud-hypervisor (deleted)") ;;
            *) [ ! -e "$d" ] || echo "pid ${d##*/} ($(readlink "$d/exe" 2>/dev/null || echo unknown program))" ;;
          esac
          break
        fi
      done
    done
    [ "$any" = 1 ] || echo "unknown programs: cannot read $proc"
  }
  found=$(strangers) || refuse "cannot check $proc"
  # A VM being launched passes through the range as setpriv or sh: look twice.
  if [ -n "$found" ]; then sleep 3; found=$(strangers) || refuse "cannot check $proc"; fi
  [ -z "$found" ] || refuse "in use by another program, or cannot tell: $(printf '%s' "$found" | tr '\n' ',')"
  echo "ch uid range: used by nobody else"
}
if [ "$exclusive" = 1 ]; then exclusive_or_exit; fi

for f in "$dir/subuid" "$dir/subgid"; do
  [ -e "$f" ] || { : > "$f"; chmod 0644 "$f"; }
  clash=$(overlap "$f")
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
