#!/bin/sh
# pt-guard: keeps a guest's control path alive under a write storm.
#
# The host installs this in every guest (guest_guard.go) and runs it from a
# tmpfs (/run/pt), so it never reads the guest's disk once started: it uses
# only shell builtins (read, echo, case, globs) on /proc and /sys/fs/cgroup.
#
#   isolation  cgroup v2 pt-control (the in-guest agent, the network
#              keepalive, the terminal holder, this guard) and pt-work
#              (everything else). Every second, anything else found in
#              pt-control or the root group moves to pt-work: exec children of
#              the agent start in its group. pt-control gets cpu.weight 1000
#              (pt-work 100) and memory.min, so its pages and CPU survive.
#   throttle   when the guest's io "full" pressure (PSI: every task stalled on
#              I/O) stays at or over FULL_ON % (60) for ON_SECS (20), pt-work's writes
#              are capped with io.max at THROTTLE_PCT (80) of the disk's rate.
#              pt-control is never throttled. The cap lifts once pressure has
#              stayed under FULL_OFF % for OFF_SECS.
#   tell       each throttle, lift and kill is one line in /run/pt/events,
#              the kernel log and a tmux message: what was writing, how fast.
#   last line  only when pressure stays at or over KILL_PCT % for KILL_SECS
#              while throttled, the top writer is sent SIGTERM (SIGKILL 10 s
#              later), with a line saying so. KILL_SECS=0 turns it off.
#
# Tunables (environment, or /run/pt/guard.conf as KEY=value lines):
# PT_GUARD_FULL_ON PT_GUARD_ON_SECS PT_GUARD_FULL_OFF PT_GUARD_OFF_SECS
# PT_GUARD_THROTTLE_PCT PT_GUARD_DISK_BPS PT_GUARD_KILL_PCT PT_GUARD_KILL_SECS
# PT_GUARD_CONTROL_MIN (memory.min floor of pt-control, bytes)
# PT_GUARD_CONTROL_MAX (its ceiling; default the smaller of 1 GiB and 1/16 of RAM).
# PT_GUARD_ROOT prefixes every path (tests run it on a fake root).

R=${PT_GUARD_ROOT:-}
G=$R/run/pt
CG=$R/sys/fs/cgroup
[ -r "$G/guard.conf" ] && . "$G/guard.conf"
# Tuned on prod 2026-11-04 (16 vCPU / 64 GB, 200 MB/s): a heavy but healthy
# storm (pnpm + a Linux clone + 12 GB written + 3.5 GB of small files) holds
# io full near 50% for minutes while every exec answers in under 0.4 s, and a
# cap at half the disk rate then only slowed the work and its fsyncs. The
# guard is for the stall past that: most of the time every task waiting.
FULL_ON=${PT_GUARD_FULL_ON:-60}
ON_SECS=${PT_GUARD_ON_SECS:-20}
FULL_OFF=${PT_GUARD_FULL_OFF:-20}
OFF_SECS=${PT_GUARD_OFF_SECS:-20}
THROTTLE_PCT=${PT_GUARD_THROTTLE_PCT:-80}
DISK_BPS=${PT_GUARD_DISK_BPS:-200000000}
KILL_PCT=${PT_GUARD_KILL_PCT:-80}
KILL_SECS=${PT_GUARD_KILL_SECS:-180}
CONTROL_MIN=${PT_GUARD_CONTROL_MIN:-268435456}
CONTROL_MAX=${PT_GUARD_CONTROL_MAX:-}
ONCE=${PT_GUARD_ONCE:-}

now() { read -r up _ < "$R/proc/uptime"; echo "${up%.*}"; }

# nap: one second, from the tmpfs copy of sleep the installer made (the disk's
# own may be the thing that is stalled).
nap() { if [ -x "$G/sleep" ]; then "$G/sleep" 1; else sleep 1; fi; }

say() {
	line="pt-guard: $*"
	echo "$(now) $line" >> "$G/events" 2>/dev/null
	echo "$line" > "$R/dev/kmsg" 2>/dev/null
	# tmux is a binary on the disk: never waited for.
	if [ -z "$R" ] && command -v tmux >/dev/null 2>&1; then
		( tmux display-message -d 10000 "$line" >/dev/null 2>&1 & ) 2>/dev/null
	fi
}

control_comm() {
	case "$1" in
	invm-agent|pt-ka|pt-guard|ptxp|ptxp-link|sshd|dropbear) return 0 ;;
	esac
	return 1
}

setup() {
	[ -w "$CG/cgroup.subtree_control" ] || return 1
	echo "+cpu +io +memory" > "$CG/cgroup.subtree_control" 2>/dev/null ||
		echo "+io +memory" > "$CG/cgroup.subtree_control" 2>/dev/null || true
	for g in pt-control pt-work; do
		[ -d "$CG/$g" ] || mkdir "$CG/$g" 2>/dev/null || return 1
	done
	echo 1000 > "$CG/pt-control/cpu.weight" 2>/dev/null
	echo 100 > "$CG/pt-work/cpu.weight" 2>/dev/null
	echo "$CONTROL_MIN" > "$CG/pt-control/memory.min" 2>/dev/null
	# Never swapped (where the guest has swap at all): the control path's
	# pages stay in RAM.
	echo 0 > "$CG/pt-control/memory.swap.max" 2>/dev/null
	echo $$ > "$CG/pt-control/cgroup.procs" 2>/dev/null
	if [ -z "$CONTROL_MAX" ]; then
		CONTROL_MAX=1073741824
		[ -r "$R/proc/meminfo" ] && while read -r k v _; do
			[ "$k" = MemTotal: ] && [ $((v * 1024 / 16)) -lt "$CONTROL_MAX" ] && CONTROL_MAX=$((v * 1024 / 16))
		done < "$R/proc/meminfo"
		[ "$CONTROL_MAX" -lt "$CONTROL_MIN" ] && CONTROL_MAX=$CONTROL_MIN
	fi
	return 0
}

# follow_min: pt-control's memory.min follows what the group uses, plus
# 64 MiB, between CONTROL_MIN and CONTROL_MAX. A fixed floor left the agent's
# and ptxp's file pages (their binaries) past it reclaimable under memory
# pressure (main2 2026-11-05: 458 MB used against 256 MB protected), and a
# page read back from a stalled disk stalls the exec it serves.
follow_min() {
	cur=
	read -r cur 2>/dev/null < "$CG/pt-control/memory.current" || return 0
	want=$((cur + 67108864))
	[ "$want" -lt "$CONTROL_MIN" ] && want=$CONTROL_MIN
	[ "$want" -gt "$CONTROL_MAX" ] && want=$CONTROL_MAX
	have=
	read -r have 2>/dev/null < "$CG/pt-control/memory.min"
	# Only a change of more than 16 MiB is written: the value is not churned.
	d=$((want - ${have:-0}))
	[ "$d" -lt 0 ] && d=$((-d))
	[ "$d" -gt 16777216 ] && echo "$want" > "$CG/pt-control/memory.min" 2>/dev/null
	return 0
}

# move_from <group dir>: every process in it that is not control goes to
# pt-work, a control one to pt-control. PID 1 and kernel threads stay.
move_from() {
	[ -r "$1/cgroup.procs" ] || return 0
	while read -r p; do
		[ "$p" = 1 ] && continue
		c=
		read -r c 2>/dev/null < "$R/proc/$p/comm" || [ -n "$c" ] || continue
		if control_comm "$c"; then
			[ "$1" = "$CG/pt-control" ] || echo "$p" > "$CG/pt-control/cgroup.procs" 2>/dev/null
		else
			echo "$p" > "$CG/pt-work/cgroup.procs" 2>/dev/null
		fi
	done < "$1/cgroup.procs"
}

# io_full: the integer part of the io "full" avg10.
io_full() {
	v=0
	while read -r kind a _; do
		[ "$kind" = full ] && { v=${a#avg10=}; v=${v%.*}; }
	done < "$R/proc/pressure/io"
	echo "${v:-0}"
}

# devices: the MAJ:MIN of every virtio disk.
devices() {
	for d in "$R"/sys/block/vd*; do
		[ -r "$d/dev" ] && { read -r mm < "$d/dev"; echo "$mm"; }
	done
}

cap() {
	for mm in $(devices); do echo "$mm wbps=$1" > "$CG/pt-work/io.max" 2>/dev/null; done
}

# top_writer: "<pid> <comm> <bytes/s>" of pt-work's busiest writer, over 1 s.
top_writer() {
	best=0 bp= bc= tot=0 tp=
	while read -r p; do
		w=0
		while read -r k v; do [ "$k" = write_bytes: ] && w=$v; done < "$R/proc/$p/io" 2>/dev/null
		eval "w0_$p=$w"
	done < "$CG/pt-work/cgroup.procs"
	nap
	while read -r p; do
		w=0
		while read -r k v; do [ "$k" = write_bytes: ] && w=$v; done < "$R/proc/$p/io" 2>/dev/null
		eval "a=\${w0_$p:-$w}"
		d=$((w - a))
		[ "$d" -gt "$best" ] && { best=$d bp=$p; read -r bc 2>/dev/null < "$R/proc/$p/comm"; }
		# A writer stalled in the kernel shows no progress in a second: the
		# one that has written most is named instead.
		[ "$w" -gt "${tot:-0}" ] && { tot=$w tp=$p; }
	done < "$CG/pt-work/cgroup.procs"
	if [ -z "$bp" ] && [ -n "$tp" ]; then bp=$tp; read -r bc 2>/dev/null < "$R/proc/$tp/comm"; fi
	echo "${bp:-0} ${bc:-?} $best"
}

mb() { echo "$(($1 / 1000000)) MB/s"; }

setup || { echo "pt-guard: no cgroup v2 here; nothing to do" >&2; exit 0; }
echo $$ > "$G/guard.pid"
on=0 off=0 hot=0 capped= tick=0
TH=$((DISK_BPS * THROTTLE_PCT / 100))
while :; do
	move_from "$CG"
	move_from "$CG/pt-control"
	[ $((tick % 10)) = 0 ] && follow_min
	tick=$((tick + 1))
	f=$(io_full)
	if [ "$f" -ge "$FULL_ON" ]; then on=$((on + 1)) off=0; else on=0 off=$((off + 1)); fi
	if [ -z "$capped" ] && [ "$on" -ge "$ON_SECS" ]; then
		set -- $(top_writer)
		cap "$TH"
		capped=1 hot=0
		say "the disk is saturated (I/O stalled ${f}% for ${on}s); slowed writes of the box's work to $(mb "$TH") so its shell and agent stay responsive. Top writer: $2 (pid $1) at $(mb "$3")."
	elif [ -n "$capped" ] && [ "$off" -ge "$OFF_SECS" ]; then
		cap max
		capped=
		say "the disk caught up (I/O stalled under ${FULL_OFF}% for ${OFF_SECS}s); writes run at full speed again."
	fi
	if [ -n "$capped" ] && [ "$KILL_SECS" -gt 0 ]; then
		if [ "$f" -ge "$KILL_PCT" ]; then hot=$((hot + 1)); else hot=0; fi
		if [ "$hot" -ge "$KILL_SECS" ]; then
			set -- $(top_writer)
			if [ "${1:-0}" -gt 1 ]; then
				say "the box stayed stalled on its disk (${f}%) for ${hot}s even slowed down; stopping its top writer $2 (pid $1, $(mb "$3")) so the box stays usable."
				kill -TERM "$1" 2>/dev/null
				( for _ in 1 2 3 4 5 6 7 8 9 10; do nap; done; kill -KILL "$1" 2>/dev/null ) &
			fi
			hot=0
		fi
	fi
	[ -n "$ONCE" ] && exit 0
	nap
done
