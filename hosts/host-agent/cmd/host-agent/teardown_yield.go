package main

import (
	"fmt"
	"log"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

// A DELETE LETS VMs THAT ARE COMING UP GO FIRST (PT_TEARDOWN_YIELD=1, host.env;
// off by default).
//
// A burst of creates on one host is often a burst of deletes too: a client
// creates 100 sandboxes, runs one command in each and deletes it, so the first
// sandboxes are deleted while the rest are still restoring. Prod us-east OVH
// host, 2026-12-26 15:36-16:38Z, 19 bursts of ~50 restores
// (restoreClone TOTAL lines joined with the deletes in flight on the host):
//
//   - a restore's attach= (meterBindTap, stageTapBindings, the bridge join) was
//     p50 2 / p90 10 ms (n=452) in the bursts whose deletes came after, and
//     p50 73 / p90 225 ms (n=500) in the bursts deleted during; per burst l2=
//     12-40 ms, meter= 1-29 ms and join= 2-56 ms at the median, each waiting
//     behind a teardown;
//   - a delete took p50 117-280 ms from its arrival to "stopped" on a quiet
//     host, p50 624-845 / p95 1218-1483 ms inside a burst.
//
// Every one of those waits is a delete's NETWORK teardown (teardownTAP): its
// `ip link del` holds RTNL while the kernel removes a bridge port, which the
// restores' tuntap add and bridge join need; its meter and anti-spoof releases
// run nft processes (15-30 ms each on a prod ruleset) under the two host-wide
// locks every start also takes (netlocks_create_first.go), and inside nft's own
// per-netns commit mutex. A delete's FILES go too: freeing a rootfs clone's
// extents is XFS refcount and log work next to the restores' own clones.
//
// With the flag, a delete that arrives while a VM is coming up on this host
// (a create, restore_clone, start, clone, restore or resize_boot in flight, or
// one finished less than teardownYieldSettle ago, which is when its first
// command arrives) does at once only what must be done at once, and defers the
// rest:
//
//   - AT ONCE, unchanged: the credential revocations, the volume final commit,
//     the hypervisor's kill and wait (its exit's CPU is PT_TEARDOWN_IDLE_WEIGHT's
//     business), the VM leaving vms[], and its jail leaving vms/ (a rename into
//     vms-trash, O(1)). Then the delete answers "deleted" exactly as before. The
//     VM's RAM and CPU are free the moment its hypervisor is reaped, and that is
//     what the control plane's capacity booking counts.
//   - DEFERRED: the TAP's teardown (link, fair-share classes, the meter's final
//     read, the anti-spoof bindings, the egress chain) and then the guest
//     address's return to the pool; and the jail's deletion, which the
//     jail-trash worker holds back the same way.
//
// A deferred teardown runs when no VM has been coming up for
// teardownYieldSettle, or once it has waited PT_TEARDOWN_YIELD_MAX_MS (default
// 5000), whichever is first, teardownYieldWorkers at a time, oldest first.
//
// What the wait holds, and why none of it can refuse a restore:
//   - the guest address stays out of the pool until its TAP is gone. The pool
//     is the host's whole window (65,534 addresses; allocIP walks it forward),
//     so a few hundred held for seconds change no allocation. A resume that
//     wants exactly that address runs its teardown first (claimGuestIP).
//   - the TAP stays on the bridge, dead (its hypervisor holds no fd), with its
//     anti-spoof elements: the L2 reconcile keeps a bridge port's own elements
//     and counts it covered (l2iso.Reconcile), as it does today in the seconds a
//     burst's teardowns already take. The bridge takes 1024 ports, so a delete
//     defers only while fewer than teardownYieldMaxPending wait and the bridge
//     has fewer than teardownYieldPortCeiling ports; past either, it tears down
//     inline as today. A VM that needs the same TAP name (pt-tap-<cid> after the
//     control plane reuses a cid) runs its teardown first (claimDeferredTeardown
//     in createTapLink, setupTAPDetached, prepareTapNetwork); the orphan TAP
//     sweep leaves a pending one alone.
//   - the jail's bytes stay on disk in vms-trash. The control plane books disk
//     by sandbox row, so a deleted row's share is free at once; the host's own
//     disk guard reads statfs, and a burst sandbox's clone holds only the blocks
//     it wrote (its rootfs shares the template's extents).
//
// The agent's shutdown runs every pending teardown before it exits
// (flushDeferredTeardowns). Each pending TAP also has a record on disk
// (teardown-held/<tap>): after a crash, or a shutdown cut short, the next agent
// tears every recorded TAP down before its poll loop starts
// (recoverHeldTeardowns), so no address it hands out can meet a dead TAP's
// address-keyed peer elements or egress rules; its pool is rebuilt from live
// hypervisors, and the boot sweep empties vms-trash.
const (
	envTeardownYield      = "PT_TEARDOWN_YIELD"
	envTeardownYieldMaxMs = "PT_TEARDOWN_YIELD_MAX_MS"
)

// teardownYieldOn reports PT_TEARDOWN_YIELD=1, read at each delete.
func teardownYieldOn() bool { return strings.TrimSpace(os.Getenv(envTeardownYield)) == "1" }

const (
	teardownYieldDefaultMax = 5 * time.Second
	teardownYieldMinMax     = 250 * time.Millisecond
	teardownYieldMaxMax     = 60 * time.Second
	// teardownYieldSettle: a restore answers, the control plane commits the
	// create and the client's first command arrives ~50-170 ms later (prod OVH
	// 12-26, restore end to the exec's arrival on the host, burst medians).
	teardownYieldSettle = 300 * time.Millisecond
	// teardownYieldWorkers deferred teardowns run at once.
	teardownYieldWorkers = 4
	// teardownYieldMaxPending deferred network teardowns at most; a delete past
	// it tears down inline.
	teardownYieldMaxPending = 128
	// teardownYieldPortCeiling bridge ports at most for a delete to defer: the
	// bridge refuses its 1025th port ("Exchange full", see sweepOrphanTaps).
	teardownYieldPortCeiling = 768
)

// teardownYieldMaxDelay is PT_TEARDOWN_YIELD_MAX_MS, clamped, or the default.
func teardownYieldMaxDelay() time.Duration {
	v := strings.TrimSpace(os.Getenv(envTeardownYieldMaxMs))
	if v == "" {
		return teardownYieldDefaultMax
	}
	ms, err := strconv.Atoi(v)
	if err != nil || ms <= 0 {
		return teardownYieldDefaultMax
	}
	d := time.Duration(ms) * time.Millisecond
	if d < teardownYieldMinMax {
		return teardownYieldMinMax
	}
	if d > teardownYieldMaxMax {
		return teardownYieldMaxMax
	}
	return d
}

// ── VMs coming up ────────────────────────────────────────────────────────────

// bringUpOps are the commands that bring a VM up for a caller who waits on it,
// counted for their whole run. restore_from_backup and unarchive are left out:
// each spends tens of seconds to minutes fetching before its VM starts, and
// would hold every delete on the host to the full bound for none of it.
var bringUpOps = map[string]bool{
	"sandbox.create": true, "sandbox.restore_clone": true, "sandbox.start": true,
	"sandbox.clone": true, "sandbox.restore": true, "sandbox.resize_boot": true,
}

var bringUps struct {
	mu       sync.Mutex
	n        int
	lastDone time.Time
}

// noteBringUpStart and noteBringUpDone count op in and out (drain.go's command
// tracking calls both for every command).
func noteBringUpStart(op string) {
	if !bringUpOps[op] {
		return
	}
	bringUps.mu.Lock()
	bringUps.n++
	bringUps.mu.Unlock()
}

func noteBringUpDone(op string) {
	if !bringUpOps[op] {
		return
	}
	bringUps.mu.Lock()
	if bringUps.n > 0 {
		bringUps.n--
	}
	bringUps.lastDone = time.Now()
	bringUps.mu.Unlock()
	kickTeardownYield()
}

// bringUpQuiet reports whether no VM is coming up and none finished within
// teardownYieldSettle, and the VMs in flight.
func bringUpQuiet(now time.Time) (quiet bool, inFlight int) {
	bringUps.mu.Lock()
	defer bringUps.mu.Unlock()
	return bringUps.n == 0 && now.Sub(bringUps.lastDone) >= teardownYieldSettle, bringUps.n
}

// ── the deferred teardowns ───────────────────────────────────────────────────

// deferredTeardown is one deleted VM's network teardown and address release.
type deferredTeardown struct {
	sandboxID string
	tap       string
	ip        string
	ipIdx     int // pool index of ip, -1 when it is not a pool address
	queued    time.Time
	started   bool
	done      chan struct{}
}

var tdy struct {
	mu    sync.Mutex
	queue []*deferredTeardown          // not started, oldest first
	byTap map[string]*deferredTeardown // queued or running
	byIP  map[int]*deferredTeardown    // queued or running
	once  sync.Once
	kick  chan struct{}
}

// deferredIPs are the pool indices a deferred teardown still holds, guarded by
// ipMu: allocIP never hands one out, whatever else let go of usedIPs.
var deferredIPs = map[int]bool{}

func kickTeardownYield() {
	tdy.mu.Lock()
	k := tdy.kick
	tdy.mu.Unlock()
	if k == nil {
		return
	}
	select {
	case k <- struct{}{}:
	default:
	}
}

// guestIPIndex is the pool index of a 10.42.X.Y address, or -1.
func guestIPIndex(ip string) int {
	var hi, lo int
	if n, _ := fmt.Sscanf(ip, "10.42.%d.%d", &hi, &lo); n != 2 || hi < 0 || hi > 255 || lo < 0 || lo > 255 {
		return -1
	}
	return (hi << 8) | lo
}

// bridgePortCount is the bridge's port count, a var for tests. -1 when unread.
var bridgePortCount = func() int {
	ports, err := bridgePorts()
	if err != nil {
		return -1
	}
	return len(ports)
}

// teardownYieldDecide reports whether a delete arriving now defers its network
// teardown, and why (for the perf line).
func teardownYieldDecide() (bool, string) {
	if !teardownYieldOn() {
		return false, "off"
	}
	quiet, inFlight := bringUpQuiet(time.Now())
	if quiet {
		return false, "quiet"
	}
	tdy.mu.Lock()
	pending := len(tdy.byTap)
	tdy.mu.Unlock()
	if pending >= teardownYieldMaxPending {
		return false, fmt.Sprintf("pending=%d", pending)
	}
	if ports := bridgePortCount(); ports < 0 || ports >= teardownYieldPortCeiling {
		return false, fmt.Sprintf("ports=%d", ports)
	}
	return true, fmt.Sprintf("bringups=%d", inFlight)
}

// deferTeardown queues a deleted VM's TAP teardown and address release. The
// address is already out of the pool (usedIPs) and stays there.
func deferTeardown(sandboxID, tap, ip string) {
	j := &deferredTeardown{sandboxID: sandboxID, tap: tap, ip: ip, ipIdx: guestIPIndex(ip),
		queued: time.Now(), done: make(chan struct{})}
	if j.ipIdx >= 0 {
		ipMu.Lock()
		deferredIPs[j.ipIdx] = true
		usedIPs[j.ipIdx] = true
		ipMu.Unlock()
	}
	tdy.once.Do(func() {
		tdy.mu.Lock()
		tdy.kick = make(chan struct{}, 1)
		tdy.mu.Unlock()
		go func() { defer guard("teardownYield"); teardownYieldWorker() }()
	})
	if tap != "" {
		writeHeldTeardown(j)
	}
	tdy.mu.Lock()
	if tdy.byTap == nil {
		tdy.byTap, tdy.byIP = map[string]*deferredTeardown{}, map[int]*deferredTeardown{}
	}
	tdy.queue = append(tdy.queue, j)
	if tap != "" {
		tdy.byTap[tap] = j
	}
	if j.ipIdx >= 0 {
		tdy.byIP[j.ipIdx] = j
	}
	tdy.mu.Unlock()
	kickTeardownYield()
}

// takeLocked removes j from the queue and marks it started. Caller holds tdy.mu.
func (j *deferredTeardown) takeLocked() {
	for i, q := range tdy.queue {
		if q == j {
			tdy.queue = append(tdy.queue[:i], tdy.queue[i+1:]...)
			break
		}
	}
	j.started = true
}

// runDeferredTeardown does what teardownVM would have: the TAP, then the address.
// The job leaves the registry and wakes its claimers however the TAP's teardown
// ends: a start waiting on it in claim must never wait for ever. behindStarts:
// the queue's own run lets queued starts go first on the network locks; a start
// that claimed it (claim) is the start, and takes them in the plain order.
func runDeferredTeardown(j *deferredTeardown, why string, behindStarts bool) {
	t0 := time.Now()
	var tNet time.Duration
	defer func() {
		if j.tap != "" {
			removeHeldTeardown(j.tap)
		}
		tdy.mu.Lock()
		if tdy.byTap[j.tap] == j {
			delete(tdy.byTap, j.tap)
		}
		if tdy.byIP[j.ipIdx] == j {
			delete(tdy.byIP, j.ipIdx)
		}
		tdy.mu.Unlock()
		if j.ipIdx >= 0 {
			ipMu.Lock()
			delete(deferredIPs, j.ipIdx)
			delete(usedIPs, j.ipIdx)
			ipMu.Unlock()
		}
		close(j.done)
		_, inFlight := bringUpQuiet(time.Now())
		log.Printf("[perf] %s teardown-deferred waited=%dms net=%dms why=%s bringups=%d (released ip=%s tap=%s)",
			j.sandboxID, t0.Sub(j.queued).Milliseconds(), tNet.Milliseconds(), why, inFlight, j.ip, j.tap)
	}()
	switch {
	case j.tap == "":
	case behindStarts:
		teardownTAPBehindStarts(j.tap)
	default:
		teardownTAP(j.tap)
	}
	tNet = time.Since(t0)
}

// claim runs j now if nothing has started it, else waits for whoever has.
func (j *deferredTeardown) claim(why string) {
	tdy.mu.Lock()
	if j.started {
		tdy.mu.Unlock()
		<-j.done
		return
	}
	j.takeLocked()
	tdy.mu.Unlock()
	runDeferredTeardown(j, why, false)
}

// claimDeferredTeardown runs the pending teardown of tap, if any, before a VM
// takes that TAP name: a teardown left for later must never reach a new VM's
// TAP.
func claimDeferredTeardown(tap string) {
	if tap == "" {
		return
	}
	tdy.mu.Lock()
	j := tdy.byTap[tap]
	tdy.mu.Unlock()
	if j != nil {
		j.claim("claimed-tap")
	}
}

// claimDeferredTeardownIP is claimDeferredTeardown for a guest address a
// resume asks for by name.
func claimDeferredTeardownIP(ip string) {
	idx := guestIPIndex(ip)
	if idx < 0 {
		return
	}
	tdy.mu.Lock()
	j := tdy.byIP[idx]
	tdy.mu.Unlock()
	if j != nil {
		j.claim("claimed-ip")
	}
}

// deferredTeardownPending reports whether tap's teardown is still to run.
func deferredTeardownPending(tap string) bool {
	tdy.mu.Lock()
	defer tdy.mu.Unlock()
	return tdy.byTap[tap] != nil
}

// nextDeferredTeardown takes the oldest teardown that may run now, or reports
// how long to wait (wait < 0: the queue is empty).
func nextDeferredTeardown(now time.Time) (j *deferredTeardown, why string, wait time.Duration) {
	tdy.mu.Lock()
	defer tdy.mu.Unlock()
	if len(tdy.queue) == 0 {
		return nil, "", -1
	}
	head := tdy.queue[0]
	max := teardownYieldMaxDelay()
	age := now.Sub(head.queued)
	quiet, _ := bringUpQuiet(now)
	switch {
	case quiet:
		why = "quiet"
	case age >= max:
		why = "max-wait"
	}
	if why != "" {
		head.takeLocked()
		return head, why, 0
	}
	wait = max - age
	if wait > 50*time.Millisecond {
		wait = 50 * time.Millisecond // VMs coming up finish without a kick to this loop's timer
	}
	return nil, "", wait
}

// teardownYieldWorker runs the queue for the life of the agent.
func teardownYieldWorker() {
	sem := make(chan struct{}, teardownYieldWorkers)
	for {
		// A slot first, then a job: a job is taken (started) only when it runs,
		// so a start that needs it meanwhile runs it itself (claim) instead of
		// waiting for a slot behind other teardowns.
		sem <- struct{}{}
		j, why, wait := nextDeferredTeardown(time.Now())
		if j == nil {
			<-sem
			tdy.mu.Lock()
			k := tdy.kick
			tdy.mu.Unlock()
			if wait < 0 {
				<-k
				continue
			}
			select {
			case <-k:
			case <-time.After(wait):
			}
			continue
		}
		go func(j *deferredTeardown, why string) {
			defer func() { <-sem }()
			defer guard("teardownYieldRun")
			runDeferredTeardown(j, why, true)
		}(j, why)
	}
}

// flushDeferredTeardowns runs every pending teardown now (the agent is going
// down), teardownYieldWorkers at a time, for at most timeout. Returns how many
// it ran.
func flushDeferredTeardowns(why string, timeout time.Duration) int {
	tdy.mu.Lock()
	var all []*deferredTeardown
	for _, j := range tdy.byTap {
		all = append(all, j)
	}
	for _, j := range tdy.byIP {
		if j.tap == "" {
			all = append(all, j)
		}
	}
	tdy.mu.Unlock()
	if len(all) == 0 {
		return 0
	}
	var wg sync.WaitGroup
	sem := make(chan struct{}, teardownYieldWorkers)
	for _, j := range all {
		wg.Add(1)
		sem <- struct{}{}
		go func(j *deferredTeardown) {
			defer wg.Done()
			defer func() { <-sem }()
			j.claim(why)
		}(j)
	}
	done := make(chan struct{})
	go func() { wg.Wait(); close(done) }()
	select {
	case <-done:
		log.Printf("[host-agent] %s: ran %d deferred teardown(s)", why, len(all))
	case <-time.After(timeout):
		log.Printf("[host-agent] %s: deferred teardowns still running after %s; the next agent's TAP sweep and reconciles finish them", why, timeout)
	}
	return len(all)
}

// ── the held TAPs on disk ────────────────────────────────────────────────────

func heldTeardownDir() string { return filepath.Join(dataRoot, "teardown-held") }

// heldTapRe is a TAP name this agent makes (and a safe file name).
var heldTapRe = regexp.MustCompile(`^pt-(tap|clo|fork)-[0-9]+$`)

// writeHeldTeardown records a pending TAP teardown on disk, for the next agent
// if this one goes before the queue runs it. Best effort: without the record a
// crash leaves the TAP to the orphan sweep, as before.
func writeHeldTeardown(j *deferredTeardown) {
	if !heldTapRe.MatchString(j.tap) {
		return
	}
	if err := os.MkdirAll(heldTeardownDir(), 0o700); err != nil {
		return
	}
	_ = os.WriteFile(filepath.Join(heldTeardownDir(), j.tap), []byte(j.sandboxID+" "+j.ip+"\n"), 0o600)
}

func removeHeldTeardown(tap string) {
	if heldTapRe.MatchString(tap) {
		_ = os.Remove(filepath.Join(heldTeardownDir(), tap))
	}
}

// recoverHeldTeardowns tears down every TAP a previous agent held back and did
// not get to, before this agent's poll loop starts any VM: the link, its
// fair-share classes, its meter counter, its anti-spoof and peer elements and
// its egress chain, exactly as the queue would have. A TAP some process still
// holds open is left alone (it cannot be a deleted VM's). Returns how many it
// tore down.
func recoverHeldTeardowns() int {
	ents, err := os.ReadDir(heldTeardownDir())
	if err != nil || len(ents) == 0 {
		return 0
	}
	inUse, ok := tapsInUse()
	if !ok {
		log.Printf("[host-agent] teardown-held: /proc unreadable; leaving %d held TAP(s) to the orphan sweep", len(ents))
		return 0
	}
	n := 0
	for _, e := range ents {
		tap := e.Name()
		if !heldTapRe.MatchString(tap) {
			continue
		}
		if !inUse[tap] {
			teardownTAP(tap)
			n++
		}
		removeHeldTeardown(tap)
	}
	if n > 0 {
		log.Printf("[host-agent] teardown-held: tore down %d TAP(s) a previous agent held back", n)
	}
	return n
}

// ── sandbox.delete's call into teardownVM ────────────────────────────────────

// deleteTeardownPlan is one sandbox.delete's call into teardownVM (stopVM):
// whether it defers, and what the teardown spent, for the delete's perf line.
type deleteTeardownPlan struct {
	deferNet bool      // the TAP and the address go to the deferred queue
	start    time.Time // when the delete's teardown began
	tracked  bool      // the VM was in vms[]
	deferred bool      // a deferred teardown was queued
	kill     time.Duration
	net      time.Duration // the TAP's teardown and the address after the kill (0 when deferred)
	files    time.Duration // the jail's removal, or its rename into vms-trash
}

// deleteTeardownPlans: sandbox id -> its delete's plan, from planDeleteTeardown
// until teardownVM takes it. The delete holds the sandbox's lifecycle lock and
// has checked that no other command works on it, so the next teardownVM of this
// id is its own stopVM.
var deleteTeardownPlans sync.Map

// planDeleteTeardown registers the plan the delete's stopVM will follow.
func planDeleteTeardown(sandboxID string, deferNet bool) *deleteTeardownPlan {
	p := &deleteTeardownPlan{deferNet: deferNet, start: time.Now()}
	deleteTeardownPlans.Store(sandboxID, p)
	return p
}

// takeDeleteTeardownPlan is teardownVM's: the delete's plan, or a plain one
// (inline, recorded nowhere) for every other caller. A keepDisk teardown (a
// stop) never defers.
func takeDeleteTeardownPlan(sandboxID string, keepDisk bool) *deleteTeardownPlan {
	if v, ok := deleteTeardownPlans.LoadAndDelete(sandboxID); ok {
		p := v.(*deleteTeardownPlan)
		if keepDisk {
			p.deferNet = false
		}
		return p
	}
	return &deleteTeardownPlan{start: time.Now()}
}

// dropDeleteTeardownPlan forgets a plan teardownVM did not take.
func dropDeleteTeardownPlan(sandboxID string) { deleteTeardownPlans.Delete(sandboxID) }

// ── the jail's files ─────────────────────────────────────────────────────────

// trashDeletedJail moves a deleted sandbox's jail out of vms/ into vms-trash
// (O(1) on the same filesystem), where jailTrashLoop deletes it. A jail that is
// not vms/<sbx id>, or that cannot be renamed, is removed inline as before.
func trashDeletedJail(sandboxID, jailDir string) error {
	want := filepath.Join(dataRoot, "vms", sandboxID)
	if !sbxDirRe.MatchString(sandboxID) || filepath.Clean(jailDir) != want {
		return os.RemoveAll(jailDir)
	}
	if _, err := os.Lstat(want); err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return os.RemoveAll(want)
	}
	trash := filepath.Join(dataRoot, jailTrashDirName)
	if err := os.MkdirAll(trash, chPerVMPrivateDirPerm()); err != nil {
		return os.RemoveAll(want)
	}
	dst := filepath.Join(trash, sandboxID+"."+strconv.FormatInt(time.Now().UnixNano(), 10))
	if err := os.Rename(want, dst); err != nil {
		return os.RemoveAll(want)
	}
	kickJailTrash()
	return nil
}

// tombstoneTrashedAt is when a sbx tombstone (<id>.<unixnano>) was trashed;
// ok=false for any other name.
func tombstoneTrashedAt(name string) (time.Time, bool) {
	i := strings.LastIndexByte(name, '.')
	if i < 0 || !jailTombstoneRe.MatchString(name) {
		return time.Time{}, false
	}
	ns, err := strconv.ParseInt(name[i+1:], 10, 64)
	if err != nil {
		return time.Time{}, false
	}
	return time.Unix(0, ns), true
}

// awaitTeardownTurn holds a jail-trash deletion while VMs are coming up, for
// at most PT_TEARDOWN_YIELD_MAX_MS after since. A no-op without the flag.
func awaitTeardownTurn(since time.Time) {
	if !teardownYieldOn() {
		return
	}
	max := teardownYieldMaxDelay()
	for {
		now := time.Now()
		if quiet, _ := bringUpQuiet(now); quiet || now.Sub(since) >= max {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
}
