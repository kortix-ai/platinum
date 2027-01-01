package main

import (
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

// EXEC PRIORITY AFTER A RESTORE (restore_clone's execPriority; the control
// plane's flags.restore_exec_priority, off by default).
//
// A burst of creates restores dozens of VMs on one host at once, and the host's
// CPU runs out: on Prod us-east (c100 burst, 2026-12-14 19:04Z, 51 restores on
// us-node1's 32 cores and 49 on the OVH host's 16) both hosts were 95-99% busy
// for the burst's middle 1.2 s. In that window the first command a client sent
// to a sandbox that had just come up took 400-900 ms where the same command on
// an idle host takes ~100 ms, and its vCPU thread spent most of it RUNNABLE BUT
// NOT RUNNING (schedstat run-queue wait: 247 ms of a 515 ms command at the mean
// on us-node1, 400-620 ms of 600-900 ms on the OVH host), behind the other VMs'
// restores and memory prefaults (the prefault threads alone were 45% of the
// host's CPU then). Every VM scope has the same cpu.weight per vCPU, so a VM
// answering its user's first command got no more of the CPU than one still
// copying its memory in the background.
//
// With execPriority, the control plane's RPCs to the guest (vsockrpc.go: exec,
// stat, write_file, ...) raise the VM scope's cpu.weight by execPriorityFactor
// while they run, for the first execPriorityWindow after the restore is done
// (the control plane is told running right after). Only that RPC's own time is boosted, so the weight goes back when
// it answers; a VM that is only restoring or prefaulting keeps its weight. The
// guest sees nothing; the work done is the same, only its order on the host
// changes: what a user is waiting for runs before background work.
//
// The put-back writes only while the file still holds the boosted value (a
// systemd re-apply or a live resize in between owns the weight from then on),
// and a live resize ends the window first (endExecPriority). Each boost in
// force has a record in execPriorityDir, root's and outside every jail, so one
// a previous agent left (restarted while an RPC was held) is put back by
// sweepExecPriority at start and every 60 s.

const (
	// execPriorityWindow is how long after the restore is done its RPCs are
	// boosted: a create's first commands, not the sandbox's life.
	execPriorityWindow = 10 * time.Second
	// execPriorityFactor multiplies the scope's cpu.weight (100 per vCPU,
	// vmScopeArgs) while an RPC is held.
	execPriorityFactor = 10
	// cgroupWeightMax is cgroup v2's highest cpu.weight.
	cgroupWeightMax = 10000
)

func execPriorityDir() string { return filepath.Join(dataRoot, "exec-priority") }

// execPriority is one restored VM's window.
type execPriority struct {
	sandboxID string
	scope     string // the VM scope's cgroup path below cgroupFSRoot
	dir       string // cgroupFSRoot + scope
	pid       int
	until     time.Time

	mu            sync.Mutex
	held          int // RPCs holding the boost
	orig, boosted int // the weight before the boost and during it (held > 0)
	since         time.Time
	ended         bool
}

var (
	execPrioMu     sync.Mutex
	execPrioActive = map[string]*execPriority{}
)

func readCPUWeight(dir string) (int, error) {
	b, err := os.ReadFile(filepath.Join(dir, "cpu.weight"))
	if err != nil {
		return 0, err
	}
	n, err := strconv.Atoi(strings.TrimSpace(string(b)))
	if err != nil || n < 1 || n > cgroupWeightMax {
		return 0, fmt.Errorf("cpu.weight %q", strings.TrimSpace(string(b)))
	}
	return n, nil
}

func writeCPUWeight(dir string, n int) error {
	return os.WriteFile(filepath.Join(dir, "cpu.weight"), []byte(strconv.Itoa(n)+"\n"), 0o644)
}

// boostedCPUWeight is orig raised by execPriorityFactor, at most cgroup v2's maximum.
func boostedCPUWeight(orig int) int {
	return min(orig*execPriorityFactor, cgroupWeightMax)
}

// grantExecPriority opens sandboxID's window: until window from now, the RPCs
// the control plane relays to its guest raise its scope's cpu.weight while they
// run (holdExecPriority). Called once the restore is done. Never fails
// the restore: a VM outside a pt-vms.slice scope gets no window.
func grantExecPriority(sandboxID string, pid int, window time.Duration) *execPriority {
	if pid <= 0 || window <= 0 {
		return nil
	}
	path := vmScopeCgroupPath(headroomProcRoot, pid)
	if path == "" {
		log.Printf("[host-agent] %s exec-priority not granted: not in a pt-vms.slice scope (launched uncapped)", sandboxID)
		return nil
	}
	// A previous window of this sandbox (an earlier restore) ends, its boost put
	// back, before this one is published: a hold in between must not read that
	// boost as this scope's own weight.
	execPrioMu.Lock()
	prev := execPrioActive[sandboxID]
	execPrioMu.Unlock()
	if prev != nil {
		prev.end("replaced")
	}
	p := &execPriority{sandboxID: sandboxID, scope: path, dir: filepath.Join(cgroupFSRoot, path), pid: pid, until: time.Now().Add(window)}
	execPrioMu.Lock()
	execPrioActive[sandboxID] = p
	execPrioMu.Unlock()
	time.AfterFunc(window, func() { p.end("window") })
	return p
}

// holdExecPriority boosts sandboxID's scope for one RPC when its window is
// open, and returns what ends the hold (always callable, once or more). The
// boost goes on with the first hold and off with the last.
func holdExecPriority(sandboxID string) (release func()) {
	execPrioMu.Lock()
	p := execPrioActive[sandboxID]
	execPrioMu.Unlock()
	if p == nil {
		return func() {}
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.ended || time.Now().After(p.until) {
		return func() {}
	}
	if p.held == 0 {
		if err := p.boostLocked(); err != nil {
			log.Printf("[host-agent] %s exec-priority not applied: %v", sandboxID, err)
			return func() {}
		}
	}
	p.held++
	var once sync.Once
	return func() {
		once.Do(func() {
			p.mu.Lock()
			defer p.mu.Unlock()
			if p.ended || p.held == 0 {
				return
			}
			p.held--
			if p.held == 0 {
				p.putBackLocked("answered")
			}
		})
	}
}

// execPriorityRecord is a boost's line in execPriorityDir: CH's pid, its scope,
// the original weight, the boosted one.
func execPriorityRecord(pid int, scope string, orig, boosted int) string {
	return fmt.Sprintf("%d\n%s\n%d\n%d\n", pid, scope, orig, boosted)
}

func (p *execPriority) boostLocked() error {
	orig, err := readCPUWeight(p.dir)
	if err != nil {
		return err
	}
	boosted := boostedCPUWeight(orig)
	if boosted <= orig {
		return fmt.Errorf("cpu.weight %d is already the most there is", orig)
	}
	// The record first: a boost the agent cannot find again after a restart must
	// not exist. Created exclusively: a record still there is a boost not put back
	// yet (a put-back that failed, a previous agent's), whose weight this read may
	// have taken for the scope's own; no boost goes on until the sweep settles it.
	if err := os.MkdirAll(execPriorityDir(), 0o700); err != nil {
		return fmt.Errorf("record dir: %w", err)
	}
	rec := filepath.Join(execPriorityDir(), p.sandboxID)
	f, err := os.OpenFile(rec, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		if errors.Is(err, os.ErrExist) {
			return errors.New("a boost of this sandbox is not put back yet (the sweep settles it)")
		}
		return fmt.Errorf("record: %w", err)
	}
	_, werr := f.WriteString(execPriorityRecord(p.pid, p.scope, orig, boosted))
	if cerr := f.Close(); werr == nil {
		werr = cerr
	}
	if werr != nil {
		_ = os.Remove(rec)
		return fmt.Errorf("record: %w", werr)
	}
	if err := writeCPUWeight(p.dir, boosted); err != nil {
		_ = os.Remove(rec)
		return fmt.Errorf("write cpu.weight: %w", err)
	}
	p.orig, p.boosted, p.since = orig, boosted, time.Now()
	return nil
}

// putBackLocked writes the original weight back while the file still holds
// the boost, drops the record, and logs the boost: how long, why it ended.
func (p *execPriority) putBackLocked(why string) {
	restored := "yes"
	if now, err := readCPUWeight(p.dir); err != nil {
		restored = "scope-gone"
	} else if now != p.boosted {
		restored = "changed-meanwhile"
	} else if err := writeCPUWeight(p.dir, p.orig); err != nil {
		log.Printf("[host-agent] %s exec-priority: put back %d failed: %v (the sweep tries again)", p.sandboxID, p.orig, err)
		restored = "failed"
	}
	if restored != "failed" {
		removeExecPriorityRecord(p.sandboxID, execPriorityRecord(p.pid, p.scope, p.orig, p.boosted))
	}
	log.Printf("[perf] %s exec-priority weight=%d->%d held=%dms end=%s restored=%s",
		p.sandboxID, p.orig, p.boosted, time.Since(p.since).Milliseconds(), why, restored)
}

// end closes the window, putting back a boost still held. Once.
func (p *execPriority) end(why string) {
	execPrioMu.Lock()
	if execPrioActive[p.sandboxID] == p {
		delete(execPrioActive, p.sandboxID)
	}
	execPrioMu.Unlock()
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.ended {
		return
	}
	p.ended = true
	if p.held > 0 {
		p.held = 0
		p.putBackLocked(why)
	}
}

// endExecPriority closes sandboxID's window now, its weight put back, before a
// live resize sets the scope's weight of its own (live_resize.go). A boost only
// its record knows (a previous agent's) is put back too. A no-op with none.
func endExecPriority(sandboxID, why string) {
	execPrioMu.Lock()
	p := execPrioActive[sandboxID]
	execPrioMu.Unlock()
	if p != nil {
		p.end(why)
		return
	}
	settleExecPriorityRecord(sandboxID, why)
}

func removeExecPriorityRecord(sandboxID, want string) {
	path := filepath.Join(execPriorityDir(), sandboxID)
	if b, err := os.ReadFile(path); err == nil && string(b) == want {
		_ = os.Remove(path)
	}
}

// execPriorityFromRecord parses a record: pid, scope, original and boosted weight.
func execPriorityFromRecord(b []byte) (pid int, scope string, orig, boosted int, err error) {
	lines := strings.Split(strings.TrimSpace(string(b)), "\n")
	if len(lines) != 4 {
		return 0, "", 0, 0, errors.New("want pid, scope, original and boosted lines")
	}
	pid, err = strconv.Atoi(strings.TrimSpace(lines[0]))
	if err != nil || pid <= 0 {
		return 0, "", 0, 0, fmt.Errorf("bad pid %q", lines[0])
	}
	scope = strings.TrimSpace(lines[1])
	orig, e1 := strconv.Atoi(strings.TrimSpace(lines[2]))
	boosted, e2 := strconv.Atoi(strings.TrimSpace(lines[3]))
	if e1 != nil || e2 != nil || orig < 1 || boosted != boostedCPUWeight(orig) || boosted <= orig {
		return 0, "", 0, 0, fmt.Errorf("not an exec-priority boost: %q -> %q", lines[2], lines[3])
	}
	if !strings.Contains(scope, "/pt-vms.slice/pt-vm-") || strings.Contains(scope, "..") {
		return 0, "", 0, 0, fmt.Errorf("not a VM scope: %q", scope)
	}
	return pid, scope, orig, boosted, nil
}

// settleExecPriorityRecord puts back the boost sandboxID's record describes
// (its CH still running in the scope it names, the weight still the boosted
// one) and drops the record.
func settleExecPriorityRecord(sandboxID, why string) {
	path := filepath.Join(execPriorityDir(), sandboxID)
	b, err := os.ReadFile(path)
	if err != nil {
		return
	}
	pid, scope, orig, boosted, perr := execPriorityFromRecord(b)
	if perr != nil {
		log.Printf("[host-agent] %s exec-priority: dropping a record that does not parse: %v", sandboxID, perr)
		removeExecPriorityRecord(sandboxID, string(b))
		return
	}
	if syscall.Kill(pid, 0) != nil || vmScopeCgroupPath(headroomProcRoot, pid) != scope {
		removeExecPriorityRecord(sandboxID, string(b)) // its CH, and its scope with it, are gone
		return
	}
	p := &execPriority{sandboxID: sandboxID, scope: scope, dir: filepath.Join(cgroupFSRoot, scope), pid: pid,
		orig: orig, boosted: boosted, since: time.Now()}
	p.mu.Lock()
	p.putBackLocked(why)
	p.mu.Unlock()
}

// sweepExecPriority puts back the boosts on record that no window of this
// process holds: a previous agent's (restarted while an RPC ran), or one whose
// put-back failed.
func sweepExecPriority() {
	ents, err := os.ReadDir(execPriorityDir())
	if err != nil {
		return
	}
	for _, e := range ents {
		if !e.Type().IsRegular() {
			continue
		}
		sandboxID := e.Name()
		execPrioMu.Lock()
		p := execPrioActive[sandboxID]
		execPrioMu.Unlock()
		if p == nil {
			settleExecPriorityRecord(sandboxID, "sweep")
			continue
		}
		// Under the window's lock, so no hold of it starts between the look and the settle.
		p.mu.Lock()
		if p.held == 0 {
			settleExecPriorityRecord(sandboxID, "sweep")
		}
		p.mu.Unlock()
	}
}
