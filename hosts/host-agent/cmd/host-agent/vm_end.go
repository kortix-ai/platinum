package main

import (
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"slices"
	"syscall"
	"time"
)

// The one way to end a VM.
//
// Every stop, delete, stale reap, sweep, failed start and given-up recovery goes
// through endVM, and nothing else signals a hypervisor. Under vmsMu it makes sure that
// the VM is still the one its caller means and takes it off the books (vms[],
// pendingVMs) onto a list of its own, endingVMs. There it stays until its hypervisors
// have ended and all they had is given back, and until then no other VM of that
// sandbox is launched here (startCH).
//
// One whose end hangs in the kernel is followed: asked again every few seconds,
// reported in the heartbeat, and what it had is given back the moment it lets go. An
// agent that starts meanwhile finds the hypervisor anew (recoverRunningVMs,
// sweepOrphanCH).

// endingVMs is every VM whose end has begun and is not finished, by sandbox. Guarded
// by vmsMu.
var endingVMs = map[string]*endingVM{}

type endingVM struct {
	sandboxID, jailDir string
	since              time.Time
	// turn is taken for each pass over the VM (cap 1): one at a time, and nobody
	// waits for it longer than for the end itself.
	turn chan struct{}

	stray bool // it was on no book: what it has is read off its process

	// Guarded by vmsMu.
	procs        []*vmProc // every hypervisor of it seen so far
	tap, ip, mac string
	tapUp        bool // its TAP is not taken down yet
	over         bool // at the last look, a sure one, none of it could run any more
	followed     bool // a pass has ended without its end: follow has it
	settled      bool // all of it is given back
	stuck        []chStuckExit

	// For the one with the turn.
	begun   bool
	probed  time.Time
	alerted bool
}

// How long a hypervisor has to exit after SIGTERM, and then to be gone after SIGKILL. A
// healthy exit, even one that unmaps a large guest, takes well under a second; the
// second bound only has to outlast the slowest of those, not one that hangs, which can
// take until the next reboot. Vars so tests need not wait.
var (
	chTermGrace   = 2 * time.Second
	chReapTimeout = 60 * time.Second
	// vmLookTimeout bounds the wait for a look that can place every process.
	vmLookTimeout = 5 * time.Second
	// endingEvery paces the passes over a VM whose end hangs, and the looks whether one
	// that is no child of this agent has ended.
	endingEvery = 5 * time.Second
)

var (
	errVMMovedOn     = errors.New("the sandbox has moved on from this VM, left as it is")
	errEarlierVMRuns = errors.New("an earlier VM of this sandbox still runs on this host, or may; no other is started beside it")
)

// endVM ends the VM of a sandbox, whichever way this host has it: tracked, held for
// recovery, or only as a hypervisor on its jail. nil says that no vCPU of it runs again:
// its volumes can be closed, and the sandbox called stopped or deleted once they are. An
// error says that it may still run: its volumes stay open, and the control plane has been
// told that nobody else gets them. Either way, what is left of it is followed.
//
// still says whether the VM is still the one the caller means, asked under vmsMu before
// anything is touched (nil: whatever is here; the caller has the sandbox's lifecycle
// fence). keepDisk leaves the jail for a later start.
func endVM(sandboxID string, keepDisk bool, why string, still func(now reportedVM) bool) error {
	return endVMWithin(sandboxID, keepDisk, why, still, stopStep(sandboxID, chTermGrace+chReapTimeout, volCloseWait, vmEndFloor))
}

func endVMWithin(sandboxID string, keepDisk bool, why string, still func(now reportedVM) bool, budget time.Duration) (err error) {
	defer func() {
		if err != nil && !errors.Is(err, errVMMovedOn) {
			volKeepWithVM(sandboxID)
		}
	}()
	deadline := time.Now().Add(budget)
	found, sure := vmLook(sandboxID) // before the lock: it may read all of /proc
	vmsMu.Lock()
	now := reportedVMLocked(sandboxID)
	if still != nil && !still(now) {
		vmsMu.Unlock()
		for _, p := range found {
			p.release()
		}
		return errVMMovedOn
	}
	e := endingVMs[sandboxID]
	if e == nil && (now != reportedVM{} || len(found) > 0 || !sure) {
		e = &endingVM{sandboxID: sandboxID, jailDir: jailDirFor(sandboxID), since: time.Now(),
			turn: make(chan struct{}, 1), stray: now == reportedVM{}}
		endingVMs[sandboxID] = e
		if now.vm == nil {
			releaseGPUs(gpuClaimOf(sandboxID)) // as untrackVM does for a tracked one
		}
	}
	if e != nil {
		e.takeOver(now)
		e.addLocked(found)
	}
	vmsMu.Unlock()
	t := takeDeleteTeardownPlan(sandboxID, keepDisk)
	t.tracked = now.vm != nil

	// Credentials go first, and also for a sandbox that has no VM here: nothing on
	// this host is entitled to hold one for it, and a box that is deleted after its
	// stop comes this way.
	zeroizeSandbox(sandboxID, "vm teardown")
	forgetPlatformAgentState(sandboxID)
	forgetGuestLiveness(sandboxID)
	dropStagedRunEnv(sandboxID) // bootenv.go: it holds the boot's credentials
	dropGuestChores(sandboxID)  // guest_chores.go: a guest going away needs no upkeep
	if e == nil {
		return nil // stopped already
	}
	if now.vm == nil {
		log.Printf("[host-agent] sandbox %s: ending a VM that is not tracked (%s, held=%v)", sandboxID, why, now.pending != nil)
	}

	wait := time.NewTimer(budget)
	defer wait.Stop()
	select {
	case e.turn <- struct{}{}:
		defer func() { <-e.turn }()
	case <-wait.C:
		if vmMayRun(sandboxID) {
			return e.unfinished()
		}
		return nil
	}
	if e.isSettled() { // by the one before
		if len(e.pids()) > 0 {
			// But not with a hypervisor that only this look has found.
			return endVMWithin(sandboxID, keepDisk, why, still, max(time.Until(deadline), time.Second))
		}
		if !keepDisk {
			e.removeJail(t)
		}
		return nil
	}
	over, ended := e.pass(keepDisk, t, max(time.Until(deadline), time.Second))
	if ended {
		e.settle(keepDisk, t)
		return nil
	}
	e.hold()
	if !over {
		return e.unfinished()
	}
	return nil
}

// takeOver moves what the sandbox has on the books into e. The caller holds vmsMu.
//
// The fence and startCH keep a sandbox from having a VM on the books beside one that is
// ending. If it has one all the same, that is ended with the other, and its address
// stays reserved.
func (e *endingVM) takeOver(now reportedVM) {
	var tap, ip, mac string
	switch v, p := now.vm, now.pending; {
	case v != nil:
		if v.cmd != nil && v.cmd.Process != nil {
			// Also while it still is its launcher, which no look finds.
			e.procs = append(e.procs, &vmProc{pid: v.cmd.Process.Pid, p: v.cmd.Process})
		}
		tap, ip, mac = v.tapName, v.ip, v.mac
		untrackVM(e.sandboxID)
	case p != nil:
		tap, ip, mac = p.tap, p.ip, p.mac
		dropPending(e.sandboxID)
	default:
		return
	}
	e.over = false
	if e.tap == "" && e.ip == "" {
		e.tap, e.ip, e.mac, e.tapUp = tap, ip, mac, tap != ""
	}
}

// pass signals every hypervisor of the VM and waits for them, up to budget. over says
// that none of it runs again, ended that nothing of it is left. The caller has the turn.
func (e *endingVM) pass(keepDisk bool, t *deleteTeardownPlan, budget time.Duration) (over, ended bool) {
	started := time.Now()
	first := !e.begun
	e.begun = true
	if first && e.stray {
		e.readNIC()
	}
	// The TAP goes while the hypervisor does: unmapping a guest's memory and
	// destroying its KVM state took 124-270 ms on prod, the TAP's ip and nft work
	// ~230 ms (2026-10-29). A guest that outlives the kill goes on without a network.
	tapGone := make(chan struct{})
	go func() {
		defer close(tapGone)
		if tap, _, up := e.nic(); up && !t.deferNet {
			teardownTAPBehindStarts(tap)
		}
	}()
	if first {
		// Before any signal, SIGTERM ends a hypervisor just as surely: one that is
		// still prefaulting is paused and waited for (chkill_prefault.go).
		awaitUFFDPrefaultBeforeKill(e.jailDir, e.running)
	}
	deadline := time.Now().Add(budget)
	if first {
		e.ask(min(budget, chTermGrace))
	}
	for again := true; again; {
		var judged int
		over, ended, judged = e.kill(deadline)
		for ended && keepDisk && !rootDiskFree(e.jailDir) {
			// A write that it left behind is still under way to its root disk.
			if !time.Now().Before(deadline) {
				ended = false
				break
			}
			time.Sleep(20 * time.Millisecond)
		}
		chUIDKick() // ch_pervm_uid.go: the uid itself goes back once nothing runs as it
		t.kill = time.Since(started)
		<-tapGone
		vmsMu.Lock()
		again = len(e.procs) > judged   // somebody has found one more since
		e.tapUp = e.tapUp && t.deferNet // from here on a TAP of that name is somebody else's
		e.over = over && !again
		vmsMu.Unlock()
	}
	t.net = time.Since(started) - t.kill
	return over, ended
}

// ask gives the hypervisors up to d to exit by themselves.
func (e *endingVM) ask(d time.Duration) {
	// PT_TEARDOWN_IDLE_WEIGHT=1 (teardown_idle.go): the exit yields its CPU to live
	// VMs for as long as this. An exec priority boost ends before, so that its put-back
	// cannot undo that.
	if teardownIdleWeightOn() {
		endExecPriority(e.sandboxID, "teardown")
	}
	procs := e.handles()
	putBack := make([]func(), len(procs))
	for i, p := range procs {
		putBack[i] = teardownYield(p.pid)
		_ = signalCH(p.p, syscall.SIGTERM)
	}
	until := time.Now().Add(d)
	for i, p := range procs {
		if ended, _ := p.waitEnd(time.Until(until)); !ended {
			putBack[i]() // before the SIGKILL: a slow exit is not to be starved as well
		}
	}
}

// kill sends SIGKILL to every hypervisor of the VM and waits for them until deadline,
// and again for each other one that a look finds then. judged is how many its answer is
// about.
func (e *endingVM) kill(deadline time.Time) (over, ended bool, judged int) {
	unread := time.Now().Add(min(vmLookTimeout, time.Until(deadline)))
	for {
		procs := e.handles()
		for _, p := range procs {
			if p.state() < vmKilled {
				if err := p.kill(); err != nil {
					log.Printf("[host-agent] sandbox %s: SIGKILL to its cloud-hypervisor pid %d: %v", e.sandboxID, p.pid, err)
				}
			}
		}
		for _, p := range procs {
			_, _ = p.waitEnd(time.Until(deadline))
		}
		found, sure := vmLook(e.sandboxID)
		if e.add(found) && time.Now().Before(deadline) {
			continue
		}
		if !sure && time.Now().Before(unread) {
			time.Sleep(100 * time.Millisecond)
			continue
		}
		procs = e.handles()
		over, ended = sure, sure
		for _, p := range procs {
			s := p.state()
			over, ended = over && s >= vmKilled, ended && s == vmEnded
		}
		return over, ended, len(procs)
	}
}

// settle gives back what the VM still had and takes it off the list, once nothing of it
// is left.
func (e *endingVM) settle(keepDisk bool, t *deleteTeardownPlan) {
	id := e.sandboxID
	chUIDJailReleased(id) // ch_pervm_uid.go: a per-VM uid's jail is root's again
	clearUFFDSessionMarker(e.jailDir)
	_ = os.Remove(ondemandMarkerPath(e.jailDir))
	// Its socket goes with it: one without a hypervisor says that a VM ended by
	// itself (pauseAndSave).
	_ = os.Remove(filepath.Join(e.jailDir, "api.sock"))
	tap, ip, up := e.nic()
	tNet, held := time.Now(), false
	switch {
	case t.deferNet && (up || guestIPIndex(ip) >= 0):
		// The TAP stays on the bridge with its bindings, and its address out of the
		// pool, until the queue comes to them. One that an earlier pass took down is
		// not named again: a TAP of that name is somebody else's by now.
		if !up {
			tap = ""
		}
		deferTeardown(id, tap, ip)
		t.deferred = true
	case ip != "":
		// Held, not released, when the jail keeps a stop to resume: the address is
		// spoken for by a box that comes back to it.
		held = settleStoppedIP(id, e.jailDir, ip, keepDisk)
	}
	t.net += time.Since(tNet)
	switch {
	case held:
		log.Printf("[host-agent] sandbox %s paused (kept disk, ip=%s held for its resume, tap=%s)", id, ip, tap)
	case t.deferNet:
		log.Printf("[host-agent] sandbox %s stopped (deferred ip=%s tap=%s)", id, ip, tap)
	default:
		log.Printf("[host-agent] sandbox %s stopped (released ip=%s tap=%s)", id, ip, tap)
	}
	if !keepDisk {
		e.removeJail(t)
	}
	vmsMu.Lock()
	e.settled, e.over = true, true
	delete(endingVMs, id)
	vmsMu.Unlock()
}

func (e *endingVM) removeJail(t *deleteTeardownPlan) {
	tFiles := time.Now()
	remove := func() error { return os.RemoveAll(e.jailDir) }
	if t.deferNet {
		remove = func() error { return trashDeletedJail(e.sandboxID, e.jailDir) }
	}
	if err := remove(); err != nil {
		log.Printf("[host-agent] sandbox %s: jail %s not removed: %v", e.sandboxID, e.jailDir, err)
	}
	t.files = time.Since(tFiles)
	releaseStoppedIPHold(e.sandboxID) // an earlier stop's claim lived in this jail
}

// hold keeps the address of a VM whose hypervisor is still here out of the pool, and has
// the rest of its end followed.
func (e *endingVM) hold() {
	_, ip, _ := e.nic()
	if oct := guestIPIndex(ip); oct >= 0 {
		ipMu.Lock()
		usedIPs[oct] = true
		liveHeldIP[oct] = struct{}{}
		// An owner would be let past the refusal of an address in use
		// (reclaimGuestIP), and this sandbox most likely is one.
		delete(stoppedIPOwner, oct)
		ipMu.Unlock()
	}
	vmsMu.Lock()
	followed := e.followed
	e.followed = true
	vmsMu.Unlock()
	if !followed {
		log.Printf("[host-agent] sandbox %s: not all of its VM has gone (cloud-hypervisor pids %v, root disk let go %v): its address %q stays reserved, no other VM of it starts here, and its end is followed",
			e.sandboxID, e.pids(), rootDiskFree(e.jailDir), ip)
		go e.follow(currentStuckWatch())
	}
}

// follow makes a pass over the VM every endingEvery until nothing of it is left.
func (e *endingVM) follow(w stuckWatch) {
	for {
		time.Sleep(w.every)
		if e.isSettled() {
			return
		}
		select {
		case e.turn <- struct{}{}:
			e.followOnce(w)
		default: // somebody is at it
		}
	}
}

func (e *endingVM) followOnce(w stuckWatch) {
	defer guard("endVM")
	defer func() { <-e.turn }()
	if e.isSettled() {
		return
	}
	found, _ := vmLook(e.sandboxID)
	e.add(found)
	t := &deleteTeardownPlan{start: time.Now()}
	if _, ended := e.pass(true, t, 0); !ended {
		e.watch(w)
		return
	}
	// Whoever began the end has kept these for a VM that might go on. Its volumes are
	// closed as soon as it cannot (volCloseLeft).
	_, ip, _ := e.nic()
	releaseCellS3IdentityAt(e.sandboxID, ip)
	volStopListeners(e.sandboxID)
	e.settle(true, t)
}

// unfinished is why the end of the VM is not known.
func (e *endingVM) unfinished() error {
	if pids := e.pids(); len(pids) > 0 {
		return fmt.Errorf("sandbox %s: cloud-hypervisor pid(s) %v outlived SIGKILL: it may still run", e.sandboxID, pids)
	}
	pid := chUnreadPid.Load()
	if chUnreadTold.Swap(pid) != pid {
		// One process makes every such look on this host unsure: one alert about it,
		// not one for each VM that waits for it.
		captureErr(fmt.Errorf("pid %d cannot be read and may be a cloud-hypervisor: this host cannot tell which VMs have ended, and their deletes and stops wait", pid),
			"ch-unreadable", map[string]string{"host": hostID, "sandbox": e.sandboxID})
	}
	return fmt.Errorf("sandbox %s: pid %d cannot be read and may be its cloud-hypervisor: it may still run", e.sandboxID, pid)
}

// add takes in the processes of a look, and reports whether one of them was not known.
func (e *endingVM) add(found []*vmProc) (fresh bool) {
	vmsMu.Lock()
	defer vmsMu.Unlock()
	return e.addLocked(found)
}

func (e *endingVM) addLocked(found []*vmProc) (fresh bool) {
	for _, f := range found {
		// The number of one that has not ended is its own.
		if slices.ContainsFunc(e.procs, func(p *vmProc) bool { return p.pid == f.pid && !p.ended() }) {
			f.release()
			continue
		}
		e.procs = append(e.procs, f)
		e.over, fresh = false, true // it may run until it has been looked at with the others
	}
	return fresh
}

// readNIC takes the TAP and the address of a VM that nobody had here off its process.
func (e *endingVM) readNIC() {
	for _, p := range e.handles() {
		if h := unheldVM(e.sandboxID, p.pid); h.ipOct != 0 {
			vmsMu.Lock()
			e.tap, e.ip, e.mac, e.tapUp = h.tap, h.ip, h.mac, h.tap != ""
			vmsMu.Unlock()
			return
		}
	}
}

func (e *endingVM) nic() (tap, ip string, up bool) {
	vmsMu.Lock()
	defer vmsMu.Unlock()
	return e.tap, e.ip, e.tapUp
}

func (e *endingVM) handles() []*vmProc {
	vmsMu.Lock()
	defer vmsMu.Unlock()
	return slices.Clone(e.procs)
}

// pids is every hypervisor of the VM that has not ended.
func (e *endingVM) pids() (pids []int) {
	for _, p := range e.handles() {
		if !p.ended() {
			pids = append(pids, p.pid)
		}
	}
	return pids
}

// running reports whether a hypervisor of the VM is not even on its way out.
func (e *endingVM) running() bool {
	return slices.ContainsFunc(e.handles(), func(p *vmProc) bool { return !p.ended() && !chDying(p.pid) })
}

func (e *endingVM) isSettled() bool {
	vmsMu.Lock()
	defer vmsMu.Unlock()
	return e.settled
}

// ── what the rest of the agent asks ──────────────────────────────────────────
//
// Not being in vms[] does not make a sandbox stopped: a restarted agent holds the VMs
// that have not answered it yet, one it lost track of still has its hypervisor, and one
// that is ending has not ended. All of them can go on writing and serving.

// vmMayRun reports whether a VM of this sandbox may be running here, tracked or not. The
// guest of one that is not is reached through the jail as usual.
func vmMayRun(sandboxID string) bool {
	vmsMu.Lock()
	v, e := vms[sandboxID], endingVMs[sandboxID]
	over := e != nil && e.over
	vmsMu.Unlock()
	if v != nil || e != nil {
		return v != nil || !over
	}
	here, sure := hypervisorHere(sandboxID)
	return here || !sure
}

// vmRunsUntracked reports whether this host has, or may have, a VM of the sandbox that is
// not in vms[], or a last write of one to its root disk. No other may start beside it, also
// not beside one that is only killed: it still has its disk and its address.
func vmRunsUntracked(sandboxID string) bool {
	if isPendingRecovery(sandboxID) || vmEnding(sandboxID) {
		return true
	}
	here, sure := hypervisorHere(sandboxID)
	return here || !sure || !rootDiskFree(jailDirFor(sandboxID))
}

// vmGone reports whether nothing of a VM of this sandbox is left here, not a last write
// to its root disk either: its files are nobody's.
func vmGone(sandboxID string) bool {
	vmsMu.Lock()
	tracked := vms[sandboxID] != nil
	vmsMu.Unlock()
	return !tracked && !vmRunsUntracked(sandboxID)
}

// vmEnding reports whether a VM of this sandbox is ending here and not gone yet.
func vmEnding(sandboxID string) bool {
	vmsMu.Lock()
	defer vmsMu.Unlock()
	return endingVMs[sandboxID] != nil
}

func hypervisorHere(sandboxID string) (here, sure bool) {
	procs, sure := vmLook(sandboxID)
	for _, p := range procs {
		p.release()
	}
	return len(procs) > 0, sure
}

// endVMForRestart is endVM for a caller that builds the next VM in the same jail at
// once: killed is not enough for it.
func endVMForRestart(sandboxID string, keepDisk bool, why string) error {
	if err := endVM(sandboxID, keepDisk, why, nil); err != nil {
		return err
	}
	if vmEnding(sandboxID) {
		return errEarlierVMRuns
	}
	return nil
}
