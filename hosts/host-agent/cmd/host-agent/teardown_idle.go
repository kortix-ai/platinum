package main

import (
	"log"
	"os"
	"path/filepath"
	"strings"
	"sync"
)

// A DYING VM YIELDS ITS CPU (PT_TEARDOWN_IDLE_WEIGHT=1, host.env; off by default).
//
// teardownVM kills the VM's hypervisor and waits for it. The kernel's teardown of
// that process (unmapping the guest's memory, destroying its KVM state) runs in
// the VM's own cgroup scope and took 124-270 ms of CPU per VM on prod; the
// restore-storm profile (2026-12-15, us-node1) put the VMM's teardown at ~144 ms
// of the ~770 ms each VM costs in a c100. In a burst the first sandboxes are
// deleted while the rest are still restoring, and both hosts are 95-99% busy, so
// that teardown takes CPU from the restores the burst's tail is waiting for.
//
// With the flag the scope drops to cpu.weight 1 (cgroup v2's least) just before
// the kill: an idle host gives the teardown all the CPU it wants, a saturated one
// lets every live VM go first. An exec-priority boost the VM still holds ends
// first (its put-back must not overwrite this). Nothing else changes: the same
// kill, the same wait, the same order of what follows it.
const envTeardownIdleWeight = "PT_TEARDOWN_IDLE_WEIGHT"

// teardownIdleWeight is the cpu.weight a dying VM's scope gets.
const teardownIdleWeight = 1

// teardownIdleWeightOn reports PT_TEARDOWN_IDLE_WEIGHT=1, read at each teardown.
func teardownIdleWeightOn() bool { return strings.TrimSpace(os.Getenv(envTeardownIdleWeight)) == "1" }

var teardownIdleWarned sync.Once

// lowerScopeForTeardown ends the VM's exec-priority window and drops its scope
// to teardownIdleWeight. Best effort: a VM outside a pt-vms.slice scope, or a
// scope already gone, is left as it is. A var for tests.
var lowerScopeForTeardown = func(sandboxID string, pid int) {
	if pid <= 0 {
		return
	}
	endExecPriority(sandboxID, "teardown")
	path := vmScopeCgroupPath(headroomProcRoot, pid)
	if path == "" {
		return
	}
	if err := writeCPUWeight(filepath.Join(cgroupFSRoot, path), teardownIdleWeight); err != nil {
		teardownIdleWarned.Do(func() {
			log.Printf("[host-agent] WARN teardown idle weight: %s %s: %v (further failures not logged)", sandboxID, path, err)
		})
	}
}
