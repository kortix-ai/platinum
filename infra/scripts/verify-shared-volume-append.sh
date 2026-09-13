#!/usr/bin/env bash
# Answer, on hardware and without restarting anything, the question that keeps
# being argued from source: does the Shared-Volume virtiofsd apply RWF_APPEND to
# the host write when a guest opened the file O_APPEND?
#
# Why this script exists. The FUSE protocol has no "append" operation: the guest
# kernel resolves O_APPEND into an explicit offset in generic_write_checks before
# FUSE ever sees the write, and carries the file's open flags alongside it in
# fuse_write_in.flags. virtiofsd is then required (upstream FileSystem::write
# doc, and passthrough/mod.rs) to turn that flag back into RWF_APPEND on the host
# pwritev2(2). Everything after that is invisible from the guest, from the CP and
# from the daemon's own --log-level debug output, which logs only opcode/inode/
# unique/pid and never the write flags. So the only honest way to settle it is to
# read the syscall.
#
# A guest-side pwritev2(RWF_APPEND) is NOT a control for this. Linux never maps
# IOCB_APPEND back into fuse_write_in.flags (fs/fuse/file.c fuse_write_flags()
# copies f_flags and ORs only O_DSYNC/O_SYNC, unchanged 6.8 -> master), so a
# guest RWF_APPEND reaches virtiofsd as a plain positioned write and exercises
# the opposite branch. Only a guest fd opened O_APPEND reaches the append branch.
#
# Run as root ON a host that has at least one Shared Volume attached.
#
# Usage:
#   verify-shared-volume-append.sh inventory
#   verify-shared-volume-append.sh topology
#   verify-shared-volume-append.sh wire <vatt-id|pid> [seconds]
#   verify-shared-volume-append.sh host-control <dir-on-the-juicefs-mount>
#
# `wire` observes; it does not ptrace and does not stop the daemon. Drive guest
# appends into the matching sandbox while it runs.
set -uo pipefail

MOUNT_ROOT="${PT_JUICEFS_MOUNT_ROOT:-/var/lib/platinum/juicefs}"
ATTACH_ROOT="$MOUNT_ROOT/attachments"

die() { echo "FAIL: $*" >&2; exit 1; }
ok()  { echo "ok   $*"; }
warn(){ echo "warn $*"; }

resolve_virtiofsd() {
  # Never `command -v`: /usr/local/bin/virtiofsd is a symlink the installer owns.
  local p
  p=$(readlink -f /usr/local/bin/virtiofsd 2>/dev/null) || true
  [ -n "$p" ] && [ -x "$p" ] && { echo "$p"; return 0; }
  for c in /usr/libexec/virtiofsd /usr/lib/qemu/virtiofsd /usr/lib/virtiofsd; do
    [ -x "$c" ] && { readlink -f "$c"; return 0; }
  done
  return 1
}

cmd_inventory() {
  local bin ver
  bin=$(resolve_virtiofsd) || die "no virtiofsd binary"
  ver=$("$bin" --version 2>&1 | head -1)
  echo "binary:  $bin"
  echo "version: $ver"

  # The append branch is pwritev2(2)-only. A build that does not import it cannot
  # be applying RWF_APPEND, whatever the source says.
  if nm -D "$bin" 2>/dev/null | grep -q ' pwritev2'; then
    ok "binary imports pwritev2 (the RWF_APPEND path is compiled in)"
  else
    die "binary does not import pwritev2 — RWF_APPEND cannot be applied"
  fi

  local n=0
  while IFS= read -r line; do
    n=$((n + 1))
    echo "daemon:  $line"
    case "$line" in
      *"--writeback"*)
        die "a Shared-Volume daemon runs --writeback: the guest kernel then owns the append offset and virtiofsd applies no RWF_APPEND at all (open_inode strips O_APPEND, write() skips the flag on delayed writes). This is strictly wrong for a shared file." ;;
    esac
    case "$line" in
      *"--cache never"*) ;;
      *) warn "daemon is not --cache never; guest attr timeouts are non-zero and every guest stat may be stale" ;;
    esac
  done < <(ps -eo args | grep -F -- "--shared-dir $ATTACH_ROOT" | grep -v grep)
  [ "$n" -gt 0 ] || warn "no Shared-Volume virtiofsd is running on this host"
}

cmd_topology() {
  # Two attachments to the same volume on the same host must land on the same
  # host inode, or RWF_APPEND (which is atomic per host inode, under the host's
  # inode_lock) buys nothing between them. Bind mounts of the one JuiceFS client
  # give that; separate clients would not.
  local root_dev
  root_dev=$(stat -c %d "$MOUNT_ROOT"/* 2>/dev/null | head -1)
  [ -n "$root_dev" ] || die "no JuiceFS mount under $MOUNT_ROOT"

  local clients
  clients=$(pgrep -fc 'juicefs mount ' || echo 0)
  echo "juicefs mount processes: $clients"

  local bad=0 n=0
  for e in "$ATTACH_ROOT"/*/export; do
    [ -d "$e" ] || continue
    n=$((n + 1))
    local d; d=$(stat -c %d "$e")
    if [ "$d" = "$root_dev" ]; then
      ok "$(basename "$(dirname "$e")") shares superblock $d"
    else
      bad=1; echo "FAIL $e is on device $d, not $root_dev" >&2
    fi
  done
  [ "$n" -gt 0 ] || warn "no attachment exports present"
  [ "$bad" = 0 ] || die "attachments do not share one superblock: same-host appends cannot be serialised by the host inode"
}

cmd_wire() {
  local sel="$1" secs="${2:-30}" pid
  command -v bpftrace >/dev/null || die "bpftrace not installed"
  if [[ "$sel" =~ ^[0-9]+$ ]]; then
    pid="$sel"
  else
    pid=$(ps -eo pid=,args= | grep -F "$sel" | grep -F -- '--shared-dir' | grep -v grep | awk '{print $1}' | head -1)
  fi
  [ -n "${pid:-}" ] || die "no virtiofsd pid for '$sel'"
  echo "watching virtiofsd pid $pid for ${secs}s — drive guest appends now"
  echo "RWF_APPEND is 0x10. A histogram key of 16 means the append branch fired;"
  echo "a key of 0 means virtiofsd wrote at the guest-supplied offset."
  timeout "$secs" bpftrace -e "
    tracepoint:syscalls:sys_enter_pwritev2 /pid == $pid/ {
      @flags[args->flags] = count();
      @offsets[args->pos_l] = count();
    }" || true
}

cmd_host_control() {
  # Row 1 of the campaign matrix, reproduced locally: two host processes, one
  # host, same file. `rwf` is byte-for-byte what virtiofsd issues on the append
  # branch; `append` is what a host shell does. Both must be 400/400.
  local dir="$1"
  [ -d "$dir" ] || die "not a directory: $dir"
  local py=/tmp/pt-append-probe.py
  cat >"$py" <<'PY'
import os, sys
path, mark, n, mode = sys.argv[1], sys.argv[2], int(sys.argv[3]), sys.argv[4]
for i in range(n):
    line = f"{mark}-{i}\n".encode()
    if mode == "append":
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o644)
        os.write(fd, line)
    else:  # rwf: no O_APPEND on the fd, RWF_APPEND on the call
        fd = os.open(path, os.O_WRONLY | os.O_CREAT, 0o644)
        os.pwritev(fd, [line], 0, os.RWF_APPEND)
    os.close(fd)
print(mark, "done", flush=True)
PY
  # PT_APPEND_MODES exists so the harness itself can be exercised where
  # pwritev2 does not (a dev box), without pretending that proves anything
  # about the fleet's filesystem.
  for mode in ${PT_APPEND_MODES:-append rwf}; do
    local f="$dir/ptappend-$mode.$$"
    : >"$f"
    local a b
    python3 "$py" "$f" A 200 "$mode" >/tmp/pt-a.$$ 2>&1 &
    local pa=$!
    python3 "$py" "$f" B 200 "$mode" >/tmp/pt-b.$$ 2>&1 &
    local pb=$!
    wait $pa; local ra=$?
    wait $pb; local rb=$?
    a=$(cat /tmp/pt-a.$$); b=$(cat /tmp/pt-b.$$)
    rm -f /tmp/pt-a.$$ /tmp/pt-b.$$
    # A writer that did not finish invalidates the trial. The previous harness
    # never checked this and a short count read as data loss.
    [ "$ra" = 0 ] && [ "$rb" = 0 ] && [ "$a" = "A done" ] && [ "$b" = "B done" ] \
      || { echo "INVALID $mode: writers did not both complete (A=$a rc=$ra B=$b rc=$rb)"; rm -f "$f"; continue; }
    local total mal
    total=$(wc -l <"$f" | tr -d ' ')
    mal=$(grep -vcE '^[AB]-[0-9]+$' "$f")
    echo "$mode: total=$total malformed=$mal (expect 400 / 0)"
    rm -f "$f"
  done
  rm -f "$py"
}

case "${1:-}" in
  inventory)    cmd_inventory ;;
  topology)     cmd_topology ;;
  wire)         [ $# -ge 2 ] || die "usage: wire <vatt-id|pid> [seconds]"; cmd_wire "$2" "${3:-30}" ;;
  host-control) [ $# -ge 2 ] || die "usage: host-control <dir>"; cmd_host_control "$2" ;;
  *) sed -n '2,30p' "$0"; exit 2 ;;
esac
