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
#              pt-control or the root group moves to pt-work: an older agent's
#              exec children start in its group (a current one starts them in
#              pt-work). Every 10 s pt-ka found in pt-work (the host starts
#              it through an exec) moves to pt-control.
#              pt-control gets cpu.weight 1000 (pt-work 100) and memory.min
#              (see follow_min), so its pages and CPU survive.
#   oom        pt-ka runs at oom_score_adj -900 (it never forks): the kernel's
#              OOM killer takes every process at 0 first, then pt-ka, then the
#              agent, which runs at -999 itself (invm-agent control.go).
#   stall      the guest is stalled on its disk when io "full" pressure
#              (PSI: every task stalled on I/O) is high AND one of its own
#              virtio disks had I/O in flight for at least BUSY_ON % (50) of
#              the last interval (io_ticks, /sys/block/vd*/stat). PSI alone
#              also counts tasks waiting on FUSE and network file systems: a
#              shared volume slowed by another host's writes held io full at
#              90-98% with the guest's own disk idle, and the guard slowed the
#              box and then stopped a process that only read the volume
#              (2026-11-20). While capped, the work writing to the disks at
#              3/4 of the cap or more counts as busy (the cap itself idles
#              the disk). Every "stalled" below is this stall.
#   throttle   when the stall stays at or over FULL_ON % (60) for ON_SECS (20)
#              and some work process is writing (at least WRITER_MIN_BPS,
#              1 MB/s, now; never one with a file of a FUSE or network mount
#              open or mapped), pt-work's writes are capped with io.max at
#              THROTTLE_PCT (80) of the disk's rate. Nobody writing: nothing.
#              pt-control is never throttled. The cap lifts once pressure has
#              stayed under FULL_OFF % for OFF_SECS.
#   tell       each throttle, lift and kill is one line in /run/pt/events,
#              the kernel log and a tmux message: what was writing, how fast.
#   ceiling    the throttle never keeps the guest stalled: when io "full"
#              stays at or over PSI_CEIL % (50) for CEIL_SECS (30) while
#              capped, the cap is not relieving the box (its own wait is part
#              of the stall), so it is raised by a quarter, and lifted once it
#              reaches the disk's rate; after such a lift the guard does not
#              cap again for HOLD_SECS (300). The guard alone thus never holds
#              io full past the ceiling for longer than it takes to step the
#              cap off (about 2 minutes). vold's own backpressure has its
#              floor (vold backpressure.go bpUsable).
#   last line  only when the stall stays at or over KILL_PCT % for KILL_SECS
#              while throttled, the top writer is sent SIGTERM (SIGKILL 10 s
#              later), with a line saying so: a process writing now (same
#              rule as above), never the one that wrote most some time ago.
#              None writing: nobody is stopped. KILL_SECS=0 turns it off.
#
# Memory (main2 2026-11-05 16:45-16:52: something took ~30 GB of anonymous
# memory for minutes; with no swap the kernel could only evict page cache,
# the binaries of every process were read back from disk over and over, load
# 190, memory PSI full 43-50 %, and nothing answered):
#   swap       the host gives a guest with no swap a zram swap (a quarter of
#              RAM, guest_guard.go): the kernel then compresses cold anonymous
#              pages instead of evicting the page cache every process runs from.
#   browser    a browser guest (/run/pt/guard.kind reads "browser": the
#              host's install writes it after every boot, restore and resume,
#              from the create's env in /etc/pt-env; guest_guard.go) differs
#              in two places, marked "browser guest" below. Read every 10 s.
#   ceiling    with swap, pt-work's memory.high is RAM minus pt-control's
#              ceiling minus a page-cache floor (a tenth of RAM, 1-8 GiB; in a
#              browser guest the 1 GiB minimum is at most an eighth of RAM):
#              past it the work's cold pages go to swap first. Without swap it
#              stays "max" (see work_high). Followed every 10 s (a live resize
#              changes RAM).
#   whose      the pressure counted below is the box's or what the guard's own
#              groups (pt-work, pt-hog, pt-control) have together, whichever is
#              less. A group beside them that stalls at a memory limit of its
#              own (a container) stalls the box's figure too, and nothing the
#              guard may touch ends that: a database that did nothing was
#              slowed, paused and killed for a container that worked on 300 MB
#              within its 200 (2026-12-29). Where the kernel keeps no figure
#              per group it is the box's. The disk rules go by the box's.
#   throttle   when memory "full" pressure stays at or over MEM_ON % (20) for
#              MEM_ON_SECS (10), the work process growing fastest (else the
#              biggest) moves to pt-hog, whose memory.high is tiny: each of its
#              new allocations waits on its own reclaim. Never PID 1, the
#              control path, an interactive shell, or a display server or
#              window manager (a headful browser's: see spared).
#   marked     but when the pick, or a process it started (its tree), is marked
#              to go first (oom_score_adj over 0, as a browser marks each tab's
#              renderer) and holds more than HOG_HIGH, the marked one the kernel
#              ranks highest (oom_score) is killed at once instead, and nothing
#              is slowed: a browser picked loses its heaviest tab, not the
#              session. Only when the tree's marked processes over HOG_HIGH
#              together hold at least as much as the pick (or the pick is the
#              marked one): else the pick itself is the hog. A pick that is
#              one of a program's own processes (a tab: renderer, zygote and
#              browser are all "chromium") and finds nothing in its own tree
#              is judged from that program's outermost process instead, so a
#              small tab still paging itself in, while the heavy ones sit
#              stalled, costs the browser its heaviest tab, not a minute of
#              stall with the small one slowed. A marked process outside the
#              pick's program is never touched, but in a browser guest (see
#              weak). The next MEM_ON_SECS
#              are judged by the "full" total counter, not avg10 (which still
#              holds the stall from before the kill): the trigger fires at
#              their end if every task stalled MEM_ON % of them; after that
#              window the trigger is avg10's again, counted from zero.
#   weak       a pick not worth slowing is never slowed, paused or killed: one
#              holding no more than HOG_HIGH and growing under 64 MiB a second
#              (pt-hog would not hold it back: a status probe paging itself
#              in, a fresh command), any pick under the "again" rule below,
#              and in a browser guest the browser's own frame however big or
#              fast (see protected: the CDP proxy and the Chromium browser
#              process, run as the browser's user), until one alone holds more
#              than half of RAM: a leak, then an ordinary pick, which the
#              supervisor restarts once killed. The marked rule above may take
#              a tab for it, and the group rule below still weighs it against
#              its group (but not under "again", as before). In a browser guest, where the marked
#              rule finds none, the biggest process is judged the same way;
#              when no tab in its tree holds more than HOG_HIGH, or its tabs
#              together hold less than it does, the one of its tabs the kernel
#              ranks highest goes anyway, and failing that the tab the kernel
#              ranks highest in the box: losing a tab is what the browser marks
#              it for, losing the proxy drops every client and losing the
#              browser process the session. With no tab at all, nothing is
#              done that round (e2e 2026-12-03: "slowed node, which holds 0.0
#              GB", the probe exited, and 8 tabs held a 2 GB browser stalled
#              for minutes).
#   group      but when one process group (a command and what it started in
#              the background) holds at least twice the pick, resident and
#              swapped together, the group is the hog: many middling processes
#              of one command fill a box with no single one to blame (prod
#              2026-11-28: one script started 40 CLIs at ~100 MB each on 4 GB,
#              and slowing or killing one at a time never ended the stall).
#              Every process of the group the guard may touch moves to pt-hog,
#              and the last line kills them all, never the group's shell. A
#              group caught again after a release is still working (paused, the
#              stall goes; thawed, it is back): it is killed at once. Only
#              groups of two or more such processes count, and never one with a
#              process marked to go first (the tab rule below owns those).
#   freeze     still under pressure MEM_FREEZE_SECS (20) later: pt-hog is
#              frozen (cgroup.freeze), so it takes nothing more.
#   last line  still under pressure MEM_KILL_SECS (40) after that: the biggest
#              process in pt-hog alone is killed (SIGKILL), the rest thawed; a
#              group hog loses every process of the group instead.
#   release    once pressure stays under MEM_OFF % (5) for MEM_OFF_SECS (30),
#              pt-hog is thawed and its processes go back to pt-work.
#   again      a hog that is gone (it exited, or was killed) while the pressure
#              is not ends the throttle; the pressure must hold MEM_ON_SECS
#              again, and until it has gone under MEM_OFF the next pick must be
#              growing by 64 MiB a second (as a second hog while one is held)
#              to be slowed: a pressure the guard cannot reach never costs an
#              idle bystander. A tab still goes by the weak rule: a short-lived
#              pick that exited never leaves the guard unable to take one.
#   Each step is one line (events, kernel log, tmux) and, on a PTXP box, a
#   notification on the user's computer (`ptxp local notify`).
#
# Tunables (environment, or /run/pt/guard.conf as KEY=value lines):
# PT_GUARD_FULL_ON PT_GUARD_ON_SECS PT_GUARD_FULL_OFF PT_GUARD_OFF_SECS
# PT_GUARD_THROTTLE_PCT PT_GUARD_DISK_BPS PT_GUARD_KILL_PCT PT_GUARD_KILL_SECS
# PT_GUARD_PSI_CEIL PT_GUARD_CEIL_SECS PT_GUARD_HOLD_SECS
# PT_GUARD_BUSY_ON (% of an interval a virtio disk had I/O in flight)
# PT_GUARD_WRITER_MIN_BPS (the least write rate that makes a process a writer)
# PT_GUARD_CONTROL_MIN (memory.min floor of pt-control, bytes; default the smaller of 256 MiB and 1/8 of RAM)
# PT_GUARD_CONTROL_MAX (its ceiling; default the smaller of 1 GiB and 1/16 of RAM, never under the floor).
# PT_GUARD_CACHE_FLOOR (bytes kept out of pt-work's memory.high; default 1/10 of RAM, 1-8 GiB; see ceiling)
# PT_GUARD_MEM_ON PT_GUARD_MEM_ON_SECS PT_GUARD_MEM_OFF PT_GUARD_MEM_OFF_SECS
# PT_GUARD_MEM_FREEZE_SECS PT_GUARD_MEM_KILL_SECS (0 turns the kill off)
# PT_GUARD_HOG_HIGH (pt-hog's memory.high, bytes; default 64 MiB)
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
PSI_CEIL=${PT_GUARD_PSI_CEIL:-50}
CEIL_SECS=${PT_GUARD_CEIL_SECS:-30}
HOLD_SECS=${PT_GUARD_HOLD_SECS:-300}
BUSY_ON=${PT_GUARD_BUSY_ON:-50}
WRITER_MIN_BPS=${PT_GUARD_WRITER_MIN_BPS:-1000000}
CONTROL_MIN=${PT_GUARD_CONTROL_MIN:-}
CONTROL_MAX=${PT_GUARD_CONTROL_MAX:-}
CACHE_FLOOR=${PT_GUARD_CACHE_FLOOR:-}
MEM_ON=${PT_GUARD_MEM_ON:-20}
MEM_ON_SECS=${PT_GUARD_MEM_ON_SECS:-10}
MEM_OFF=${PT_GUARD_MEM_OFF:-5}
MEM_OFF_SECS=${PT_GUARD_MEM_OFF_SECS:-30}
MEM_FREEZE_SECS=${PT_GUARD_MEM_FREEZE_SECS:-20}
MEM_KILL_SECS=${PT_GUARD_MEM_KILL_SECS:-40}
HOG_HIGH=${PT_GUARD_HOG_HIGH:-67108864}
ONCE=${PT_GUARD_ONCE:-}
TICKS=${PT_GUARD_TICKS:-}

now() { read -r up _ < "$R/proc/uptime"; echo "${up%.*}"; }

# now_cs: the uptime in hundredths of a second.
now_cs() {
	read -r up _ < "$R/proc/uptime"
	case "$up" in
	*.*) s=${up%.*} f=${up#*.}00 ;;
	*) s=$up f=00 ;;
	esac
	f=${f%"${f#??}"}
	echo $((s * 100 + 1$f - 100))
}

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

# tell: say, and on a PTXP box a notification on the user's computer too.
# ptxp is a binary on the disk: started in the background, bounded, never
# waited for.
tell() {
	say "$@"
	if [ -z "$R" ] && [ -e /etc/pt-experience ] && command -v ptxp >/dev/null 2>&1; then
		if command -v timeout >/dev/null 2>&1; then
			( timeout 20 ptxp local notify --title "Your computer on Platinum" "$*" >/dev/null 2>&1 & ) 2>/dev/null
		else
			( ptxp local notify --title "Your computer on Platinum" "$*" >/dev/null 2>&1 & ) 2>/dev/null
		fi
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
	for g in pt-control pt-work pt-hog; do
		[ -d "$CG/$g" ] || mkdir "$CG/$g" 2>/dev/null || return 1
	done
	echo 1000 > "$CG/pt-control/cpu.weight" 2>/dev/null
	echo 100 > "$CG/pt-work/cpu.weight" 2>/dev/null
	# The floor is the smaller of 256 MiB and an eighth of RAM: a fixed
	# 256 MiB was 56 % of a 512 MB guest's 459 MiB, and with ~122 MiB of it
	# the agents' own locked pages, the rest held page cache out of reclaim
	# (see follow_min).
	t=$(mem_total)
	if [ -z "$CONTROL_MIN" ]; then
		CONTROL_MIN=268435456
		[ "$t" -gt 0 ] && [ $((t / 8)) -lt "$CONTROL_MIN" ] && CONTROL_MIN=$((t / 8))
	fi
	echo "$CONTROL_MIN" > "$CG/pt-control/memory.min" 2>/dev/null
	# Never swapped (where the guest has swap at all): the control path's
	# pages stay in RAM.
	echo 0 > "$CG/pt-control/memory.swap.max" 2>/dev/null
	echo $$ > "$CG/pt-control/cgroup.procs" 2>/dev/null
	if [ -z "$CONTROL_MAX" ]; then
		CONTROL_MAX=1073741824
		[ "$t" -gt 0 ] && [ $((t / 16)) -lt "$CONTROL_MAX" ] && CONTROL_MAX=$((t / 16))
		[ "$CONTROL_MAX" -lt "$CONTROL_MIN" ] && CONTROL_MAX=$CONTROL_MIN
	fi
	return 0
}

# follow_min: pt-control's memory.min follows what its processes themselves
# use there (memory.stat: anon, file_mapped and kernel, i.e. their heaps, the
# binaries and libraries they map, and their kernel memory), plus 64 MiB,
# between CONTROL_MIN and CONTROL_MAX. A fixed floor left the agent's and
# ptxp's file pages (their binaries) past it reclaimable under memory pressure
# (main2 2026-11-05: 458 MB used against 256 MB protected), and a page read
# back from a stalled disk stalls the exec it serves. Not the group's
# memory.current: that also counts the page cache charged there and mapped by
# no one, what the agent's write_file wrote and what an older agent's exec
# children wrote. Protected, a 170 MB upload and its join on a 512 MB guest
# could not be reclaimed, ~90 MB of it dirty, and the kernel killed the agent
# mid-exec (Dev 2026-12-11). On such a guest CONTROL_MAX is the floor (57 MiB),
# under the ~122 MiB the agents lock: their pages are kept by the lock there,
# and memory.min holds nothing else.
follow_min() {
	[ -r "$CG/pt-control/memory.stat" ] || return 0
	own=0
	while read -r k v; do
		case "$k" in anon|file_mapped|kernel) own=$((own + v)) ;; esac
	done < "$CG/pt-control/memory.stat"
	want=$((own + 67108864))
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

# control_from_work: pt-ka in pt-work moves to pt-control. A current agent
# starts every exec there from its first instruction, and the host starts
# pt-ka through one, so it stays there unless moved. Only pt-ka: ptxp, sshd
# and dropbear are also commands a user runs, and moving one of those would
# put its work, and what it forks, under the control path's protection. Then
# pt-ka goes to oom_score_adj -900 (see oom): it never forks, so nothing
# inherits it.
control_from_work() {
	[ -r "$CG/pt-work/cgroup.procs" ] && while read -r p; do
		c=
		read -r c 2>/dev/null < "$R/proc/$p/comm" || [ -n "$c" ] || continue
		[ "$c" = pt-ka ] && echo "$p" > "$CG/pt-control/cgroup.procs" 2>/dev/null
	done < "$CG/pt-work/cgroup.procs"
	[ -r "$CG/pt-control/cgroup.procs" ] && while read -r p; do
		c=
		read -r c 2>/dev/null < "$R/proc/$p/comm" || [ -n "$c" ] || continue
		[ "$c" = pt-ka ] || continue
		a=
		read -r a 2>/dev/null < "$R/proc/$p/oom_score_adj"
		[ "$a" = -900 ] || echo -900 > "$R/proc/$p/oom_score_adj" 2>/dev/null
	done < "$CG/pt-control/cgroup.procs"
	return 0
}

# mem_total: MemTotal in bytes (0 when unknown).
mem_total() {
	t=0
	[ -r "$R/proc/meminfo" ] && while read -r k v _; do
		[ "$k" = MemTotal: ] && { t=$((v * 1024)); break; }
	done < "$R/proc/meminfo"
	echo "$t"
}

# guest_kind: BROWSER set in a browser guest (see browser above), from the
# tmpfs only.
guest_kind() {
	k=
	read -r k 2>/dev/null < "$G/guard.kind"
	if [ "$k" = browser ]; then BROWSER=1; else BROWSER=; fi
}

# work_high: pt-work's memory.high, RAM minus pt-control's ceiling minus the
# page-cache floor (never under half of RAM), rewritten only when it moved by
# more than 64 MiB. Only with swap (zram): past memory.high the kernel can
# then move the work's cold anonymous pages out. Without swap it could only
# take the work's own page cache and stall its allocations, which is the
# thrash itself: a 16 GB box with a 14 GB process and 32 readers ran at 0 %
# memory pressure unguarded and at 92 % under the ceiling, its page cache
# down from 1.2 GB to 0.24 GB (e2e 2026-11-05). Without swap it is "max".
work_high() {
	t=$(mem_total)
	[ "$t" -gt 0 ] || return 0
	if ! has_swap; then
		have=
		read -r have 2>/dev/null < "$CG/pt-work/memory.high"
		[ "$have" = max ] || echo max > "$CG/pt-work/memory.high" 2>/dev/null
		return 0
	fi
	fl=$CACHE_FLOOR
	if [ -z "$fl" ]; then
		# A tenth of RAM, at least 1 GiB. In a browser guest that minimum is
		# at most an eighth of RAM: on its 2 GB a 1 GiB floor left Chromium
		# half the RAM, and 8 tabs of 160 MiB thrashed at that ceiling once
		# zram was full, 80-91 % memory pressure with 700 MB available, and
		# lost tabs to the memory rule (e2e 2026-12-03).
		lo=1073741824
		[ -n "$BROWSER" ] && [ $((t / 8)) -lt "$lo" ] && lo=$((t / 8))
		fl=$((t / 10))
		[ "$fl" -lt "$lo" ] && fl=$lo
		[ "$fl" -gt 8589934592 ] && fl=8589934592
	fi
	want=$((t - CONTROL_MAX - fl))
	[ "$want" -lt $((t / 2)) ] && want=$((t / 2))
	have=
	read -r have 2>/dev/null < "$CG/pt-work/memory.high"
	case "$have" in ''|max) have=0 ;; esac
	d=$((want - have))
	[ "$d" -lt 0 ] && d=$((-d))
	[ "$d" -gt 67108864 ] && echo "$want" > "$CG/pt-work/memory.high" 2>/dev/null
	return 0
}

# has_swap: the guest has swap (SwapTotal over 0).
has_swap() {
	[ -r "$R/proc/meminfo" ] || return 1
	while read -r k v _; do
		[ "$k" = SwapTotal: ] && { [ "$v" -gt 0 ]; return; }
	done < "$R/proc/meminfo"
	return 1
}

# psi <file>: its "full" line: A, the integer part of avg10, and T, the total
# counter (microseconds every task stalled); empty when it cannot be read.
psi() {
	A= T=
	[ -r "$1" ] && while read -r kind a _ _ t _; do
		[ "$kind" = full ] && { A=${a#avg10=}; A=${A%.*}; T=${t#total=}; }
	done < "$1"
	case "$T" in ''|*[!0-9]*) T= ;; esac
}

# mem_read: m, the memory "full" avg10 that counts (see whose): the box's
# (mbox) or what the guard's own groups have together, whichever is less; mtot,
# the microseconds stalled by the same rule, summed up from look to look; mcs,
# the uptime in centiseconds. mtot and mcs are empty when they cannot be read.
mem_read() {
	psi "$R/proc/pressure/memory"
	mbox=${A:-0} tbox=$T own= town=0
	for g in pt-work pt-hog pt-control; do
		psi "$CG/$g/memory.pressure"
		[ -n "$A" ] && own=$((${own:-0} + A)) town=$((town + ${T:-0}))
	done
	m=$mbox mtot= d=$((${tbox:-0} - lbox)) e=$((town - lown))
	if [ -n "$own" ]; then
		[ "$own" -lt "$m" ] && m=$own
		[ "$e" -lt "$d" ] && d=$e
	fi
	[ -n "$tbox" ] && both=$((both + d)) mtot=$both lbox=$tbox lown=$town
	up=
	read -r up _ 2>/dev/null < "$R/proc/uptime"
	mcs=
	case "$up" in [0-9]*.[0-9][0-9]) mcs=$((${up%.*} * 100 + 1${up#*.} - 100)) ;; esac
}

# spared <comm>: never moved, frozen or killed for memory: the control path,
# init, an interactive shell (the one the user would fix things from), and a
# display server and window manager: a headful browser draws on them, so
# slowing one stalls every tab and killing one takes the whole browser down,
# where the guard means to cost it one tab. Their memory follows the screen
# and the windows drawn on it, which the browser's own processes hold.
spared() {
	control_comm "$1" && return 0
	case "$1" in
	bash|zsh|fish|sh|dash|ksh|tcsh|login|su|sudo|tmux|tmux:*|screen|mosh-server|sshd-session|systemd*|init|dbus-daemon) return 0 ;;
	Xvfb|Xtigervnc|Xorg|openbox) return 0 ;;
	esac
	return 1
}

# protected <pid>: in a browser guest, the browser's own frame, never slowed,
# paused or killed (see weak): the Chromium browser process, the outermost
# chromium (its parent is the supervisor, where a renderer's or a utility's is
# another chromium; losing it loses the session), and the CDP proxy, a node the
# supervisor's loop runs by a shell (losing it drops every client). Both run as
# the browser's user, never root: the API's probes, a user's exec, a root
# chromedriver or a crash handler reparented to init are never protected. Read
# from /proc only: on a Dev browser the proxy was node, parent sh, uid 1000,
# the browser process chromium, parent the supervisor's sh, uid 1000, and a
# probe node, parent invm-agent, uid 0 (2026-12-03). The backstop: one that
# alone holds more than half of the guest's RAM is a leak, not the frame, and
# is an ordinary pick (slowed, paused, then killed; the supervisor starts it
# again), so a leaking proxy never stalls the box until the kernel's OOM kill.
protected() {
	[ -n "$BROWSER" ] || return 1
	pc=
	read -r pc 2>/dev/null < "$R/proc/$1/comm" || return 1
	case "$pc" in chromium*|chrome*|node) ;; *) return 1 ;; esac
	pu=0
	while read -r k v _; do [ "$k" = Uid: ] && pu=$v; done 2>/dev/null < "$R/proc/$1/status"
	[ "${pu:-0}" != 0 ] || return 1
	l=
	read -r l 2>/dev/null < "$R/proc/$1/stat" || return 1
	l=${l##*) }
	l=${l#* }
	pp=${l%% *}
	qc=
	read -r qc 2>/dev/null < "$R/proc/$pp/comm"
	case "$pc" in
	chromium*|chrome*) case "$qc" in chromium*|chrome*) return 1 ;; esac ;;
	node) case "$qc" in sh|dash|bash) ;; *) return 1 ;; esac ;;
	esac
	[ "$(held "$1")" -gt $(($(mem_total) / 2)) ] && return 1
	return 0
}

# rss <pid>: its resident bytes (statm's second field, 4 KiB pages).
rss() {
	r=0
	read -r _ r _ 2>/dev/null < "$R/proc/$1/statm" || r=0
	echo $((${r:-0} * 4096))
}

# pick_hog: "<pid> <comm> <rss> <growth/s>" of the work process growing
# fastest over 1 s, or the biggest when none grew by GROW_MIN, then
# "<pid> <comm> <rss>" of the biggest. "0" when none qualifies. GROW_MIN
# (2 MiB, more than a one-shot command such as sleep holds
# in all) keeps out a process merely paging itself in: under a full stall the
# processes that fill the box cannot grow, and a loop's fresh sleep, caught
# loading its libc, was the fastest grower. It was slowed, the stall went on,
# and a browser's capture hung 90 s with nothing killed (release gate
# browsers.large_screenshot, 2026-11-30 and 2026-12-02).
GROW_MIN=2097152
pick_hog() {
	best=0 bp= bc= big=0 gp= gc=
	while read -r p; do
		[ "$p" = 1 ] && continue
		eval "r0_$p=$(rss "$p")"
	done < "$CG/pt-work/cgroup.procs"
	nap
	while read -r p; do
		[ "$p" = 1 ] && continue
		c=
		read -r c 2>/dev/null < "$R/proc/$p/comm" || continue
		spared "$c" && continue
		r=$(rss "$p")
		eval "a=\${r0_$p:-$r}"
		d=$((r - a))
		[ "$d" -ge "$GROW_MIN" ] && [ "$d" -gt "$best" ] && { best=$d bp=$p bc=$c br=$r; }
		[ "$r" -gt "$big" ] && { big=$r gp=$p gc=$c; }
	done < "$CG/pt-work/cgroup.procs"
	if [ -n "$bp" ]; then echo "$bp $bc $br $best $gp $gc $big"
	elif [ -n "$gp" ]; then echo "$gp $gc $big 0 $gp $gc $big"
	else echo 0; fi
}

# hog_biggest: "<pid> <comm> <rss>" of the biggest process in pt-hog.
hog_biggest() {
	big=0 gp= gc=
	while read -r p; do
		c=
		read -r c 2>/dev/null < "$R/proc/$p/comm" || continue
		spared "$c" && continue
		r=$(rss "$p")
		[ "$r" -gt "$big" ] && { big=$r gp=$p gc=$c; }
	done < "$CG/pt-hog/cgroup.procs"
	echo "${gp:-0} ${gc:-?} $big"
}

# held <pid>: the bytes it holds, resident and swapped (statm's resident
# when status has neither).
held() {
	hv=0 hs=0
	while read -r k v _; do
		case "$k" in VmRSS:) hv=$v ;; VmSwap:) hs=$v ;; esac
	done 2>/dev/null < "$R/proc/$1/status"
	if [ "$hv" = 0 ] && [ "$hs" = 0 ]; then rss "$1"; else echo $(((hv + hs) * 1024)); fi
}

# in_tree <pid> <root>: the process is <root> or was started under it.
in_tree() {
	it=$1 n=0
	while [ "$n" -lt 64 ]; do
		[ "$it" = "$2" ] && return 0
		[ "$it" -gt 1 ] 2>/dev/null || return 1
		l=
		read -r l 2>/dev/null < "$R/proc/$it/stat" || return 1
		l=${l##*) }
		l=${l#* }
		it=${l%% *}
		n=$((n + 1))
	done
	return 1
}

# marked_under <pid>: "<pid> <comm> <bytes>" of the process in its tree that
# is marked to go first (oom_score_adj over 0) and holds more than HOG_HIGH,
# the one the kernel ranks highest (oom_score); "0" when there is none, or
# when the marked processes of the tree together hold less than the pid
# itself: then it is the hog, not its tabs.
marked_under() {
	mb=-1 mp= mc= mh=0 msum=0
	while read -r p; do
		ma=
		read -r ma 2>/dev/null < "$R/proc/$p/oom_score_adj" || continue
		[ "${ma:-0}" -gt 0 ] 2>/dev/null || continue
		c=
		read -r c 2>/dev/null < "$R/proc/$p/comm" || continue
		spared "$c" && continue
		in_tree "$p" "$1" || continue
		h=$(held "$p")
		[ "$h" -gt "$HOG_HIGH" ] || continue
		msum=$((msum + h))
		mx=0
		read -r mx 2>/dev/null < "$R/proc/$p/oom_score"
		[ "${mx:-0}" -gt "$mb" ] && { mb=${mx:-0} mp=$p mc=$c mh=$h; }
	done < "$CG/pt-work/cgroup.procs"
	if [ -n "$mp" ] && { [ "$mp" = "$1" ] || [ "$msum" -ge "$(held "$1")" ]; }; then echo "$mp $mc $mh"; else echo 0; fi
}

# program_root <pid>: "<pid> <comm>" of the outermost process of the pick's
# own program: up its parents while each is the same program (comm). For a
# browser's tab (renderer -> zygote -> browser, all "chromium") that is the
# browser process, so a tab picked is judged with every other tab of its
# browser; for anything else it is the pid itself.
program_root() {
	rp=$1 rc=
	read -r rc 2>/dev/null < "$R/proc/$1/comm"
	n=0
	while [ "$n" -lt 64 ]; do
		l=
		read -r l 2>/dev/null < "$R/proc/$rp/stat" || break
		l=${l##*) }
		l=${l#* }
		pp=${l%% *}
		[ "$pp" -gt 1 ] 2>/dev/null || break
		pc=
		read -r pc 2>/dev/null < "$R/proc/$pp/comm" || break
		[ "$pc" = "$rc" ] || break
		rp=$pp n=$((n + 1))
	done
	echo "$rp ${rc:-?}"
}

# marked_top <pid>: "<pid> <comm> <bytes>" of the process in its tree that is
# marked to go first and that the kernel ranks highest, among those holding
# more than HOG_HIGH when there are any, else among all; "0" when its tree has
# none. Unlike marked_under it never weighs the tabs against the pid: it
# serves a weak pick in a browser guest (see weak), where nothing is slowed,
# so a tab is the only thing the guard can take.
marked_top() {
	tb=-1 bp= bc= bh=0 ab=-1 ap= ac= ah=0
	while read -r p; do
		ma=
		read -r ma 2>/dev/null < "$R/proc/$p/oom_score_adj" || continue
		[ "${ma:-0}" -gt 0 ] 2>/dev/null || continue
		c=
		read -r c 2>/dev/null < "$R/proc/$p/comm" || continue
		spared "$c" && continue
		in_tree "$p" "$1" || continue
		h=$(held "$p")
		mx=0
		read -r mx 2>/dev/null < "$R/proc/$p/oom_score"
		[ "${mx:-0}" -gt "$ab" ] && { ab=${mx:-0} ap=$p ac=$c ah=$h; }
		[ "$h" -gt "$HOG_HIGH" ] && [ "${mx:-0}" -gt "$tb" ] && { tb=${mx:-0} bp=$p bc=$c bh=$h; }
	done < "$CG/pt-work/cgroup.procs"
	if [ -n "$bp" ]; then echo "$bp $bc $bh"
	elif [ -n "$ap" ]; then echo "$ap $ac $ah"
	else echo 0; fi
}

# tab_of <pid> [<rule>]: "<pid> <comm> <bytes> <judged pid> <judged comm>" of
# the tab the rule (marked_under, else the one named) takes for this pick: the
# one in its tree, else the one its program's outermost process holds
# (program_root), with the process it was judged from; "0" when neither has
# one.
tab_of() {
	tr=${2:-marked_under} tp=$1 tc=
	read -r tc 2>/dev/null < "$R/proc/$1/comm"
	set -- $("$tr" "$tp")
	if [ "${1:-0}" -le 1 ]; then
		set -- $(program_root "$tp")
		[ "$1" != "$tp" ] || { echo 0; return 0; }
		tp=$1 tc=$2
		set -- $("$tr" "$tp")
	fi
	if [ "${1:-0}" -gt 1 ]; then echo "$1 $2 $3 $tp ${tc:-?}"; else echo 0; fi
}

# hog_alive: a process is still in pt-hog.
hog_alive() {
	while read -r p; do
		[ -r "$R/proc/$p/comm" ] && return 0
	done < "$CG/pt-hog/cgroup.procs"
	return 1
}

# hog_release: pt-hog thawed, its ceiling lifted, its processes back in pt-work.
hog_release() {
	echo 0 > "$CG/pt-hog/cgroup.freeze" 2>/dev/null
	echo max > "$CG/pt-hog/memory.high" 2>/dev/null
	while read -r p; do
		echo "$p" > "$CG/pt-work/cgroup.procs" 2>/dev/null
	done < "$CG/pt-hog/cgroup.procs"
}

# held_v <pid>: held's bytes in H, without a subshell (group_pick reads every
# work process).
held_v() {
	hv=0 hs=0
	while read -r k v _; do
		case "$k" in VmRSS:) hv=$v ;; VmSwap:) hs=$v ;; esac
	done 2>/dev/null < "$R/proc/$1/status"
	if [ "$hv" = 0 ] && [ "$hs" = 0 ]; then
		r=0
		read -r _ r _ 2>/dev/null < "$R/proc/$1/statm" || r=0
		H=$((${r:-0} * 4096))
	else
		H=$(((hv + hs) * 1024))
	fi
}

# pgid_of <pid>: its process group in PG ("" when unreadable).
pgid_of() {
	PG=
	l=
	read -r l 2>/dev/null < "$R/proc/$1/stat" || return 0
	set -- ${l##*) }
	case "${3:-}" in ''|0|1|*[!0-9]*) ;; *) PG=$3 ;; esac
}

# group_pick: "<pgid> <bytes> <count> <comm>" of the process group in pt-work
# whose processes together hold the most (resident and swapped). Only groups of
# two or more processes the guard may touch count, and never one with a process
# marked to go first (a browser's tabs: the tab rule owns those). "0" when there
# is none. The comm is the first one seen, its first word.
group_pick() {
	gl= bp=0 bb=0 bn=0 bc=
	while read -r p; do
		[ "$p" = 1 ] && continue
		c=
		read -r c 2>/dev/null < "$R/proc/$p/comm" || continue
		spared "$c" && continue
		pgid_of "$p"
		[ -n "$PG" ] || continue
		ma=0
		read -r ma 2>/dev/null < "$R/proc/$p/oom_score_adj"
		held_v "$p"
		eval "s=\${gs_$PG:-}"
		if [ -z "$s" ]; then
			gl="$gl $PG" s=0 c=${c%% *}
			eval "gn_$PG=0 gm_$PG=0 gc_$PG=\$c"
		fi
		eval "gs_$PG=\$((s + H)) gn_$PG=\$((gn_$PG + 1))"
		[ "${ma:-0}" -gt 0 ] 2>/dev/null && eval "gm_$PG=1"
	done < "$CG/pt-work/cgroup.procs"
	for g in $gl; do
		eval "s=\$gs_$g n=\$gn_$g mk=\$gm_$g c=\$gc_$g"
		[ "$n" -ge 2 ] && [ "$mk" = 0 ] && [ "$s" -gt "$bb" ] && { bp=$g bb=$s bn=$n bc=$c; }
		unset "gs_$g" "gn_$g" "gm_$g" "gc_$g"
	done
	if [ "$bp" != 0 ]; then echo "$bp $bb $bn $bc"; else echo 0; fi
}

# group_procs <pgid>: the processes of that group the guard may touch, in pt-work
# or pt-hog, one per line, each once (a move between the two can be read in both).
group_procs() {
	seen=" "
	for f in "$CG/pt-work/cgroup.procs" "$CG/pt-hog/cgroup.procs"; do
		while read -r p; do
			[ "$p" = 1 ] && continue
			case "$seen" in *" $p "*) continue ;; esac
			seen="$seen$p "
			c=
			read -r c 2>/dev/null < "$R/proc/$p/comm" || continue
			spared "$c" && continue
			protected "$p" && continue
			pgid_of "$p"
			[ "$PG" = "$1" ] && echo "$p"
		done < "$f"
	done
}

# killp <signal> <pid>: on a fake root (tests) only noted, never sent, and a
# killed process's /proc entry removed, as the kernel's would be.
killp() {
	if [ -n "$R" ]; then
		echo "$1 $2" >> "$G/killed"
		[ "$1" = KILL ] && rm -rf "$R/proc/$2"
	else
		kill "-$1" "$2" 2>/dev/null
	fi
}

gb() { echo "$(($1 / 1000000000)).$((($1 / 100000000) % 10)) GB"; }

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

# disk_sample: "<busy %> <bytes/s>" since the last call: the share of the
# time the busiest virtio disk had I/O in flight (io_ticks, the 10th field of
# /sys/block/vdX/stat, in ms), and what pt-work wrote to the virtio disks per
# second (its io.stat wbytes; a FUSE or network mount is no block device and
# never appears there). The last sample is kept in $G/disk.last (the tmpfs),
# so a replaced guard carries on. "0 0" on the first call and when no time
# passed.
disk_sample() {
	t=$(now_cs) best=0 rate=0 new=
	if [ -r "$G/disk.last" ]; then
		while read -r n0 io0 t0; do
			case "$n0" in vd*|work) eval "pio_$n0=\$io0 pt_$n0=\$t0" ;; esac
		done < "$G/disk.last"
	fi
	mms=
	for d in "$R"/sys/block/vd*; do
		[ -r "$d/stat" ] || continue
		io=
		read -r _ _ _ _ _ _ _ _ _ io _ < "$d/stat" 2>/dev/null
		[ -n "$io" ] || continue
		mm=
		[ -r "$d/dev" ] && read -r mm < "$d/dev"
		mms="$mms $mm "
		n=${d##*/}
		new="$new$n $io $t
"
		eval "a=\${pio_$n:-} b=\${pt_$n:-}"
		[ -n "$a" ] && [ -n "$b" ] || continue
		el=$(((t - b) * 10))
		[ "$el" -gt 0 ] || continue
		pc=$(((io - a) * 100 / el))
		[ "$pc" -gt 100 ] && pc=100
		[ "$pc" -gt "$best" ] && best=$pc
	done
	wb=0
	if [ -r "$CG/pt-work/io.stat" ]; then
		while read -r mm kv; do
			case "$mms" in *" $mm "*) ;; *) continue ;; esac
			for x in $kv; do
				case "$x" in wbytes=*) wb=$((wb + ${x#wbytes=})) ;; esac
			done
		done < "$CG/pt-work/io.stat"
	fi
	new="${new}work $wb $t
"
	if [ -n "${pio_work:-}" ] && [ -n "${pt_work:-}" ] && [ "$t" -gt "$pt_work" ] && [ "$wb" -ge "$pio_work" ]; then
		rate=$(((wb - pio_work) * 100 / (t - pt_work)))
	fi
	printf '%s' "$new" > "$G/disk.last" 2>/dev/null
	echo "$best $rate"
}

# remote_mounts: RM_IDS (" id id ") and RM_PATHS (mount points) of every FUSE
# and network file system mounted now (a shared volume is fuse.nodefs).
remote_mounts() {
	RM_IDS=" " RM_PATHS=
	[ -r "$R/proc/self/mountinfo" ] || return 0
	while read -r id _ _ _ mp rest; do
		ty=${rest#* - }
		ty=${ty%% *}
		case "$ty" in
		fuse|fuse.*|fuseblk|nfs|nfs4|cifs|smb3|9p|virtiofs|ceph|glusterfs|lustre|afs|ncpfs)
			RM_IDS="$RM_IDS$id " RM_PATHS="$RM_PATHS $mp" ;;
		esac
	done < "$R/proc/self/mountinfo"
}

# uses_remote <pid>: it has a file of a FUSE or network mount open (fdinfo's
# mnt_id) or mapped (maps). Its I/O may be the mount's, never the disk's: it is
# never named, slowed for or stopped by the disk guard.
uses_remote() {
	[ -n "$RM_PATHS" ] || return 1
	for f in "$R/proc/$1/fdinfo/"*; do
		[ -r "$f" ] || continue
		while read -r k v _; do
			[ "$k" = mnt_id: ] || continue
			case "$RM_IDS" in *" $v "*) return 0 ;; esac
			break
		done < "$f" 2>/dev/null
	done
	[ -r "$R/proc/$1/maps" ] || return 1
	while read -r _ _ _ _ _ path; do
		case "$path" in /*) ;; *) continue ;; esac
		for mp in $RM_PATHS; do
			case "$path" in "$mp"|"$mp"/*) return 0 ;; esac
		done
	done < "$R/proc/$1/maps" 2>/dev/null
	return 1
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

# top_writer: "<pid> <comm> <bytes/s>" of pt-work's busiest writer over 1 s,
# "0 ? 0" when none writes at WRITER_MIN_BPS or more. Only a process writing
# now counts: one stalled in the kernel or done long ago is not the cause (a
# reader of a stalled shared volume, 0 MB/s, was stopped as the one that had
# written most, 2026-11-20). One that has a FUSE or network mount's file open
# or mapped never counts (uses_remote).
top_writer() {
	remote_mounts
	while read -r p; do
		w=0
		while read -r k v; do [ "$k" = write_bytes: ] && w=$v; done < "$R/proc/$p/io" 2>/dev/null
		eval "w0_$p=$w"
	done < "$CG/pt-work/cgroup.procs"
	nap
	best=0 bp= bc=
	while read -r p; do
		[ "$p" = 1 ] && continue
		w=0
		while read -r k v; do [ "$k" = write_bytes: ] && w=$v; done < "$R/proc/$p/io" 2>/dev/null
		eval "a=\${w0_$p:-$w}; unset w0_$p"
		d=$((w - a))
		[ "$d" -ge "$WRITER_MIN_BPS" ] && [ "$d" -gt "$best" ] || continue
		uses_remote "$p" && continue
		c=
		read -r c 2>/dev/null < "$R/proc/$p/comm"
		best=$d bp=$p bc=${c:-?}
	done < "$CG/pt-work/cgroup.procs"
	echo "${bp:-0} ${bc:-?} $best"
}

mb() { echo "$(($1 / 1000000)) MB/s"; }

setup || { echo "pt-guard: no cgroup v2 here; nothing to do" >&2; exit 0; }
echo $$ > "$G/guard.pid"
# A guard replaced while it held a hog (a new version) leaves none behind.
hog_release
disk_sample > /dev/null
on=0 off=0 hot=0 capped= tick=0 ceil=0 hold=0 cur=0
mon=0 moff=0 mt=0 mstate= hog= hogpg= lasthog= again= shed= BROWSER=
lbox=0 lown=0 both=0
TH=$((DISK_BPS * THROTTLE_PCT / 100))
while :; do
	move_from "$CG"
	move_from "$CG/pt-control"
	[ $((tick % 10)) = 0 ] && { guest_kind; control_from_work; follow_min; work_high; }
	tick=$((tick + 1))
	# Memory first: a box short of memory also looks stalled on its disk (the
	# evicted binaries are read back), and the cure is memory, not slower
	# writes.
	mem_read
	if [ -n "$shed" ] && [ -n "$mtot" ] && [ -n "$mcs" ]; then
		# The first MEM_ON_SECS after a tab was killed: avg10 still holds the
		# stall from before it (it decays over ~10 s), so the window is judged
		# by the counter instead: it fires when every task stalled MEM_ON % of
		# it. Then the trigger is avg10's again, from zero.
		shed="$shed $mtot:$mcs"
		set -- $shed
		mon=0
		if [ "$#" -gt "$((MEM_ON_SECS + 1))" ]; then
			o=$2
			[ "$mcs" -gt "${o#*:}" ] && [ $(((mtot - ${o%:*}) / ((mcs - ${o#*:}) * 100))) -ge "$MEM_ON" ] && mon=$MEM_ON_SECS
			shed=
		fi
		[ "$m" -lt "$MEM_OFF" ] && moff=$((moff + 1)) || moff=0
	elif [ "$m" -ge "$MEM_ON" ]; then mon=$((mon + 1)) moff=0; else mon=0; [ "$m" -lt "$MEM_OFF" ] && moff=$((moff + 1)) || moff=0; fi
	[ "$moff" -ge "$MEM_OFF_SECS" ] && again=
	if [ -z "$mstate" ] && [ "$mon" -ge "$MEM_ON_SECS" ]; then
		set -- $(pick_hog)
		pk="$*" bg=${5:-0}
		# WEAK (see weak above): in a browser guest, the browser's own frame
		# (protected), however big or fast; after a hog went with the pressure
		# still on, any pick not growing as a hog does (64 MiB in a second);
		# and one that holds no more than pt-hog's ceiling and grows slower,
		# which the ceiling would not hold back (a status probe paging itself
		# in).
		weak=
		if [ "${pk%% *}" -gt 1 ] && protected "${pk%% *}"; then weak=protected
		elif [ "${4:-0}" -lt 67108864 ]; then
			if [ -n "$again" ]; then weak=again
			elif [ "${3:-0}" -le "$HOG_HIGH" ]; then weak=small; fi
		fi
		tab=0 gpg=
		set -- 0
		# A tab picked (a new one paging itself in, or one not yet marked,
		# while the heavy ones sit stalled) is judged with its whole browser:
		# the browser's heaviest tab goes, as when the browser process is the
		# pick, not the small one slowed for a minute while the heavy ones
		# hold the stall.
		[ "${pk%% *}" -gt 1 ] && set -- $(tab_of "${pk%% *}")
		# A browser guest's weak pick with no tab of its own: the biggest
		# process is judged instead, failing that its top tab goes however
		# small, and failing that the tab the kernel ranks highest (the
		# biggest may be the protected proxy, whose tree holds none).
		if [ "${1:-0}" -le 1 ] && [ -n "$weak" ] && [ -n "$BROWSER" ] && [ "$bg" -gt 1 ]; then
			[ "$bg" != "${pk%% *}" ] && set -- $(tab_of "$bg")
			[ "${1:-0}" -le 1 ] && set -- $(tab_of "$bg" marked_top)
			if [ "${1:-0}" -le 1 ]; then
				set -- $(marked_top 1)
				[ "${1:-0}" -gt 1 ] && set -- "$1" "$2" "$3" "$1" "$2"
			fi
		fi
		if [ "${1:-0}" -gt 1 ]; then
			killp KILL "$1"
			if [ "$1" = "$4" ]; then
				tell "the box is short of memory (stalled ${m}% for ${mon}s); stopped $2 (pid $1, $(gb "$3")), which its program marks as the first to give up memory. Nothing else was stopped."
			else
				tell "the box is short of memory (stalled ${m}% for ${mon}s); stopped $2 (pid $1, $(gb "$3")), a part of $5 (pid $4) its program marks as the first to give up memory. Nothing else was stopped."
			fi
			# The window starts now, after the kill (a leading word, so the
			# count is samples + 1).
			tab=1 mon=0 shed=w
			mem_read
			[ -n "$mtot" ] && [ -n "$mcs" ] && shed="w $mtot:$mcs"
		fi
		set -- $pk
		# After a hog went, nothing else is slowed for a pressure the guard
		# cannot reach, not even a group (as before). A small or protected
		# pick is still weighed against its group below (40 CLIs of 50 MiB
		# each fill a box with every one of them small), and is only never
		# slowed itself.
		[ "$weak" = again ] && set -- 0
		if [ "$tab" = 0 ] && [ "${1:-0}" -gt 1 ]; then
			# GROUP: many middling processes of one command (a script that
			# started 40 CLIs in the background, prod 2026-11-28) fill the box
			# together, and no one of them is the hog: slowing or killing one at
			# a time never ends the stall. When a process group holds at least
			# twice what the pick does, the whole group is the hog.
			pk="$*"
			held_v "$1"
			set -- $(group_pick)
			if [ "${1:-0}" -gt 1 ] && [ "${2:-0}" -ge $((H * 2)) ]; then
				gpg=$1 gbytes=$2 gn=$3 gcomm=$4
				set -- $pk
			else
				gpg=
				set -- $pk
			fi
		fi
		if [ "$tab" = 0 ] && [ -n "$gpg" ] && [ "pg:$gpg" = "$lasthog" ]; then
			# The same group again, after a pause and a release: its processes
			# are still working (paused, the stall was gone; thawed, it is back),
			# so pausing it once more only repeats the cycle. It is stopped.
			kn=0 kbytes=0
			for p in $(group_procs "$gpg"); do
				held_v "$p"
				killp KILL "$p"
				kn=$((kn + 1)) kbytes=$((kbytes + H))
			done
			tell "the box is short of memory again (stalled ${m}%); stopped the $kn processes of $gcomm's group (pgid $gpg, $(gb "$kbytes")), which filled it again after a pause. Nothing else was stopped."
			lasthog= mon=0 again=1
		elif [ "$tab" = 0 ] && [ -n "$gpg" ]; then
			echo "$HOG_HIGH" > "$CG/pt-hog/memory.high" 2>/dev/null
			for p in $(group_procs "$gpg"); do
				echo "$p" > "$CG/pt-hog/cgroup.procs" 2>/dev/null
			done
			hog="the $gn processes of $gcomm's group (pgid $gpg)"
			hogpg=$gpg
			mstate=throttled mt=0
			tell "the box is short of memory (stalled ${m}% for ${mon}s); slowed $hog, which hold $(gb "$gbytes") together, so the shell and agent stay responsive."
			lasthog=pg:$gpg
		elif [ "$tab" = 0 ] && [ -z "$weak" ] && [ "${1:-0}" -gt 1 ]; then
			echo "$HOG_HIGH" > "$CG/pt-hog/memory.high" 2>/dev/null
			echo "$1" > "$CG/pt-hog/cgroup.procs" 2>/dev/null
			hog="$2 (pid $1)"
			hogpg=
			mstate=throttled mt=0
			if [ "$1" = "$lasthog" ]; then
				# Released once already and at it again: paused at once.
				echo 1 > "$CG/pt-hog/cgroup.freeze" 2>/dev/null
				mstate=frozen
				tell "the box is short of memory again (stalled ${m}%); paused $hog, which holds $(gb "$3"), as before. It resumes once memory frees up."
			else
				grew=
				[ "${4:-0}" -ge 67108864 ] && grew=" and grew $(gb "$4") in the last second"
				tell "the box is short of memory (stalled ${m}% for ${mon}s); slowed $hog, which holds $(gb "$3")$grew, so the shell and agent stay responsive."
			fi
			lasthog=$1
		fi
	elif [ -n "$mstate" ] && [ "$moff" -ge "$MEM_OFF_SECS" ]; then
		hog_release
		say "memory is back (stalled under ${MEM_OFF}% for ${MEM_OFF_SECS}s); $hog runs at full speed again."
		mstate= mt=0 hog= hogpg=
	elif [ -n "$mstate" ] && ! hog_alive; then
		# The hog is gone (it exited, or was killed) and the pressure is not:
		# start over, under the full trigger, instead of pausing an empty group.
		echo 0 > "$CG/pt-hog/cgroup.freeze" 2>/dev/null
		echo max > "$CG/pt-hog/memory.high" 2>/dev/null
		mstate= mt=0 hog= hogpg= mon=0 again=1
	elif [ -n "$mstate" ] && [ "$m" -ge "$MEM_ON" ]; then
		mt=$((mt + 1))
		if [ "$mstate" = throttled ] && [ "$mt" -ge "$MEM_FREEZE_SECS" ]; then
			# Still growing elsewhere in the work: that one is a hog too.
			set -- $(pick_hog)
			# (64 MiB in a second: a reader filling page cache is not one.)
			if [ "${1:-0}" -gt 1 ] && [ "${4:-0}" -ge 67108864 ] && ! protected "$1"; then
				echo "$1" > "$CG/pt-hog/cgroup.procs" 2>/dev/null
				hog="$hog and $2 (pid $1)"
			fi
			echo 1 > "$CG/pt-hog/cgroup.freeze" 2>/dev/null
			mstate=frozen mt=0
			tell "the box is still short of memory (${m}%); paused $hog so the rest keeps running. It resumes once memory frees up."
		elif [ "$mstate" = frozen ] && [ "$MEM_KILL_SECS" -gt 0 ] && [ "$mt" -ge "$MEM_KILL_SECS" ]; then
			if [ -n "$hogpg" ]; then
				# The group was the hog: every process of it goes, never its shell.
				kn=0 kbytes=0
				for p in $(group_procs "$hogpg"); do
					held_v "$p"
					killp KILL "$p"
					kn=$((kn + 1)) kbytes=$((kbytes + H))
				done
				[ "$kn" -gt 0 ] && tell "the box stayed out of memory (${m}%) with $hog paused; stopped the $kn processes of $gcomm's group (pgid $hogpg, $(gb "$kbytes")) so the box stays usable. Nothing else was stopped."
			else
				set -- $(hog_biggest)
				if [ "${1:-0}" -gt 1 ]; then
					killp KILL "$1"
					tell "the box stayed out of memory (${m}%) with $hog paused; stopped $2 (pid $1, $(gb "$3")) so the box stays usable. Nothing else was stopped."
				fi
			fi
			echo 0 > "$CG/pt-hog/cgroup.freeze" 2>/dev/null
			mstate=throttled mt=0
		fi
	fi
	f=$(io_full)
	set -- $(disk_sample)
	b=${1:-0} wr=${2:-0}
	# The stall counts only while the guest's own disks are busy, or, once
	# capped, while the work's writes to them run into the cap (the disks are
	# then idle part of the time because of the cap itself: 30% busy under a
	# 160 MB/s cap on the rig, 2026-11-20). PSI also counts the wait on FUSE
	# and network mounts (a shared volume), which no cap on the disks relieves.
	s=$f
	if [ "$b" -lt "$BUSY_ON" ]; then
		[ -n "$capped" ] && [ $((wr * 4)) -ge $((cur * 3)) ] || s=0
	fi
	# Under memory pressure, whoever's, the disk is busy reading evicted pages
	# back: not the writers' doing, so the writes are not slowed for it.
	if [ "$s" -ge "$FULL_ON" ] && [ "$mbox" -lt "$MEM_ON" ]; then on=$((on + 1)) off=0; else on=0 off=$((off + 1)); fi
	[ "$hold" -gt 0 ] && hold=$((hold - 1))
	if [ -z "$capped" ] && [ "$on" -ge "$ON_SECS" ] && [ "$hold" = 0 ]; then
		set -- $(top_writer)
		if [ "${1:-0}" -gt 1 ]; then
			cap "$TH"
			capped=1 hot=0 ceil=0 cur=$TH
			say "the disk is saturated (I/O stalled ${f}% for ${on}s, disk busy ${b}%); slowed writes of the box's work to $(mb "$TH") so its shell and agent stay responsive. Top writer: $2 (pid $1) at $(mb "$3")."
		else
			# Nobody in the work is writing to the disk: not theirs to fix.
			on=0
		fi
	elif [ -n "$capped" ] && [ "$off" -ge "$OFF_SECS" ]; then
		cap max
		capped=
		say "the disk caught up (not stalled on it for ${OFF_SECS}s); writes run at full speed again."
	fi
	# The ceiling: a cap that leaves the guest stalled is part of the stall.
	if [ -n "$capped" ]; then
		if [ "$s" -ge "$PSI_CEIL" ]; then ceil=$((ceil + 1)); else ceil=0; fi
		if [ "$ceil" -ge "$CEIL_SECS" ]; then
			cur=$((cur + cur / 4))
			if [ "$cur" -ge "$DISK_BPS" ]; then
				cap max
				capped= hold=$HOLD_SECS
				say "the box stayed stalled on its disk (${f}%) for ${CEIL_SECS}s with its writes slowed, so slowing them was not helping: writes run at full speed again (not slowed again for ${HOLD_SECS}s)."
			else
				cap "$cur"
				say "the box stayed stalled on its disk (${f}%) for ${CEIL_SECS}s with its writes slowed: raised their limit to $(mb "$cur")."
			fi
			ceil=0
		fi
	fi
	if [ -n "$capped" ] && [ "$KILL_SECS" -gt 0 ]; then
		if [ "$s" -ge "$KILL_PCT" ] && [ "$mbox" -lt "$MEM_ON" ]; then hot=$((hot + 1)); else hot=0; fi
		if [ "$hot" -ge "$KILL_SECS" ]; then
			set -- $(top_writer)
			if [ "${1:-0}" -gt 1 ]; then
				say "the box stayed stalled on its disk (${f}%, disk busy ${b}%) for ${hot}s even slowed down; stopping its top writer $2 (pid $1, $(mb "$3")) so the box stays usable."
				killp TERM "$1"
				[ -z "$R" ] && ( for _ in 1 2 3 4 5 6 7 8 9 10; do nap; done; kill -KILL "$1" 2>/dev/null ) &
			fi
			hot=0
		fi
	fi
	[ -n "$ONCE" ] && exit 0
	[ -n "$TICKS" ] && [ "$tick" -ge "$TICKS" ] && exit 0
	nap
done
