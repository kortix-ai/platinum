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
// If the VM still has a cloud-hypervisor process (vm_process.go) it is
// alive; keep the socket, keep its IP slot reserved, keep advertising it to
// the control plane, and re-probe in the background until it answers. The
// control plane stays the only authority on deletion (via the heartbeat's
// stale list). This file ends only two things: a hypervisor that has failed
// every re-probe for 30 minutes, which is genuinely wedged, and one that DID
// answer and proved itself the leftover of a stop (recovery.IsGhost). A failed
// probe alone never kills anything.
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

type pendingVM struct {
	apiSock   string
	jailDir   string
	tap       string
	ip        string
	mac       string // the guest NIC's MAC; "" when ip is unknown
	ipOct     int    // (hi<<8)|lo, 0 when the address could not be recovered
	firstSeen time.Time
	attempts  int
}

// A VM moves between pendingVMs, vms[] and endingVMs only while vmsMu is held, with
// pendingMu inside it: who holds vmsMu sees it in exactly one of them.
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

func isPendingRecovery(sandboxID string) bool { return pendingEntry(sandboxID) != nil }

// pendingEntry is the held entry itself (nil when absent), for a caller that
// must know the same one again after a probe (adopt).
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
		if b, err := procReadFileBounded(filepath.Join(chProcRoot, strconv.Itoa(pid), "cmdline")); err == nil {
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

// pendingBindings is the anti-spoof truth for the VMs that are on the bridge but not in
// vms[]: the ones held for recovery, and one that is ending while its TAP is up. Left
// out, each one's TAP read as an unaccounted bridge port and ensureAntispoof disarmed
// the whole host, which in turn failed the secrets health gate for every armed sandbox
// on it. Their TAP and address come from the hypervisor itself (newHeldVM), and the
// address is reserved for them, so binding it cannot hand another guest's address to
// this TAP. One without a known address is left out and still reads as uncovered:
// arming over its TAP would blackhole it. Requires vmsMu.
func pendingBindings() []pendingBinding {
	pendingMu.Lock()
	defer pendingMu.Unlock()
	out := make([]pendingBinding, 0, len(pendingVMs))
	add := func(id, tap, ip, mac string) {
		if tap != "" && ip != "" && mac != "" {
			out = append(out, pendingBinding{id: id, tap: tap, ip: ip, mac: mac})
		}
	}
	for id, p := range pendingVMs {
		add(id, p.tap, p.ip, p.mac)
	}
	for id, e := range endingVMs {
		if e.tapUp {
			add(id, e.tap, e.ip, e.mac)
		}
	}
	return out
}

type pendingBinding struct{ id, tap, ip, mac string }

// handleRecoveryFailure decides what to do with one sandbox whose startup
// probe failed, and returns 1 if it was held for retry. byVM is the look at this
// host's hypervisors that the caller took after the probes; one that was not sure
// is treated as "cannot prove death" and holds everything.
//
// A live hypervisor is ALWAYS held. This used to force-kill one whose jail
// carried stop-snap/stop-meta.json, on the theory that it was a botched
// pause. But a resume rewrites stop-meta and never removes it, so most running
// VMs carry one: on node-1 (2026-09-23) a restart under disk IO timed out all
// 57 probes and SIGKILLed the 37 healthy VMs that had resumed at least once.
// Ghost detection now happens only on evidence, when the probe answers
// (killIfGhost).
func handleRecoveryFailure(sandboxID string, probeErr error, byVM map[string][]int, sure bool) int {
	jailDir := filepath.Join(dataRoot, "vms", sandboxID)
	apiSock := filepath.Join(jailDir, "api.sock")
	pid := firstPid(byVM[sandboxID])
	// A look that was not sure must never be read as death.
	pidAlive := pid > 0 || !sure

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

// killIfGhost runs on a hypervisor that ANSWERED its probe, before it is
// adopted. It kills it only when the answer proves it is the leftover of a
// stop whose kill never landed (recovery.IsGhost: not Running, and a
// stop-meta written after this hypervisor launched). Such a ghost holds the
// rootfs flock, and the next resume would die with AlreadyLocked.
//
// was is the held entry that was probed (nil: it was not held). ghost reports whether
// the VM was judged a ghost (the caller must then not adopt it); err is non-nil when it
// may still run.
func killIfGhost(sandboxID string, v *vmEntry, was *pendingVM) (ghost bool, err error) {
	metaM := mtimeOf(filepath.Join(v.jailDir, "stop-snap", "stop-meta.json"))
	sockM := mtimeOf(v.apiSock)
	if !recovery.IsGhost(v.chState, metaM, sockM) {
		return false, nil
	}
	log.Printf("[host-agent] recovery: %s answered state=%s and its stop-meta (%s) postdates its api.sock (%s) → force-killing the ghost",
		sandboxID, v.chState, metaM.UTC().Format(time.RFC3339Nano), sockM.UTC().Format(time.RFC3339Nano))
	err = endVM(sandboxID, true, "the leftover of a stop", func(now reportedVM) bool { return now == reportedVM{pending: was} })
	if err != nil {
		log.Printf("[host-agent] recovery: %s ghost survived the force-kill: %v", sandboxID, err)
	}
	return true, err
}

// adopt puts a VM that has answered its probe on the books. was is the held entry that
// was probed, nil for a VM this agent had lost track of. Not when the sandbox has
// anything else by now: another path has adopted the VM, or is ending it, and an answer
// from before says nothing about what is here since.
func adopt(sandboxID string, v *vmEntry, was *pendingVM) bool {
	vmsMu.Lock()
	ok := reportedVMLocked(sandboxID) == reportedVM{pending: was} && endingVMs[sandboxID] == nil
	if ok {
		markAdoptedUnhydrated(sandboxID)
		trackVMLocked(sandboxID, v)
	}
	vmsMu.Unlock()
	if ok {
		keepIP(v.ip)
		go watchAdoptedVM(sandboxID, v.epoch, endingEvery)
		rehydrateAdoptedVM(sandboxID)
	}
	return ok
}

// errStillHeld: recovery holds the VM, and nothing can be asked of it yet.
var errStillHeld = errors.New("pending recovery adoption")

// adoptHeldNow is for a command that needs a held VM now: one probe with a generous
// budget, then what the retry loop would have done with the answer. No VM and no
// error: it was the leftover of an earlier stop, and has ended.
func adoptHeldNow(sandboxID, op string, held *pendingVM) (*vmEntry, error) {
	v, err := entryFromDiskT(sandboxID, 10*time.Second)
	if err != nil {
		log.Printf("[host-agent] sandbox %s: %s arrived while recovery is still holding it and the VMM did not answer (%v); "+
			"refusing the wedged verdict and letting adoption finish", sandboxID, op, err)
		return nil, errStillHeld
	}
	if ghost, err := killIfGhost(sandboxID, v, held); ghost {
		return nil, err
	}
	if adopt(sandboxID, v, held) {
		log.Printf("[host-agent] sandbox %s: %s arrived while recovery was holding it; VMM answered (state=%s) → adopted inline", sandboxID, op, v.chState)
		return v, nil
	}
	// The retry loop has adopted it meanwhile, or is ending it.
	vmsMu.Lock()
	defer vmsMu.Unlock()
	if v = vms[sandboxID]; v == nil {
		return nil, errStillHeld
	}
	return v, nil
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
	}
}

func pendingRetryOnce(budget time.Duration) {
	held := pendingSnapshot()
	if len(held) == 0 {
		return
	}
	// One /proc walk for the whole pass, not one per held VM.
	byVM, sure := scanVMs()
	retryOne := func(id string, p *pendingVM) {
		still := func(now reportedVM) bool { return now == reportedVM{pending: p} }
		if sure && allDying(byVM[id]) {
			// The hypervisor died on its own while we were holding it.
			if err := endVMWithin(id, true, "it died while it was held", still, chTermGrace); err == nil && !vmEnding(id) {
				log.Printf("[recover-retry] %s: CH exited while held → released ip=%s tap=%s", id, p.ip, p.tap)
			}
			return
		}
		if pendingEntry(id) != p {
			return // adopted, or taken down, since the pass began
		}
		n := bumpPendingAttempts(id)
		v, err := entryFromDiskT(id, budget)
		if err == nil {
			if ghost, _ := killIfGhost(id, v, p); ghost || !adopt(id, v, p) {
				return
			}
			log.Printf("[recover-retry] %s adopted after %d attempts, held %s (state=%s ip=%s tap=%s)",
				id, n, time.Since(p.firstSeen).Round(time.Second), v.chState, v.ip, v.tapName)
			return
		}
		if !recovery.PendingExpired(time.Since(p.firstSeen)) {
			log.Printf("[recover-retry] %s still unreachable (attempt %d, budget %s, held %s): %v",
				id, n, budget, time.Since(p.firstSeen).Round(time.Second), err)
			return
		}
		if pendingEntry(id) != p {
			return // a stop or delete has it
		}
		// Alive but has not answered for PendingMaxHeld: a genuinely wedged
		// VMM. Bound the RAM, TAP and IP leak instead of holding it forever.
		log.Printf("[recover-retry] %s still unreachable after %d attempts over %s (%v) → force-killing the wedged VMM",
			id, n, time.Since(p.firstSeen).Round(time.Second), err)
		captureErr(fmt.Errorf("wedged VMM force-killed after %d recovery retries: %w", n, err),
			"pendingRetry", map[string]string{"sandbox": id})
		if err := endVM(id, true, "no answer for too long", still); err != nil {
			log.Printf("[recover-retry] %s: %v", id, err)
		}
	}
	sem := make(chan struct{}, pendingRetryParallel)
	var wg sync.WaitGroup
	for id, p := range held {
		wg.Add(1)
		sem <- struct{}{}
		go func() {
			defer guard("pendingRetry")
			defer wg.Done()
			defer func() { <-sem }()
			retryOne(id, p)
		}()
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
