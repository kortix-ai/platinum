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
// killCHAndWait signals the VM's hypervisor and waits for it. The kernel's
// teardown of that process (unmapping the guest's memory, destroying its KVM
// state) runs in the VM's own cgroup scope and took 124-270 ms of CPU per VM on
// prod; the restore-storm profile (2026-12-15, us-node1) put the VMM's teardown
// at ~144 ms of the ~770 ms each VM costs in a c100. In a burst the first
// sandboxes are deleted while the rest are still restoring and both hosts are
// 95-99% busy, so that teardown takes CPU from the restores the burst's tail is
// waiting for.
//
// With the flag the scope drops to teardownIdleWeight just before the SIGTERM:
// after killCHAndWait's prefault gate (an ondemand restore still prefaulting is
// paused and waited for first, by threads of this same scope, so that wait runs
// at the scope's own weight), and only for chTermGrace: a hypervisor that has
// not exited by then gets its weight back before the SIGKILL, so a starved exit
// can never stretch into the reap timeout and read as a wedged survivor. An
// exec-priority boost the VM still holds is ended before (teardownVM), so its
// put-back cannot overwrite the drop. Same signals, same waits, same order.
const envTeardownIdleWeight = "PT_TEARDOWN_IDLE_WEIGHT"

// teardownIdleWeight is the cpu.weight a dying VM's scope gets: a fifth of one
// idle vCPU's 100, so a saturated host still gives a teardown a share of a CPU.
const teardownIdleWeight = 20

// teardownIdleWeightOn reports PT_TEARDOWN_IDLE_WEIGHT=1, read at each teardown.
func teardownIdleWeightOn() bool { return strings.TrimSpace(os.Getenv(envTeardownIdleWeight)) == "1" }

var teardownIdleWarned sync.Once

// teardownYield drops the scope of the hypervisor pid to teardownIdleWeight and
// answers how to put its weight back. A no-op without the flag, for a pid
// outside a pt-vm-*.scope of pt-vms.slice, or when the weight cannot be read or
// written. A var for tests.
var teardownYield = func(pid int) (putBack func()) {
	noop := func() {}
	if !teardownIdleWeightOn() || pid <= 0 {
		return noop
	}
	path := vmScopeCgroupPath(headroomProcRoot, pid)
	if path == "" {
		return noop
	}
	dir := filepath.Join(cgroupFSRoot, path)
	orig, err := readCPUWeight(dir)
	if err != nil || orig <= teardownIdleWeight {
		return noop
	}
	if err := writeCPUWeight(dir, teardownIdleWeight); err != nil {
		teardownIdleWarned.Do(func() {
			log.Printf("[host-agent] WARN teardown idle weight: pid %d %s: %v (further failures not logged)", pid, path, err)
		})
		return noop
	}
	return func() { _ = writeCPUWeight(dir, orig) } // the scope may be gone by then
}
