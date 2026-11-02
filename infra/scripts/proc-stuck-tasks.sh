#!/usr/bin/env bash
# proc-stuck-tasks.sh: name every process with a thread in uninterruptible
# sleep (D), one line per process, e.g.
#
#   cloud-hypervisor pid 812345 stuck: uffd-handler in userfaultfd_release; 17 threads in exit_mm
#   kworker/u64:3 pid 211 stuck: kworker/u64:3 in handle_userfault
#
# It reads ONLY /proc/<pid>/task/<tid>/{stat,comm,wchan} and /proc/<pid>/comm.
# The kernel serves those from the task struct, without the target's
# mmap_lock. It never reads cmdline, environ or mem, and never runs ps or
# pgrep: those are exactly the reads that block forever behind a process
# wedged in its own exit (prod 2026-09-24 and 2026-10-19: cloud-hypervisor with
# every thread in exit_mm and uffd-handler in userfaultfd_release). So this
# answers on the very host whose /proc the roll gate could not read.
#
# wchan is the first function outside the scheduler and lock slow paths, which
# is what the diagnostics name (exit_mm, userfaultfd_release, handle_userfault,
# hva_to_pfn). It reads as 0 without root, so run it under sudo.
#
# PT_PROC_ROOT points it at a fake tree for tests. Exit 0 always; prints
# nothing when no task is in D state.
set -u
root="${PT_PROC_ROOT:-/proc}"

# read1 FILE: its first line, or "?". wchan has no trailing newline, so read's
# status alone cannot tell EOF from failure.
read1() {
  local v=''
  IFS= read -r v <"$1" 2>/dev/null || [ -n "$v" ] || v='?'
  printf '%s' "${v:-?}"
}

for t in "$root"/[0-9]*/task/[0-9]*; do
  [ -r "$t/stat" ] || continue
  IFS= read -r stat <"$t/stat" 2>/dev/null || continue
  rest="${stat##*) }"
  state="${rest%% *}"
  [ "$state" = D ] || continue
  pid="${t#"$root"/}"
  pid="${pid%%/*}"
  pcomm=$(read1 "$root/$pid/comm")
  tcomm=$(read1 "$t/comm")
  wchan=$(read1 "$t/wchan")
  case "$wchan" in
    0) wchan='?' ;;
    # An idle io_uring worker sleeps in D by design (seen on every dev host
    # with a running CH). It blocks nothing, and listed first it would hide the
    # real cause from the gate's one-line message.
    io_wq_worker) continue ;;
  esac
  printf '%s\t%s\t%s\t%s\n' "$pid" "$pcomm" "$tcomm" "$wchan"
done | awk -F'\t' '
  {
    pid = $1
    if (!(pid in name)) { order[++n] = pid; name[pid] = ($2 == "cloud-hyperviso" ? "cloud-hypervisor" : $2) }
    key = pid SUBSEP $4
    if (!(key in cnt)) { wlist[pid] = wlist[pid] SUBSEP $4; tc[key] = $3 }
    cnt[key]++
  }
  END {
    # Hypervisors first: the gate prints the first line, and a wedged CH is the
    # cause; kworkers in handle_userfault and blocked /proc readers are effects.
    m = 0
    for (i = 1; i <= n; i++) if (name[order[i]] == "cloud-hypervisor") out[++m] = order[i]
    for (i = 1; i <= n; i++) if (name[order[i]] != "cloud-hypervisor") out[++m] = order[i]
    for (i = 1; i <= m; i++) {
      pid = out[i]
      line = name[pid] " pid " pid " stuck: "
      k = split(substr(wlist[pid], 2), ws, SUBSEP)
      for (j = 1; j <= k; j++) {
        key = pid SUBSEP ws[j]
        part = (cnt[key] == 1 ? tc[key] " in " ws[j] : cnt[key] " threads in " ws[j])
        line = line (j > 1 ? "; " : "") part
      }
      print line
    }
  }'
exit 0
