package main

// The agent's control path under a write storm (prod 2026-11-04 19:06, main2:
// a burst stalled the guest's disk and the agent's exec stalled with it).
//
//   - Its own pages stay in memory: mlockall(MCL_CURRENT) at start, so the
//     code that answers the host never has to be read back from a disk that
//     is stalled. Only the mappings present at start (the binary, the runtime);
//     later heap stays unlocked so the runtime can still give memory back.
//   - What it starts for the user is not control: an exec's, a process's and
//     a terminal's child is moved into the pt-work cgroup the host's guard
//     sets up (host-agent pt-guard.sh) the moment it starts, so its I/O and
//     memory are accounted, and slowed, there and never in the agent's group.
//     The guard's sweep catches anything forked before the move.

import (
	"log"
	"os"
	"strconv"

	"golang.org/x/sys/unix"
)

const ptWorkProcs = "/sys/fs/cgroup/pt-work/cgroup.procs"

// lockAgentMemory locks the agent's current mappings. Best-effort.
func lockAgentMemory() {
	if err := unix.Mlockall(unix.MCL_CURRENT); err != nil {
		log.Printf("[invm-agent] mlockall: %v (the agent's pages stay evictable)", err)
	}
}

// toWorkCgroup moves pid into pt-work when the guard made it. Best-effort.
func toWorkCgroup(pid int) {
	if pid <= 0 {
		return
	}
	f, err := os.OpenFile(ptWorkProcs, os.O_WRONLY, 0)
	if err != nil {
		return
	}
	_, _ = f.WriteString(strconv.Itoa(pid))
	_ = f.Close()
}
