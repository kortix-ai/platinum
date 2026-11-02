package main

// Cloud Hypervisor's open-file limit.
//
// Prod 51.158.248.122, 2026-11-02 17:02 UTC: main2 (16 vCPU, 64 GB, three
// volume disks, live-resize headroom) stopped answering every host dial. Its CH
// had hit RLIMIT_NOFILE (soft 1024) and logged "vsock: unable to accept local
// connection: UnixAccept(TooManyOpenFiles)" in a loop. A host connect to
// vsock.sock then sat in the listen backlog until the 3 s CONNECT deadline, so
// guest sync, fsfreeze, net-keepalive and exec all failed. The disk stopped
// saving, and the guest itself ran on, unreachable, until it was stopped.
//
// Why 1024: the agent unit sets no LimitNOFILE, so the agent starts with
// systemd's default soft limit of 1024. Go raises its own soft limit at start
// but hands every child the original one, so CH (through systemd-run --scope,
// which keeps the caller's limits) got 1024. That has to cover every eventfd,
// io_uring and tap queue of every disk and NIC, the KVM vCPUs, and one fd for
// each live vsock connection. A big VM with heavy vsock use runs out.
//
// The unit now sets LimitNOFILE, so a CH launched by a new agent inherits a
// high limit. A CH that is already running keeps the limit it was born with,
// and a roll restarts the agent, not the VMs. So the agent also raises the
// limit of every CH it owns: at launch, and every chFDGuardInterval for an
// adopted or older one. It also reports a CH that is close to its limit before
// it stops accepting.

import (
	"fmt"
	"log"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"
)

// chNofileWant is the open-file limit every CH should run with: the agent
// unit's own LimitNOFILE.
const chNofileWant uint64 = 1 << 20

// chFDGuardInterval paces the guard. Leaking a few hundred descriptors takes
// minutes, so 30 s catches a CH long before it reaches the limit.
const chFDGuardInterval = 30 * time.Second

// chFDPressurePct is the share of its soft limit at which a CH is reported.
const chFDPressurePct = 80

// chFDAlertEvery stops one CH that stays close to its limit from paging on
// every tick.
const chFDAlertEvery = 15 * time.Minute

// chNofilePlan returns the limits to set for a process running with soft/hard,
// so that both are at least want. It never lowers either one, and it reports
// whether anything changes.
func chNofilePlan(soft, hard, want uint64) (newSoft, newHard uint64, change bool) {
	newSoft, newHard = soft, hard
	if newHard < want {
		newHard = want
	}
	if newSoft < want {
		newSoft = want
	}
	return newSoft, newHard, newSoft != soft || newHard != hard
}

// chFDUnderPressure reports whether open descriptors are at or past
// chFDPressurePct of the soft limit. An unknown limit (0) never counts.
func chFDUnderPressure(open int, soft uint64) bool {
	if soft == 0 || open <= 0 {
		return false
	}
	return uint64(open)*100 >= soft*chFDPressurePct
}

// chOpenFDs counts the descriptors a process holds. Reading /proc/<pid>/fd
// never blocks on a task stuck in the kernel, unlike cmdline.
func chOpenFDs(pid int) (int, error) {
	ents, err := os.ReadDir("/proc/" + strconv.Itoa(pid) + "/fd")
	if err != nil {
		return 0, err
	}
	return len(ents), nil
}

// isCHProcess reports whether pid is a Cloud Hypervisor (comm is cut to 15
// characters).
func isCHProcess(pid int) bool {
	b, err := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/comm")
	return err == nil && strings.TrimSpace(string(b)) == "cloud-hyperviso"
}

// raiseCHNofile brings a CH's open-file limit up to chNofileWant and logs the
// change. Best-effort: a CH that cannot be raised keeps running as it was, and
// the guard reports it once it gets close to its limit.
func raiseCHNofile(sandboxID string, pid int) {
	if pid <= 0 {
		return
	}
	before, after, changed, err := ensureNofile(pid, chNofileWant)
	switch {
	case err != nil:
		log.Printf("[ch-nofile] %s: cloud-hypervisor pid %d open-file limit stays %d/%d: %v",
			sandboxID, pid, before.soft, before.hard, err)
	case changed:
		log.Printf("[ch-nofile] %s: cloud-hypervisor pid %d open-file limit %d/%d -> %d/%d",
			sandboxID, pid, before.soft, before.hard, after.soft, after.hard)
	}
}

type nofileLimit struct{ soft, hard uint64 }

var chFDAlerted sync.Map // sandboxID -> time.Time of its last pressure alert

// chFDGuardOnce raises the limit of every CH this agent owns and reports one
// that is close to its limit anyway (a leak).
func chFDGuardOnce() {
	type target struct {
		id  string
		pid int
	}
	vmsMu.Lock()
	targets := make([]target, 0, len(vms))
	sockets := make(map[string]string, len(vms))
	live := make(map[string]bool, len(vms))
	for id, v := range vms {
		if v == nil {
			continue
		}
		pid := 0
		if v.cmd != nil && v.cmd.Process != nil {
			pid = v.cmd.Process.Pid
		}
		if pid > 0 {
			targets = append(targets, target{id, pid})
		} else if v.apiSock != "" {
			sockets[id] = v.apiSock
		}
	}
	for id := range vms {
		live[id] = true
	}
	vmsMu.Unlock()
	chFDAlerted.Range(func(k, _ any) bool {
		if !live[k.(string)] {
			chFDAlerted.Delete(k)
		}
		return true
	})
	// An adopted VM has no exec.Cmd: look its CH up outside vmsMu, since that
	// reads /proc.
	for id, sock := range sockets {
		if pid, ok := chPidForSock(sock); ok && pid > 0 {
			targets = append(targets, target{id, pid})
		}
	}
	for _, t := range targets {
		// A pid outlives nothing: an exited CH's number can be reused.
		if !isCHProcess(t.pid) {
			continue
		}
		raiseCHNofile(t.id, t.pid)
		open, err := chOpenFDs(t.pid)
		if err != nil {
			continue
		}
		lim, err := readNofile(t.pid)
		if err != nil || !chFDUnderPressure(open, lim.soft) {
			continue
		}
		if last, ok := chFDAlerted.Load(t.id); ok && time.Since(last.(time.Time)) < chFDAlertEvery {
			continue
		}
		chFDAlerted.Store(t.id, time.Now())
		captureErr(fmt.Errorf("cloud-hypervisor holds %d of its %d open files: at the limit it stops accepting host connections to the guest", open, lim.soft),
			"ch.fd_pressure", map[string]string{"sandboxId": t.id, "pid": strconv.Itoa(t.pid)})
	}
}

func chFDGuardLoop() {
	chFDGuardOnce()
	t := time.NewTicker(chFDGuardInterval)
	defer t.Stop()
	for range t.C {
		chFDGuardOnce()
	}
}
