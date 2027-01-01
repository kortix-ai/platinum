package main

// Reap build processes orphaned by an agent restart.
//
// THE LEAK (measured on prod .119, 2026-07-29):
//
//	PID 276469  ppid=1  age=535927s  started Thu Jul 23 11:33:15
//
// A `podman build` running for 6.2 DAYS, reparented to init. There were 32
// host-agent restarts in the preceding 8 days.
//
// buildActiveCeiling (45m) and buildWallCeiling (90m) are enforced by a
// goroutine INSIDE the agent process. When systemd restarts the agent — a
// deploy, a roll, a crash — that supervisor dies, but the podman child it
// spawned keeps running and is reparented to PID 1. Nothing then owns it: no
// ceiling applies, no /build-logs are posted, and it holds a build slot plus
// whatever CPU and disk it was using, indefinitely.
//
// The same restart strands the CP-side row: the template stays state='building'
// with build_last_heartbeat_at frozen at the moment the supervisor died. The
// stall detector skips it (it requires a FRESH heartbeat — it looks for a wedged
// child under a live supervisor) and the host-loss reaper skips it (the host is
// alive). One event, two orphans.
//
// IDENTIFYING AN ORPHAN — both conditions, never one:
//
//	1. the process is inside pt-builds.slice — it is one of OUR builds, so a
//	   customer's microVM, a virtiofsd, or anything belonging to the system can
//	   never be selected no matter what else is true of it;
//	2. its ppid is 1 — nothing supervises it. A build the CURRENT agent started
//	   has ppid = the agent's pid, so a live build is structurally excluded
//	   rather than excluded by a timing guess.
//
// Deliberately NOT age-based. "Older than 90 minutes" would race a legitimately
// long build, and the ceilings already cover supervised ones. Reparenting is the
// exact signal that supervision was lost, so it is the thing to test.

import (
	"log"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
)

// A process as seen in /proc, reduced to what the decision needs.
type procInfo struct {
	pid    int
	ppid   int
	cgroup string
	cmd    string
	ageS   int
}

// orphanedBuildPids is the whole decision, kept pure so it can be tested
// without spawning processes or mutating /proc.
func orphanedBuildPids(ps []procInfo) []int {
	var out []int
	for _, p := range ps {
		if p.pid <= 1 {
			continue // never init, never a bogus row
		}
		if !strings.Contains(p.cgroup, "pt-builds.slice") {
			continue // not one of our builds — off limits
		}
		if p.ppid != 1 {
			continue // still supervised; the in-agent ceilings own it
		}
		out = append(out, p.pid)
	}
	return out
}

// scanProcs reads /proc for the fields orphanedBuildPids needs.
func scanProcs() ([]procInfo, error) {
	entries, err := os.ReadDir("/proc")
	if err != nil {
		return nil, err
	}
	clkTck := 100.0 // USER_HZ; constant on every kernel we run
	uptime := hostUptimeSeconds()
	var out []procInfo
	for _, e := range entries {
		pid, err := strconv.Atoi(e.Name())
		if err != nil {
			continue
		}
		cg, err := os.ReadFile(filepath.Join("/proc", e.Name(), "cgroup"))
		if err != nil {
			continue // exited between readdir and here
		}
		statRaw, err := os.ReadFile(filepath.Join("/proc", e.Name(), "stat"))
		if err != nil {
			continue
		}
		// comm can contain spaces and parentheses, so parse after the LAST ')'.
		s := string(statRaw)
		close := strings.LastIndex(s, ")")
		if close < 0 {
			continue
		}
		fields := strings.Fields(s[close+1:])
		if len(fields) < 20 {
			continue
		}
		ppid, _ := strconv.Atoi(fields[1])
		startTicks, _ := strconv.ParseFloat(fields[19], 64)
		age := 0
		if uptime > 0 {
			age = int(uptime - startTicks/clkTck)
		}
		// The name comes from stat's comm field, never from /proc/<pid>/cmdline:
		// this walks EVERY process on the host, and cmdline is read from the
		// target's memory under its mmap_lock, which a process wedged in its own
		// exit never releases (procread.go). cmd is only ever logged.
		comm := ""
		if open := strings.IndexByte(s, '('); open >= 0 && open < close {
			comm = s[open+1 : close]
		}
		out = append(out, procInfo{
			pid:    pid,
			ppid:   ppid,
			cgroup: string(cg),
			cmd:    comm,
			ageS:   age,
		})
	}
	return out, nil
}

func hostUptimeSeconds() float64 {
	b, err := os.ReadFile("/proc/uptime")
	if err != nil {
		return 0
	}
	f := strings.Fields(string(b))
	if len(f) == 0 {
		return 0
	}
	v, _ := strconv.ParseFloat(f[0], 64)
	return v
}

// reapOrphanedBuilds kills every build process left behind by a previous agent
// incarnation. Returns how many it killed.
//
// Called at startup — the restart IS the event that creates orphans — and
// periodically, so an orphan created by a crash between deploys cannot sit for
// days waiting for the next one.
func reapOrphanedBuilds(reason string) int {
	ps, err := scanProcs()
	if err != nil {
		log.Printf("[build-orphan] scan failed (%s): %v", reason, err)
		return 0
	}
	pids := spareRailpack(spareRootlessPause(orphanedBuildPids(ps), ps, rootlessPausePID()), ps)
	if len(pids) == 0 {
		return 0
	}
	byPid := map[int]procInfo{}
	for _, p := range ps {
		byPid[p.pid] = p
	}
	killed := 0
	for _, pid := range pids {
		p := byPid[pid]
		cmd := p.cmd
		if len(cmd) > 120 {
			cmd = cmd[:120]
		}
		log.Printf("[build-orphan] killing orphaned build pid=%d age=%ds (%s): %s", pid, p.ageS, reason, cmd)
		// The whole tree: podman spawns buildah/conmon children, and killing only
		// the parent would re-orphan them one level down.
		if err := syscall.Kill(-pid, syscall.SIGKILL); err != nil {
			if err := syscall.Kill(pid, syscall.SIGKILL); err != nil {
				log.Printf("[build-orphan] kill pid=%d failed: %v", pid, err)
				continue
			}
		}
		killed++
	}
	if killed > 0 {
		log.Printf("[build-orphan] reaped %d orphaned build process(es) (%s)", killed, reason)
	}
	return killed
}
