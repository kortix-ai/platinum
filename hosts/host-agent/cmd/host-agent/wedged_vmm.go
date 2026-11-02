package main

import (
	"os"
	"sort"
	"strconv"
	"sync"
	"time"
)

// A WEDGED VMM is a cloud-hypervisor that survived SIGKILL: on prod 6.8.0-88 the
// UFFD release races KVM's async page-fault worker and the process can never
// finish exit_mm (research_notes/autoeng-loop/zombie-vms.md). #1603 stopped the
// agent from waiting on it forever and holds its guest IP, tap and disk. What it
// could not do is tell the control plane: the box stayed pinned to this host, and
// every /start of it here failed or hung (prod 2026-10-16: 38 starts in 24 h hit
// the 5-min timeout, ~12.7k user-s, all on two such boxes).
//
// This registry is that report. Every survivor path feeds it through
// holdGuestIPForSurvivingCH; each heartbeat carries the sandbox ids whose
// survivor pids are still alive, and drops an entry once all its pids are gone
// (a reboot, or a kernel that eventually lets go). The CP relocates such a box on
// its next /start, or answers host_wedged_for_sandbox instead of hanging.

type wedgedVMM struct {
	pids  []int
	since time.Time
	where string
}

var wedgedVMMs sync.Map // sandbox id -> wedgedVMM

// wedgedReportCap bounds the heartbeat field; a host with more wedged VMMs than
// this needs a reboot, not a longer list.
const wedgedReportCap = 200

// pidAlive reports whether /proc/<pid> exists. A stat of the directory touches no
// mm: reading a wedged VMM's cmdline or maps blocks forever behind its mmap lock
// (ps and pgrep hang exactly there), a stat does not.
var pidAlive = func(pid int) bool {
	_, err := os.Stat("/proc/" + strconv.Itoa(pid))
	return err == nil
}

func noteWedgedVMM(sandboxID string, pids []int, where string) {
	if sandboxID == "" || len(pids) == 0 {
		return
	}
	cp := append([]int(nil), pids...)
	if prev, ok := wedgedVMMs.Load(sandboxID); ok {
		w := prev.(wedgedVMM)
		for _, p := range w.pids {
			if !containsPid(cp, p) {
				cp = append(cp, p)
			}
		}
		wedgedVMMs.Store(sandboxID, wedgedVMM{pids: cp, since: w.since, where: where})
		return
	}
	wedgedVMMs.Store(sandboxID, wedgedVMM{pids: cp, since: time.Now(), where: where})
}

// wedgedSandboxIDs returns the sorted sandbox ids that still have a live survivor,
// pruning entries whose pids have all exited. Sent on every heartbeat (empty
// included), so the CP can clear a box the moment its VMM is finally gone.
func wedgedSandboxIDs() []string {
	ids := []string{}
	wedgedVMMs.Range(func(k, v any) bool {
		id, w := k.(string), v.(wedgedVMM)
		alive := false
		for _, p := range w.pids {
			if pidAlive(p) {
				alive = true
				break
			}
		}
		if !alive {
			wedgedVMMs.Delete(id)
			return true
		}
		ids = append(ids, id)
		return true
	})
	sort.Strings(ids)
	if len(ids) > wedgedReportCap {
		ids = ids[:wedgedReportCap]
	}
	return ids
}
