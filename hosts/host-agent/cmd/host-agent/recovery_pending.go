package main

// Recovery-pending registry: the VMs a restarted agent could not probe but
// which are provably still ALIVE.
//
// Background. At startup recoverRunningVMs runs one `ch-remote info` per
// jaildir that still has an api.sock. That probe can fail transiently on a
// perfectly healthy VM under load (observed in prod 2026-07-22 as a
// non-timeout exit 1, see pause.go's recover-for-stop retry loop). Recovery
// used to read any failure as death: it deleted the api.sock and skipped the
// sandbox, so the VM was absent from vms[] when sweepOrphanCH ran moments
// later and its still-running hypervisor was SIGKILLed. A routine deploy
// could therefore destroy live guest state.
//
// The rule now is: decide on proof of LIFE, never on the probe's error class.
// If a cloud-hypervisor process is still bound to that api.sock the VM is
// alive; keep the socket, keep its IP slot reserved, keep advertising it to
// the control plane, and re-probe in the background until it answers. The
// control plane stays the only authority on deletion (via the heartbeat's
// stale list). This file kills only three things: a hypervisor that has failed
// every re-probe for 30 minutes, which is genuinely wedged, one that DID
// answer and proved itself the leftover of a stop (recovery.IsGhost), and one
// that somebody already tried to end (endLater). A failed probe alone never
// kills anything.
//
// The pure decision logic lives in internal/recovery so it is unit-testable
// on a developer Mac (this package does not build for darwin).

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"maps"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/recovery"
)

// The re-probe cadence and per-probe budget come from recovery.RetryPlan
// (+2 s, +10 s, +30 s, then every 60 s; budgets 8/8/15/30 s), and a held VM is
// force-killed only after recovery.PendingMaxHeld (30 min) of unanswered
// probes. Node-1 2026-09-23: 57 startup probes timed out under disk IO and
// every one of those VMMs answered in ~75 ms on the first retry 34 s later, so
// a slow VMM is the common case and a dead-but-present one the rare one.
//
// pendingRetryParallel bounds concurrent ch-remote probes in one pass. A pass
// used to be sequential, which at a 30 s budget would take half an hour to
// walk a host whose VMMs were all still slow.
const pendingRetryParallel = 16

// adoptMu serializes "still held? → track → unhold" between the background
// retry loop and a stop that adopts inline, so one probe's adoption cannot
// land after the other path has already adopted and stopped the VM.
var adoptMu sync.Mutex

type pendingVM struct {
	apiSock   string
	jailDir   string
	tap       string
	ip        string
	mac       string // the guest NIC's MAC; "" when ip is unknown
	ipOct     int    // (hi<<8)|lo, 0 when the address could not be recovered
	firstSeen time.Time
	attempts  int
	ending    bool // endLater
	keepDisk  bool // a stop is ending it: its address is settled for the next start
	saved     bool // that stop has its whole memory image (noteSaved)
}

var (
	pendingMu  sync.Mutex
	pendingVMs = map[string]*pendingVM{}
)

// addPending registers a sandbox as held for background re-adoption.
// Idempotent: re-adding an already-held sandbox keeps the original entry
// (and therefore its attempt count and firstSeen).
func addPending(sandboxID string, p *pendingVM) {
	pendingMu.Lock()
	defer pendingMu.Unlock()
	if _, exists := pendingVMs[sandboxID]; exists {
		return
	}
	if p.firstSeen.IsZero() {
		p.firstSeen = time.Now()
	}
	pendingVMs[sandboxID] = p
}

// dropPending removes and returns the entry, or nil if it was not held.
// It deliberately does NOT release the IP slot: the caller knows whether the
// VM was adopted (slot stays reserved, now owned by vms[]) or died (slot must
// be freed).
func dropPending(sandboxID string) *pendingVM {
	pendingMu.Lock()
	defer pendingMu.Unlock()
	p, ok := pendingVMs[sandboxID]
	if !ok {
		return nil
	}
	delete(pendingVMs, sandboxID)
	return p
}

// takePending is dropPending for a caller about to end the VM. After it the VM
// is neither adopted nor ended by anybody else.
func takePending(sandboxID string) *pendingVM {
	adoptMu.Lock()
	defer adoptMu.Unlock()
	return dropPending(sandboxID)
}

// heldFrom is the held entry of a VM that was tracked.
func heldFrom(v *vmEntry) *pendingVM {
	p := &pendingVM{apiSock: v.apiSock, jailDir: v.jailDir, tap: v.tapName, ip: v.ip, mac: v.mac}
	p.ipOct, _ = recovery.IPOct(v.ip)
	return p
}

// endLater holds a VM that its kill did not end, or may not have. It is not
// adopted any more, and the control plane does not hear of it: the retry loop
// ends it again at every pass, and only once it is gone do its address, its TAP
// and its volumes go back.
func endLater(sandboxID string, p *pendingVM) {
	p.ending = true
	addPending(sandboxID, p)
}

// noteSaved marks a held VM whose stop has its whole memory image. The guest did
// not run since, so a stop that ends the VM later leaves that image to the next
// start.
func noteSaved(sandboxID string) {
	pendingMu.Lock()
	defer pendingMu.Unlock()
	if p := pendingVMs[sandboxID]; p != nil {
		p.saved = true
	}
}

// release gives back what a held VM had, once its hypervisor is gone. Only the
// one that took the entry out of pendingVMs may call it: a second release would
// free an address that belongs to a new sandbox by then. The TAP before the
// address, as every other teardown does: a clone's TAP name comes from its
// address, so a start given this address could otherwise bring up a TAP of the
// same name that this teardown then strips.
func (p *pendingVM) release() {
	if p.tap != "" {
		teardownTAP(p.tap)
	}
	if p.ipOct != 0 {
		settleStoppedIP(filepath.Base(p.jailDir), p.jailDir, p.ip, p.keepDisk)
	}
	_ = os.Remove(p.apiSock)
}

func isPendingRecovery(sandboxID string) bool { return pendingEntry(sandboxID) != nil }

// pendingEntry is the held entry itself (nil when absent), for a caller that
// must know the same one again after a probe (adoptPending).
func pendingEntry(sandboxID string) *pendingVM {
	pendingMu.Lock()
	defer pendingMu.Unlock()
	return pendingVMs[sandboxID]
}

// pendingIDs is a snapshot for the heartbeat's owned set.
func pendingIDs() []string {
	pendingMu.Lock()
	defer pendingMu.Unlock()
	out := make([]string, 0, len(pendingVMs))
	for id := range pendingVMs {
		out = append(out, id)
	}
	return out
}

// pendingSnapshot is every held entry by sandbox.
func pendingSnapshot() map[string]*pendingVM {
	pendingMu.Lock()
	defer pendingMu.Unlock()
	return maps.Clone(pendingVMs)
}

// pendingCopy returns a value copy of a held entry (nil when absent), so
// callers can do I/O without holding the lock.
func pendingCopy(sandboxID string) *pendingVM {
	pendingMu.Lock()
	defer pendingMu.Unlock()
	p, ok := pendingVMs[sandboxID]
	if !ok {
		return nil
	}
	c := *p
	return &c
}

// isBeingEnded reports whether a kill of its VM has failed and this host goes on
// ending it (endLater). Its volumes stay open until it has: the VM may still
// write to them, and the reap that ends it closes them (volReapStaleVM).
func isBeingEnded(sandboxID string) bool {
	p := pendingCopy(sandboxID)
	return p != nil && p.ending
}

// isAdoptable reports whether the retry loop would still adopt the VM: it holds
// it, and no kill has failed on it (endLater).
func isAdoptable(sandboxID string) bool {
	p := pendingCopy(sandboxID)
	return p != nil && !p.ending
}

// bumpPendingAttempts increments and returns the new attempt count (0 if the
// entry vanished meanwhile).
func bumpPendingAttempts(sandboxID string) int {
	pendingMu.Lock()
	defer pendingMu.Unlock()
	p, ok := pendingVMs[sandboxID]
	if !ok {
		return 0
	}
	p.attempts++
	return p.attempts
}

// --- /proc scanning -------------------------------------------------------

// scanCHProcs walks /proc ONCE and maps each live cloud-hypervisor's
// --api-socket path to its PID. lookupOK is false if any still-present process
// cannot be read, which callers must treat as "cannot prove death"
// rather than "nothing is alive".
//
// argv[0] must be the hypervisor binary itself. The launcher starts CH under
// `systemd-run --scope ... -- /usr/local/bin/cloud-hypervisor --api-socket
// <sock>` (see launchCH in cgroup.go), and that wrapper's own cmdline
// contains both the binary path and the socket path, so a substring match would
// happily accept the wrapper as proof of life, and could return its PID
// instead of the hypervisor's.
func scanCHProcs() (map[string]int, bool) {
	return scanCHProcsWith("/proc", procReadFileBounded)
}

func scanCHProcsWith(procRoot string, readFile func(string) ([]byte, error)) (map[string]int, bool) {
	ents, err := os.ReadDir(procRoot)
	if err != nil {
		return nil, false
	}
	idx := make(map[string]int, 16)
	for _, e := range ents {
		pid, err := strconv.Atoi(e.Name())
		if err != nil {
			continue
		}
		// comm first: it never takes the target's mmap_lock, and it rules out
		// every process that cannot be a hypervisor before its cmdline is
		// touched (procread.go).
		if !procMayBeCH(procRoot, e.Name()) {
			continue
		}
		b, err := readFile(filepath.Join(procRoot, e.Name(), "cmdline"))
		if err != nil {
			if os.IsNotExist(err) || errors.Is(err, syscall.ESRCH) {
				continue // exited during the scan
			}
			if errors.Is(err, errProcWedged) || errors.Is(err, errProcExiting) {
				continue // inside its own exit: no vCPU runs, nothing to adopt (procread.go)
			}
			return nil, false // unreadable is not evidence of death
		}
		fields := strings.Split(strings.TrimRight(string(b), "\x00"), "\x00")
		if len(fields) == 0 || !isCHArgv0(fields[0]) {
			continue
		}
		for i, f := range fields {
			if f == "--api-socket" && i+1 < len(fields) {
				if _, dup := idx[fields[i+1]]; !dup {
					idx[fields[i+1]] = pid
				}
				break
			}
		}
	}
	return idx, true
}

func isCHArgv0(argv0 string) bool {
	return argv0 == chBinary || filepath.Base(argv0) == "cloud-hypervisor"
}

// chPidForSock reports the hypervisor PID serving apiSock. lookupOK is false
// when /proc could not be read at all, i.e. pid==0 does NOT mean "dead".
func chPidForSock(apiSock string) (pid int, lookupOK bool) {
	if chScopeExact.Load() {
		if pid, ok := chPidForSockInScope(chProcRoot, chScopeDir, apiSock, procReadFileBounded); ok {
			return pid, true
		}
	}
	idx, ok := scanCHProcs()
	if !ok {
		return 0, false
	}
	return idx[apiSock], true
}

// --- a VM that is not in vms[] ------------------------------------------
//
// Not being in vms[] does not make a sandbox stopped: a restarted agent holds
// the VMs that have not answered it yet, and one it lost track of still has its
// hypervisor. Both go on running, writing and serving.

// vmMayRun reports whether a VM of this sandbox may be running here, tracked or
// not. The guest of one that is not is reached through the jail as usual.
func vmMayRun(sandboxID string) bool {
	vmsMu.Lock()
	_, tracked := vms[sandboxID]
	vmsMu.Unlock()
	return tracked || jailMayHaveCH(jailDirFor(sandboxID))
}

// vmRunsUntracked reports whether a VM of this sandbox runs here that is not in
// vms[]: one that is held, or a hypervisor on its jail. No other may start beside
// it. Unlike vmMayRun it wants proof: one process that cannot be read must not
// keep every stopped sandbox of this host from starting.
func vmRunsUntracked(sandboxID string) bool {
	pids, _ := liveCHPidsForJail(jailDirFor(sandboxID))
	return len(pids) > 0 || isPendingRecovery(sandboxID)
}

var errEarlierVMRuns = errors.New("an earlier VM of this sandbox still runs on this host, or may; no other is started beside it")

// endUntrackedVM is teardownVM for a sandbox that is not in vms[]; held is the
// entry it had here. nil says that no hypervisor of it is left.
func endUntrackedVM(sandboxID string, held *pendingVM) error {
	if !jailMayHaveCH(jailDirFor(sandboxID)) {
		if held != nil {
			held.release() // it ended by itself while it was held
		}
		return nil
	}
	log.Printf("[host-agent] sandbox %s: ending a VM this agent had not adopted (held=%v)", sandboxID, held != nil)
	return forceKillUntracked(sandboxID, held)
}

// --- recovery failure handling -------------------------------------------

// newHeldVM builds the pending entry for a live hypervisor and reserves its
// guest address. tap/ip come from the hypervisor's own argv so the IP slot
// stays reserved: trackVM is otherwise the only writer of usedIPs, so an
// unreserved live VM means the next sandbox.create can be handed the same
// 10.42.x.y (duplicate address on the bridge, ARP flap, and the wrong per-TAP
// egress chain).
func newHeldVM(sandboxID string, pid int) *pendingVM {
	p := heldVMOf(sandboxID, pid)
	if p.ipOct != 0 {
		ipMu.Lock()
		usedIPs[p.ipOct] = true
		ipMu.Unlock()
	}
	return p
}

// unheldVM is newHeldVM for a hypervisor that this agent did not know until now.
// Its address is its own to give back if nobody has it, or if it is reserved for
// it: by the look at the running hypervisors at this agent's start (liveHeldIP),
// or for this sandbox's resume. Otherwise another sandbox may have been given it
// since, and a TAP of the same name with it: then ending this one gives back
// neither, and sweepOrphanTaps collects the TAP. Nor is there anything to give
// back of one that does not name them itself: a stop-meta in the jail says what an
// earlier stop left behind.
func unheldVM(sandboxID string, pid int) *pendingVM {
	p := heldVMOf(sandboxID, pid)
	ipMu.Lock()
	defer ipMu.Unlock()
	_, live := liveHeldIP[p.ipOct]
	_, mine := stoppedIPOwner[p.ipOct][sandboxID]
	if p.ipOct == 0 || usedIPs[p.ipOct] && !live && !mine {
		p.tap, p.ipOct = "", 0
	} else {
		usedIPs[p.ipOct] = true
	}
	return p
}

// heldVMOf reads a hypervisor's TAP and guest address off the process itself.
func heldVMOf(sandboxID string, pid int) *pendingVM {
	jailDir := filepath.Join(dataRoot, "vms", sandboxID)
	p := &pendingVM{apiSock: filepath.Join(jailDir, "api.sock"), jailDir: jailDir, firstSeen: time.Now()}
	if pid > 0 {
		if b, err := procCmdline(strconv.Itoa(pid)); err == nil {
			p.tap, p.ip = recovery.ParseCHArgvTapIP(string(b))
			if p.tap == "" && p.ip == "" {
				// A RESTORED hypervisor (stop-snap resume, restore, warm fork)
				// has no --net or --cmdline in its argv: its NIC comes from the
				// config.json it was restored from.
				p.tap, p.ip = restoreConfigTapIP(strings.Split(strings.TrimRight(string(b), "\x00"), "\x00"))
			}
		}
	}
	if oct, ok := recovery.IPOct(p.ip); ok {
		p.ipOct = oct
		p.mac = guestMAC(oct)
	}
	return p
}

// restoreConfigTapIP reads a restored hypervisor's TAP and guest address from
// the config.json it was restored from (chRestoreSourceDir). The address is
// decoded from the NIC's MAC, so only a NIC this host minted yields one
// (guestMACToIP), the same rule ipFromRestoreConfig applies to reservations.
func restoreConfigTapIP(fields []string) (tap, ip string) {
	dir := chRestoreSourceDir(fields)
	if dir == "" {
		return "", ""
	}
	b, err := os.ReadFile(filepath.Join(dir, "config.json"))
	if err != nil {
		return "", ""
	}
	var cfg struct {
		Net []struct {
			Tap string `json:"tap"`
			Mac string `json:"mac"`
		} `json:"net"`
	}
	if json.Unmarshal(b, &cfg) != nil {
		return "", ""
	}
	for _, n := range cfg.Net {
		if a := guestMACToIP(n.Mac); a != "" && n.Tap != "" {
			return n.Tap, a
		}
	}
	return "", ""
}

// pendingBindings is the anti-spoof truth for VMs held for recovery: alive and
// on the bridge, but not in vms[]. Left out, each one's TAP read as an
// unaccounted bridge port and ensureAntispoof disarmed the whole host, which
// in turn failed the secrets health gate for every armed sandbox on it. Their
// TAP and address come from the hypervisor itself (newHeldVM), and the address
// is reserved for them, so binding it cannot hand another guest's address to
// this TAP. One held without a known address is left out and still reads as
// uncovered: arming over its TAP would blackhole it.
func pendingBindings() []pendingBinding {
	pendingMu.Lock()
	defer pendingMu.Unlock()
	out := make([]pendingBinding, 0, len(pendingVMs))
	for id, p := range pendingVMs {
		if p == nil || p.tap == "" || p.ip == "" || p.mac == "" {
			continue
		}
		out = append(out, pendingBinding{id: id, tap: p.tap, ip: p.ip, mac: p.mac})
	}
	return out
}

type pendingBinding struct{ id, tap, ip, mac string }

// handleRecoveryFailure decides what to do with one sandbox whose startup
// probe failed, and returns 1 if it was held for retry. sockIdx is the
// one-shot /proc index built by the caller; a nil index means the /proc scan
// failed, which is treated as "cannot prove death" and holds everything.
//
// A live hypervisor is ALWAYS held. This used to force-kill one whose jail
// carried stop-snap/stop-meta.json, on the theory that it was a botched
// pause. But a resume rewrites stop-meta and never removes it, so most running
// VMs carry one: on node-1 (2026-09-23) a restart under disk IO timed out all
// 57 probes and SIGKILLed the 37 healthy VMs that had resumed at least once.
// Ghost detection now happens only on evidence, when the probe answers
// (killIfGhost).
func handleRecoveryFailure(sandboxID string, probeErr error, sockIdx map[string]int, procScanOK bool) int {
	jailDir := filepath.Join(dataRoot, "vms", sandboxID)
	apiSock := filepath.Join(jailDir, "api.sock")
	pid := sockIdx[apiSock]
	// A failed /proc scan must never be read as death.
	pidAlive := pid > 0 || !procScanOK

	if recovery.FailureAction(pidAlive) == recovery.RemoveSock {
		// No hypervisor owns this socket: the VM really is gone. Remove the
		// stale sock exactly as before: a later stop then has nothing to end.
		_ = os.Remove(apiSock)
		// It was registered as held before the probe, while its hypervisor was
		// still alive; it has exited since.
		dropPending(sandboxID)
		return 0
	}

	// Hold. Normally already registered by recoverRunningVMs before probing;
	// this covers a hypervisor the pre-probe /proc scan did not see.
	if !isPendingRecovery(sandboxID) {
		addPending(sandboxID, newHeldVM(sandboxID, pid))
	}
	p := pendingCopy(sandboxID)
	if p != nil && p.ipOct == 0 {
		log.Printf("[host-agent] recovery: %s held but its IP could not be recovered from argv (ip=%q); slot NOT reserved", sandboxID, p.ip)
	}
	_, serr := os.Stat(filepath.Join(jailDir, "stop-snap", "stop-meta.json"))
	var ip, tap string
	if p != nil {
		ip, tap = p.ip, p.tap
	}
	log.Printf("[host-agent] recovery: %s probe failed (%v) but CH pid=%d is alive → held for re-adoption, NOT reaped (ip=%s tap=%s stop-meta=%v)",
		sandboxID, probeErr, pid, ip, tap, serr == nil)
	captureErr(fmt.Errorf("recovery probe failed on a live VM %s: %w", sandboxID, probeErr),
		"recoverRunningVMs", map[string]string{"sandbox": sandboxID, "pid": strconv.Itoa(pid)})
	return 1
}

func mtimeOf(path string) time.Time {
	fi, err := os.Stat(path)
	if err != nil {
		return time.Time{}
	}
	return fi.ModTime()
}

// isGhost reports whether a hypervisor that ANSWERED its probe is the leftover
// of a stop whose kill never landed (recovery.IsGhost: not Running, and a
// stop-meta written after this hypervisor launched).
func isGhost(v *vmEntry) bool {
	return recovery.IsGhost(v.chState, mtimeOf(filepath.Join(v.jailDir, "stop-snap", "stop-meta.json")), mtimeOf(v.apiSock))
}

// killIfGhost runs before such a hypervisor is adopted. It kills it only when it
// is a ghost, which holds the rootfs flock: the next resume would die with
// AlreadyLocked.
//
// ghost reports whether the VM was judged a ghost (the caller must then not
// adopt it); err is non-nil when the ghost outlived SIGKILL.
func killIfGhost(sandboxID string, v *vmEntry) (ghost bool, err error) {
	if !isGhost(v) {
		return false, nil
	}
	log.Printf("[host-agent] recovery: %s answered state=%s and its stop-meta postdates its api.sock (%s) → force-killing the ghost",
		sandboxID, v.chState, mtimeOf(v.apiSock).UTC().Format(time.RFC3339Nano))
	err = forceKillWedgedCHFromDisk(sandboxID)
	if err != nil {
		// The ghost outlived SIGKILL. Its address is held rather than freed;
		// say so, because the jail is no longer "cleaned up".
		log.Printf("[host-agent] recovery: %s ghost survived the force-kill: %v", sandboxID, err)
	}
	return true, err
}

// adoptPending commits the probed VM of the held entry was to vms[]. Not when
// that very entry is gone by now: another path adopted the VM, or is ending it,
// and an answer from before says nothing about what is held since. trackVM goes
// FIRST: between dropPending and trackVM the sandbox would be in neither vms[]
// nor pendingVMs, and a sweep landing in that gap would kill it.
func adoptPending(id string, v *vmEntry, was *pendingVM) bool {
	adoptMu.Lock()
	defer adoptMu.Unlock()
	if now := pendingEntry(id); now == nil || now != was || now.ending {
		return false
	}
	vmsMu.Lock()
	_, tracked := vms[id]
	vmsMu.Unlock()
	if tracked {
		dropPending(id)
		return false
	}
	markAdoptedUnhydrated(id)
	trackVM(id, v)
	dropPending(id)
	rehydrateAdoptedVM(id)
	return true
}

// adoptHeldNow is for a command that needs a held VM now: one probe with a
// generous budget, then the adoption the retry loop would have done. After nil
// it is in vms[], unless something ended it meanwhile. ghost is the leftover of
// an earlier stop: not adopted, and the caller's or the retry loop's to end.
func adoptHeldNow(sandboxID, op string) (ghost *vmEntry, err error) {
	held := pendingEntry(sandboxID)
	v, err := entryFromDiskT(sandboxID, 10*time.Second)
	if err != nil {
		return nil, err
	}
	if isGhost(v) {
		return v, nil
	}
	if adoptPending(sandboxID, v, held) {
		if pid := findCHPidForSock(v.apiSock); pid > 0 {
			go watchCHByPid(sandboxID, pid, v.epoch)
		}
		log.Printf("[host-agent] sandbox %s: %s arrived while recovery was holding it; VMM answered (state=%s) → adopted inline", sandboxID, op, v.chState)
	}
	return nil, nil
}

// --- background re-adoption ----------------------------------------------

// pendingRetryLoop re-probes held VMs off the startup path, on the backoff in
// recovery.RetryPlan. Keeping every retry here is what lets recoverRunningVMs
// stay on its 2 s budget, which the deploy gate depends on.
func pendingRetryLoop(ctx context.Context) {
	for pass := 1; ; pass++ {
		wait, budget := recovery.RetryPlan(pass)
		t := time.NewTimer(wait)
		select {
		case <-ctx.Done():
			t.Stop()
			return
		case <-t.C:
		}
		pendingRetryOnce(budget)
		volCloseLeftOpen()
	}
}

func pendingRetryOnce(budget time.Duration) {
	ids := pendingIDs()
	if len(ids) == 0 {
		return
	}
	// One /proc walk for the whole pass, not one per held VM.
	sockIdx, lookupOK := scanCHProcs()
	// Every end goes through the stale reap: the VM's address, its TAP and its
	// volumes go back once it is gone, and nobody else would close the volumes
	// before the agent's next start. One it leaves alone (a command is on the
	// sandbox) is asked about again at the next pass.
	retryOne := func(id string) {
		// Another path may have adopted it already. Then it is a normal tracked
		// VM and nothing here applies.
		vmsMu.Lock()
		now := reportedVMLocked(id)
		vmsMu.Unlock()
		if now.vm != nil {
			return
		}
		p := pendingCopy(id)
		if p == nil {
			return
		}
		if p.ending {
			staleReap(id, now)
			return
		}
		pid := sockIdx[p.apiSock]
		if lookupOK && pid == 0 && !jailMayHaveCH(p.jailDir) {
			// The hypervisor died on its own while we were holding it, and is not
			// one that the walk passed over because its argv did not answer.
			log.Printf("[recover-retry] %s: CH exited while held → releasing ip=%s tap=%s", id, p.ip, p.tap)
			staleReap(id, now)
			return
		}
		v, err := entryFromDiskT(id, budget)
		if err == nil {
			if isGhost(v) {
				log.Printf("[recover-retry] %s answered state=%s, the leftover of a stop → ending it", id, v.chState)
				staleReap(id, now)
				return
			}
			if !adoptPending(id, v, now.pending) {
				return // a stop adopted it inline meanwhile, or somebody is ending it
			}
			if pid > 0 {
				go watchCHByPid(id, pid, v.epoch)
			}
			log.Printf("[recover-retry] %s adopted after %d attempts, held %s (state=%s ip=%s tap=%s)",
				id, p.attempts+1, time.Since(p.firstSeen).Round(time.Second), v.chState, v.ip, v.tapName)
			return
		}
		n := bumpPendingAttempts(id)
		if n == 0 {
			return // a stop or delete has it
		}
		if !recovery.PendingExpired(time.Since(p.firstSeen)) {
			log.Printf("[recover-retry] %s still unreachable (attempt %d, budget %s, held %s): %v",
				id, n, budget, time.Since(p.firstSeen).Round(time.Second), err)
			return
		}
		// Alive but has not answered for PendingMaxHeld: a genuinely wedged
		// VMM. Bound the RAM, TAP and IP leak instead of holding it forever.
		log.Printf("[recover-retry] %s still unreachable after %d attempts over %s (%v) → force-killing the wedged VMM",
			id, n, time.Since(p.firstSeen).Round(time.Second), err)
		captureErr(fmt.Errorf("wedged VMM force-killed after %d recovery retries: %w", n, err),
			"pendingRetry", map[string]string{"sandbox": id})
		staleReap(id, now)
	}
	sem := make(chan struct{}, pendingRetryParallel)
	var wg sync.WaitGroup
	for _, id := range ids {
		wg.Add(1)
		sem <- struct{}{}
		go func(id string) {
			defer guard("pendingRetry")
			defer wg.Done()
			defer func() { <-sem }()
			retryOne(id)
		}(id)
	}
	wg.Wait()
}

// ── Sandboxes with a command in flight ──────────────────────────────────────
//
// The CP's disk reaper decides what is orphaned from its own view, and a spawn
// in progress looks exactly like an orphan to it: the jail dir exists and its
// files are written, but no VM is live yet. Deleting it mid-flight produced
//
//	sandbox.restore_clone failed: open …/snap/config.json:
//	no such file or directory
//
// on prod 2026-08-10, and it is the same shape as the CAS temp-file race, the
// restoreClone jail cleanup and the stale-binary roll found the same day: two
// components with different ideas of what "in use" means, and the destructive
// one acting on its own.
//
// The host is the only party that knows what it is doing right now, so it holds
// the answer. Marked at the single command-dispatch choke point (handle()), not
// inside each spawn path — a registry that guards some entry points and not
// others looks correct and silently fails on the one that was missed.
var (
	sbxBusyMu sync.Mutex
	sbxBusy   = map[string]int{} // sandboxID → in-flight command count
)

// markSandboxBusy holds a sandbox against the reaper. Refcounted: two commands
// for one sandbox must not have the first to finish clear the second's hold.
func markSandboxBusy(id string) {
	if id == "" {
		return
	}
	sbxBusyMu.Lock()
	sbxBusy[id]++
	sbxBusyMu.Unlock()
}

// clearSandboxBusy releases one hold, deleting the entry at zero so the map
// cannot grow without bound across the agent's lifetime.
func clearSandboxBusy(id string) {
	if id == "" {
		return
	}
	sbxBusyMu.Lock()
	if n := sbxBusy[id] - 1; n > 0 {
		sbxBusy[id] = n
	} else {
		delete(sbxBusy, id)
	}
	sbxBusyMu.Unlock()
}

// sandboxBusy reports whether any command is currently executing on this
// sandbox. Fail-safe direction: an unknown id reads false, so this can only ever
// DELAY a reap by one heartbeat, never suppress one for ever.
func sandboxBusy(id string) bool {
	sbxBusyMu.Lock()
	defer sbxBusyMu.Unlock()
	return sbxBusy[id] > 0
}

// sandboxBusyElsewhere reports whether a command OTHER THAN THE CALLER is
// executing on this sandbox. handle() marks the caller busy at the dispatch
// choke point, so the caller always owns one hold and sandboxBusy() is useless
// from inside a handler — it can never read false.
//
// This exists for sandbox.delete, which destroys the sandbox's on-disk homes.
// See the note at that call site: the CP stamps deleted_at when a command times
// out, NOT only when work has stopped, so a delete can legitimately arrive
// while a restore_clone is still running on this host.
func sandboxBusyElsewhere(id string) bool {
	if id == "" {
		return false
	}
	sbxBusyMu.Lock()
	defer sbxBusyMu.Unlock()
	return sbxBusy[id] > 1
}

// vmLifecycleOps are the commands that bring a sandbox's VM up: from the moment
// one is dispatched until it returns, the VM it is building is not the control
// plane's to kill. Kept in step with STALE_DEFER_OPS (apps/api, api/hosts.ts),
// which holds the same ids back on the control plane's side.
var vmLifecycleOps = map[string]bool{
	"sandbox.create":              true,
	"sandbox.start":               true,
	"sandbox.resume":              true,
	"sandbox.restore":             true,
	"sandbox.restore_from_backup": true,
	"sandbox.restore_clone":       true,
	"sandbox.resize_boot":         true,
	"sandbox.clone":               true,
}

// vmTeardownOps take a sandbox's VM down and save its volumes on the way: the
// final commit of every mount, the VM stopped, the devices closed. A stale
// reap of the same sandbox does that work again in parallel, and its commits,
// begun with the guest still up, then freeze a guest the teardown has already
// stopped (vsock gone: seconds per mount) while that mount's close waits, so
// the control plane keeps the volume closed to new mounts (volume_flushing).
// The teardown holds the reap off like a boot does. Kept in step with
// STALE_DEFER_OPS (apps/api, api/hosts.ts).
var vmTeardownOps = map[string]bool{
	"sandbox.delete":  true,
	"sandbox.stop":    true,
	"sandbox.archive": true,
}

// bootHoldFallback bounds a boot hold whose command carries no deadline (an
// older control plane, or a command that did not arrive through the poll loop).
const bootHoldFallback = 10 * time.Minute

var (
	sbxBootingMu  sync.Mutex
	sbxBootingSeq uint64
	sbxBooting    = map[string]map[uint64]time.Time{} // sandboxID → hold token → held until
)

// bootHoldUntil is when c stops holding its sandbox against the stale reap: the
// control plane's own deadline for the command (cmdExecDeadline). Past it the
// control plane has failed the command and settled the row without this host,
// so the VM it was building is the stale list's to reclaim again.
//
// The hold MUST end on its own. Commands run with no cancellation (dispatch-
// HostCommand), so a handler wedged in a remount or a materialize returns only
// once something kills its CH, and the stale reap is that something: a hold
// that lasted as long as the handler would keep a VM, its TAP, IP, capacity and
// open volume generation alive for good while another host boots the sandbox.
func bootHoldUntil(c hostCommand) time.Time {
	if d, ok := cmdExecDeadline(c); ok {
		return d
	}
	return time.Now().Add(bootHoldFallback)
}

// holdBootAgainstStaleReap holds a sandbox against the heartbeat's stale reap
// until `until` or until release is called, whichever comes first, while a
// vmLifecycleOps command builds its VM. Holds stack: each is released on its own.
func holdBootAgainstStaleReap(id string, until time.Time) (release func()) {
	if id == "" {
		return func() {}
	}
	sbxBootingMu.Lock()
	sbxBootingSeq++
	tok := sbxBootingSeq
	if sbxBooting[id] == nil {
		sbxBooting[id] = map[uint64]time.Time{}
	}
	sbxBooting[id][tok] = until
	sbxBootingMu.Unlock()
	return func() {
		// Before the hold goes: a stale verdict still on its way was about the
		// sandbox as it was before this command (applyStaleList).
		vmsMu.Lock()
		if v := vms[id]; v != nil {
			v.commands++
		}
		vmsMu.Unlock()
		sbxBootingMu.Lock()
		delete(sbxBooting[id], tok)
		if len(sbxBooting[id]) == 0 {
			delete(sbxBooting, id)
		}
		sbxBootingMu.Unlock()
	}
}

// bootHold reports whether a command that brings this sandbox's VM up is
// running here (held) and, if so, whether every such command is past its
// deadline (expired). Like sandboxBusy a hold can only delay a reap, never
// cancel one: the control plane names a stale sandbox on every beat until it is
// gone, and an expired hold delays nothing.
func bootHold(id string, now time.Time) (held, expired bool) {
	sbxBootingMu.Lock()
	defer sbxBootingMu.Unlock()
	hs := sbxBooting[id]
	if len(hs) == 0 {
		return false, false
	}
	for _, until := range hs {
		if now.Before(until) {
			return true, false
		}
	}
	return true, true
}

// firstHoldEnds is when the first of the holds on id ends (false: there is none).
func firstHoldEnds(id string) (first time.Time, ok bool) {
	sbxBootingMu.Lock()
	defer sbxBootingMu.Unlock()
	for _, until := range sbxBooting[id] {
		if !ok || until.Before(first) {
			first, ok = until, true
		}
	}
	return first, ok
}

// sandboxBooting reports whether a live (unexpired) boot hold covers id.
func sandboxBooting(id string) bool {
	held, expired := bootHold(id, time.Now())
	return held && !expired
}

// reportedVM is the VM a heartbeat reports for a sandbox, as it was then: the
// tracked one with the commands that had ended on it, or the one held for
// re-adoption. The answer can come after that VM was stopped and another booted,
// or after a new start was answered with it, and says nothing about either.
type reportedVM struct {
	vm       *vmEntry
	commands uint64
	pending  *pendingVM
}

// reportedVMLocked is a sandbox's reportedVM now. Requires vmsMu.
func reportedVMLocked(id string) reportedVM {
	if v := vms[id]; v != nil {
		return reportedVM{vm: v, commands: v.commands}
	}
	pendingMu.Lock()
	defer pendingMu.Unlock()
	return reportedVM{pending: pendingVMs[id]}
}

// staleReapWireVersion (heartbeat staleReapV) tells the control plane that this
// agent reaps the VM the heartbeat reported and no later one, and syncs a GPU
// guest first. Only then does it name a stopped sandbox with GPUs as stale
// (api/hosts.ts staleAmong): an older agent goes by the sandbox id alone.
const staleReapWireVersion = 1

// stillStale reports whether a stale verdict on what the heartbeat reported
// still holds: the sandbox has the same VM, and no boot or teardown is on it.
func stillStale(id string, reported reportedVM) bool {
	vmsMu.Lock()
	defer vmsMu.Unlock()
	return stillStaleLocked(id, reported)
}

// stillStaleLocked is stillStale with vmsMu held. A start holds the sandbox
// before it looks for a VM to answer with, and that look needs vmsMu: one that
// is not seen here finds no VM once the caller has untracked it. The hold is
// read first, because its release counts the command before it lets go.
func stillStaleLocked(id string, reported reportedVM) bool {
	return !sandboxBooting(id) && reportedVMLocked(id) == reported
}

// staleReapFence takes the sandbox's lifecycle fence (lockSnapLifecycle) for a
// reap, so a start that comes meanwhile waits until the VM's TAP, address and
// volumes are done with. It never waits for the fence itself: whoever has it
// is working on the sandbox, and the next beat asks again. Except a command
// past its deadline: it may be wedged with the fence in hand, and killing its
// VM is what frees it (bootHoldUntil).
func staleReapFence(id string) (unlock func(), ok bool) {
	mu := getSnapStagingLock(id)
	if mu.TryLock() {
		return mu.Unlock, true
	}
	if _, expired := bootHold(id, time.Now()); expired {
		return func() {}, true
	}
	log.Printf("[host-agent] %s: NOT reaping, its lifecycle fence is taken (re-checked next beat)", id)
	return nil, false
}

// staleReap is volReapStaleVM; a variable so the stale-list guard can be tested
// without a VM.
var staleReap = volReapStaleVM

// applyStaleList reaps the sandboxes the control plane says this host no longer
// owns, except one this host is in the middle of booting.
//
// Prod node-5, 2026-10-29: sandbox.start resumed sbx_01M63SFM… at 13:07:51 and
// was remounting its volumes when the 13:08:04 beat listed it as stale. The reap
// committed its volumes and killed the VM under the start; the remount hit a
// closed vsock and the start failed with volume_mount_failed. Whatever made the
// row stale (a delete accepted mid-start, a failed-start flip) is answered after
// the boot by the boot's own completion or the queued command, and the control
// plane names the sandbox again on the next beat, so skipping is a deferral.
//
// reported is what the beat this list answers said of each: one that has
// changed since waits for the next beat too.
func applyStaleList(ids []string, reported map[string]reportedVM) {
	now := time.Now()
	for _, sid := range ids {
		switch held, expired := bootHold(sid, now); {
		case held && !expired:
			log.Printf("[host-agent] heartbeat: control plane says %s is stale — NOT reaping, a boot or teardown is in flight on it (re-checked next beat)", sid)
			continue
		case held:
			log.Printf("[host-agent] heartbeat: control plane says %s is stale — reaping UNDER a boot still running past the control plane's deadline for it (wedged handler?)", sid)
			captureErr(errStaleReapWedgedBoot,
				"stale-reap-wedged-boot", map[string]string{"host": hostID, "sandbox": sid})
		}
		if !stillStale(sid, reported[sid]) {
			log.Printf("[host-agent] heartbeat: control plane says %s is stale — NOT reaping, it was booted or torn down since this beat was sent (re-checked next beat)", sid)
			continue
		}
		log.Printf("[host-agent] heartbeat: control plane says %s is stale — reaping", sid)
		staleReap(sid, reported[sid])
	}
}

// errStaleReapWedgedBoot is the whole message on purpose (the page groups by
// message); the sandbox goes in the tags.
var errStaleReapWedgedBoot = errors.New("stale reap under a boot still running past the control plane's deadline for it")
