package main

import (
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/l2iso"
)

// yieldFixture isolates the deferred-teardown state, the address pool, the data
// root and nft for one test, and counts the TAP teardowns that reach nft (each
// one lists the bridge table to find its bindings).
type yieldFixture struct {
	mu     sync.Mutex
	events []string
}

func newYieldFixture(t *testing.T, maxMs string) *yieldFixture {
	t.Helper()
	t.Setenv(envTeardownYield, "1")
	t.Setenv(envTeardownYieldMaxMs, maxMs)
	waitYieldIdle(t)
	resetYieldState()
	f := &yieldFixture{}
	prevData, prevNft, prevClass, prevPorts := dataRoot, runNft, netClassDir, bridgePortCount
	dataRoot = t.TempDir()
	netClassDir = t.TempDir() // no link exists: delLinkIfPresent runs no `ip`
	bridgePortCount = func() int { return 10 }
	runNft = func(args ...string) ([]byte, error) {
		f.mu.Lock()
		defer f.mu.Unlock()
		if strings.Join(args, " ") == "-j list table bridge "+l2iso.BridgeTable {
			f.events = append(f.events, "teardown-nft")
		}
		return nil, nil
	}
	ipMu.Lock()
	prevUsed := usedIPs
	usedIPs = map[int]bool{}
	ipMu.Unlock()
	t.Cleanup(func() {
		waitYieldIdle(t)
		resetYieldState()
		dataRoot, runNft, netClassDir, bridgePortCount = prevData, prevNft, prevClass, prevPorts
		ipMu.Lock()
		usedIPs = prevUsed
		ipMu.Unlock()
	})
	return f
}

func (f *yieldFixture) teardownNftReads() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	n := 0
	for _, e := range f.events {
		if e == "teardown-nft" {
			n++
		}
	}
	return n
}

func (f *yieldFixture) event(e string) {
	f.mu.Lock()
	f.events = append(f.events, e)
	f.mu.Unlock()
}

func (f *yieldFixture) eventList() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.events...)
}

// waitYieldIdle waits for the worker to finish what a previous test queued.
func waitYieldIdle(t *testing.T) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for {
		tdy.mu.Lock()
		n := len(tdy.byTap) + len(tdy.byIP)
		tdy.mu.Unlock()
		if n == 0 || time.Now().After(deadline) {
			return
		}
		flushDeferredTeardowns("test cleanup", 5*time.Second)
	}
}

func resetYieldState() {
	tdy.mu.Lock()
	tdy.queue = nil
	tdy.byTap, tdy.byIP = map[string]*deferredTeardown{}, map[int]*deferredTeardown{}
	tdy.mu.Unlock()
	bringUps.mu.Lock()
	bringUps.n, bringUps.lastDone = 0, time.Time{}
	bringUps.mu.Unlock()
	ipMu.Lock()
	deferredIPs = map[int]bool{}
	ipMu.Unlock()
}

// deadVM is a tracked VM whose hypervisor is a sleep that exits on SIGTERM.
func deadVM(t *testing.T, id, tap, ip string) *vmEntry {
	t.Helper()
	jail := filepath.Join(dataRoot, "vms", id)
	if err := os.MkdirAll(jail, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(jail, "rootfs.ext4"), []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command("sleep", "30")
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = cmd.Process.Kill() })
	if idx := guestIPIndex(ip); idx >= 0 {
		ipMu.Lock()
		usedIPs[idx] = true
		ipMu.Unlock()
	}
	return &vmEntry{cmd: cmd, jailDir: jail, tapName: tap, ip: ip}
}

// deleteTeardownForTest is sandbox.delete's teardown of the VM, as the handler
// runs it (TestTeardownYieldDeleteHandlerPlansItsStop pins the handler to it).
func deleteTeardownForTest(id string) (*deleteTeardownPlan, bool, string) {
	yield, why := teardownYieldDecide()
	p := planDeleteTeardown(id, yield)
	func() {
		defer dropDeleteTeardownPlan(id)
		stopVM(id)
	}()
	return p, yield, why
}

// The handler decides, plans its stopVM with that decision and then stops: the
// order deleteTeardownForTest runs.
func TestTeardownYieldDeleteHandlerPlansItsStop(t *testing.T) {
	body := sourceCase(t, "sandbox.delete")
	order := []string{"teardownYieldDecide()", "planDeleteTeardown(p.SandboxID, yield)", "defer dropDeleteTeardownPlan(p.SandboxID)",
		"stopVM(p.SandboxID)", "trashDeletedJail(p.SandboxID", "removeSandboxLocalArtifacts(p.SandboxID)"}
	at := -1
	for _, call := range order {
		i := strings.Index(body, call)
		if i < 0 || i < at {
			t.Fatalf("sandbox.delete: %q missing or out of order (want %v)", call, order)
		}
		at = i
	}
}

func ipUsed(idx int) bool {
	ipMu.Lock()
	defer ipMu.Unlock()
	return usedIPs[idx]
}

func yieldWaitFor(t *testing.T, within time.Duration, what string, cond func() bool) time.Duration {
	t.Helper()
	t0 := time.Now()
	for !cond() {
		if time.Since(t0) > within {
			t.Fatalf("%s: not within %v", what, within)
		}
		time.Sleep(10 * time.Millisecond)
	}
	return time.Since(t0)
}

func yieldTrashEntries(t *testing.T) []string {
	t.Helper()
	ents, _ := os.ReadDir(filepath.Join(dataRoot, jailTrashDirName))
	var out []string
	for _, e := range ents {
		out = append(out, e.Name())
	}
	return out
}

// THE CHANGE: a delete that arrives while a VM is coming up returns once its
// hypervisor is reaped and its jail has left vms/. Its TAP's nft and ip work
// and its address's return to the pool wait until the VM is up, then run.
func TestTeardownYieldHoldsTheTAPAndAddressWhileAVMComesUp(t *testing.T) {
	f := newYieldFixture(t, "60000")
	const id, tap, ip = "sbx_YIELDA", "pt-clo-1234", "10.42.4.210"
	idx := guestIPIndex(ip)
	noteBringUpStart("sandbox.restore_clone")
	withVMs(t, map[string]*vmEntry{id: deadVM(t, id, tap, ip)}, func() {
		vt, yield, why := deleteTeardownForTest(id)
		if !yield || !vt.deferred {
			t.Fatalf("a delete beside a restore in flight tore down inline (yield=%v deferred=%v why=%s)", yield, vt.deferred, why)
		}
		if n := f.teardownNftReads(); n != 0 {
			t.Fatalf("the TAP's teardown ran %d nft read(s) while a VM was coming up", n)
		}
		if !ipUsed(idx) {
			t.Fatal("the address went back to the pool before its TAP was torn down")
		}
		if _, err := os.Stat(filepath.Join(dataRoot, "vms", id)); !os.IsNotExist(err) {
			t.Fatalf("the jail is still in vms/ (%v)", err)
		}
		if tr := yieldTrashEntries(t); len(tr) != 1 || !strings.HasPrefix(tr[0], id+".") {
			t.Fatalf("vms-trash holds %v, want one tombstone of %s", tr, id)
		}
		if _, ok := tracked(id); ok {
			t.Fatal("the VM is still tracked")
		}
		if !deferredTeardownPending(tap) {
			t.Fatal("no teardown pending for the TAP")
		}
		// Still held a while later: nothing has finished coming up.
		time.Sleep(teardownYieldSettle + 200*time.Millisecond)
		if f.teardownNftReads() != 0 || !ipUsed(idx) {
			t.Fatal("the teardown ran while the restore was still in flight")
		}
		noteBringUpDone("sandbox.restore_clone")
		took := yieldWaitFor(t, 10*time.Second, "the held teardown", func() bool { return !deferredTeardownPending(tap) && !ipUsed(idx) })
		if took < teardownYieldSettle-20*time.Millisecond {
			t.Fatalf("the teardown ran %v after the restore finished, before the %v settle", took, teardownYieldSettle)
		}
		if f.teardownNftReads() != 1 {
			t.Fatalf("the TAP's bindings were read %d times by its teardown, want 1", f.teardownNftReads())
		}
	})
}

// Without the flag, and with it on a quiet host, a delete is what it was: the
// TAP and the address go before it returns.
func TestTeardownYieldInlineWhenOffOrQuiet(t *testing.T) {
	for _, tc := range []struct {
		name, flag string
		bringUp    bool
		why        string
	}{
		{"off, a VM coming up", "0", true, "off"},
		{"on, quiet host", "1", false, "quiet"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newYieldFixture(t, "60000")
			t.Setenv(envTeardownYield, tc.flag)
			const id, tap, ip = "sbx_YIELDB", "pt-clo-1300", "10.42.5.20"
			if tc.bringUp {
				noteBringUpStart("sandbox.create")
				defer noteBringUpDone("sandbox.create")
			}
			withVMs(t, map[string]*vmEntry{id: deadVM(t, id, tap, ip)}, func() {
				vt, yield, why := deleteTeardownForTest(id)
				if yield || vt.deferred || why != tc.why {
					t.Fatalf("yield=%v deferred=%v why=%q, want inline for %q", yield, vt.deferred, why, tc.why)
				}
				if f.teardownNftReads() != 1 {
					t.Fatalf("the TAP's teardown ran %d times before the delete returned, want 1", f.teardownNftReads())
				}
				if ipUsed(guestIPIndex(ip)) {
					t.Fatal("the address is still held after an inline teardown")
				}
				if _, err := os.Stat(filepath.Join(dataRoot, "vms", id)); !os.IsNotExist(err) {
					t.Fatalf("the jail is still on disk (%v)", err)
				}
				if tr := yieldTrashEntries(t); len(tr) != 0 {
					t.Fatalf("an inline delete trashed %v", tr)
				}
			})
		})
	}
}

// The wait is bounded: a host whose VMs never stop coming up still frees every
// TAP and address within PT_TEARDOWN_YIELD_MAX_MS.
func TestTeardownYieldWaitIsBounded(t *testing.T) {
	f := newYieldFixture(t, "400")
	const id, tap, ip = "sbx_YIELDC", "pt-clo-1400", "10.42.5.120"
	noteBringUpStart("sandbox.start")
	defer noteBringUpDone("sandbox.start")
	withVMs(t, map[string]*vmEntry{id: deadVM(t, id, tap, ip)}, func() {
		t0 := time.Now() // the job is queued after this, inside the delete
		if _, yield, _ := deleteTeardownForTest(id); !yield {
			t.Fatal("did not defer")
		}
		yieldWaitFor(t, 10*time.Second, "the bounded teardown", func() bool { return !deferredTeardownPending(tap) })
		if took := time.Since(t0); took < 400*time.Millisecond {
			t.Fatalf("ran %v after the delete began, with a VM still coming up: before its 400 ms bound", took)
		}
		if f.teardownNftReads() != 1 || ipUsed(guestIPIndex(ip)) {
			t.Fatal("the bounded teardown did not tear down and release")
		}
	})
}

// A new VM that takes a TAP name whose teardown is pending (a cold boot's
// pt-tap-<cid> after the control plane reuses the cid) runs that teardown
// first: the old VM's release must never land on the new VM's TAP.
func TestTeardownYieldANewTAPRunsThePendingTeardownFirst(t *testing.T) {
	f := newYieldFixture(t, "60000")
	const id, tap, ip = "sbx_YIELDD", "pt-tap-777", "10.42.6.7"
	noteBringUpStart("sandbox.create")
	defer noteBringUpDone("sandbox.create")
	withVMs(t, map[string]*vmEntry{id: deadVM(t, id, tap, ip)}, func() {
		if _, yield, _ := deleteTeardownForTest(id); !yield {
			t.Fatal("did not defer")
		}
	})
	if !deferredTeardownPending(tap) || f.teardownNftReads() != 0 {
		t.Fatal("the old TAP's teardown is not pending before the new VM takes the name")
	}
	prev := tapNet
	t.Cleanup(func() { tapNet = prev })
	tapNet.createLink = func(string) error { f.event("create-link"); return nil }
	tapNet.shape = func(string, string) error { return nil }
	tapNet.joinBridge = func(string) error { f.event("join"); return nil }
	tapNet.stageBindings = func(string, l2iso.Binding) { f.event("stage") }
	tapNet.releaseBindings = func(string) {}
	tapNet.clearEgress = func(string) {}
	tapNet.teardown = func(string) {}
	if le, pe := prepareTapNetwork("sbx_NEWVM", tap, "02:42:00:00:06:08", "10.42.6.8", nil, false); le != nil || pe != nil {
		t.Fatal(le, pe)
	}
	ev := f.eventList()
	first := -1
	for i, e := range ev {
		if e == "teardown-nft" {
			first = i
			break
		}
	}
	if first < 0 {
		t.Fatalf("the pending teardown never ran: %v", ev)
	}
	for _, e := range ev[:first] {
		if e == "create-link" || e == "stage" || e == "join" {
			t.Fatalf("the new VM's %s ran before the old TAP's teardown: %v", e, ev)
		}
	}
	if deferredTeardownPending(tap) {
		t.Fatal("still pending after the new TAP took the name")
	}
}

// Every other way a TAP is made claims its name first, before any link work:
// createTapLink (cold boots, setupTAP) and setupTAPDetached (restore_clone).
// Their link steps exec `ip`, so this reads their source rather than run them.
func TestTeardownYieldEveryTAPMakerClaimsFirst(t *testing.T) {
	fset := token.NewFileSet()
	file, err := parser.ParseFile(fset, "network.go", nil, 0)
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]bool{"createTapLink": false, "setupTAPDetached": false, "prepareTapNetwork": false}
	for _, d := range file.Decls {
		fn, ok := d.(*ast.FuncDecl)
		if !ok || fn.Body == nil {
			continue
		}
		if _, ok := want[fn.Name.Name]; !ok {
			continue
		}
		var calls []string
		ast.Inspect(fn.Body, func(n ast.Node) bool {
			if c, ok := n.(*ast.CallExpr); ok {
				if id, ok := c.Fun.(*ast.Ident); ok {
					calls = append(calls, id.Name)
				}
			}
			return true
		})
		claim, del := -1, -1
		for i, c := range calls {
			if c == "claimDeferredTeardown" && claim < 0 {
				claim = i
			}
			if (c == "delLinkIfPresent" || c == "meterReleaseTap") && del < 0 {
				del = i
			}
		}
		if claim < 0 || (del >= 0 && del < claim) {
			t.Errorf("%s: claimDeferredTeardown at call %d, first link step at %d: %v", fn.Name.Name, claim, del, calls)
		}
		want[fn.Name.Name] = true
	}
	for name, seen := range want {
		if !seen {
			t.Errorf("%s not found in network.go", name)
		}
	}
}

// A deferred address is never handed out, whatever else let go of usedIPs, and
// a resume that asks for it by name gets it once its teardown has run.
func TestTeardownYieldAddressStaysOutOfThePool(t *testing.T) {
	newYieldFixture(t, "60000")
	noteBringUpStart("sandbox.restore_clone")
	defer noteBringUpDone("sandbox.restore_clone")
	const ip = "10.42.7.10"
	idx := guestIPIndex(ip)
	ipMu.Lock()
	prevMin, prevMax, prevNext := ipSliceMin, ipSliceMax, nextIPNum
	ipSliceMin, ipSliceMax, nextIPNum = idx, idx+1, idx
	usedIPs[idx] = true
	ipMu.Unlock()
	t.Cleanup(func() {
		ipMu.Lock()
		ipSliceMin, ipSliceMax, nextIPNum = prevMin, prevMax, prevNext
		ipMu.Unlock()
	})
	deferTeardown("sbx_YIELDE", "pt-clo-1802", ip)
	ipMu.Lock()
	delete(usedIPs, idx) // e.g. a stopped-owner set emptied by releaseStoppedIPHold
	ipMu.Unlock()
	n, _, _, err := allocIP()
	if err != nil || n != idx+1 {
		t.Fatalf("allocIP = %d, %v; want the other address %d", n, err, idx+1)
	}
	if n, _, _, err := allocIP(); err == nil {
		t.Fatalf("allocIP handed out %d, the deferred address", n)
	}
	// A resume asking for the address by name runs the teardown first, from
	// its precheck on (pause.go claimGuestIP).
	_ = precheckResumeIP("sbx_RESUMER", ip)
	if deferredTeardownPending("pt-clo-1802") {
		t.Fatal("a resume's precheck of the address left its teardown pending")
	}
	if n, _, _, err := allocIP(); err != nil || n != idx {
		t.Fatalf("after its teardown the address is not free: %d, %v", n, err)
	}
}

// Past teardownYieldMaxPending waiting teardowns, or on a bridge near its 1024
// ports, a delete tears down inline: a dead TAP must not cost a live one its port.
func TestTeardownYieldCaps(t *testing.T) {
	newYieldFixture(t, "60000")
	noteBringUpStart("sandbox.restore_clone")
	defer noteBringUpDone("sandbox.restore_clone")
	if ok, why := teardownYieldDecide(); !ok {
		t.Fatalf("not deferring beside a restore: %s", why)
	}
	bridgePortCount = func() int { return teardownYieldPortCeiling }
	if ok, why := teardownYieldDecide(); ok || !strings.HasPrefix(why, "ports=") {
		t.Fatalf("deferred on a bridge with %d ports (%s)", teardownYieldPortCeiling, why)
	}
	bridgePortCount = func() int { return -1 }
	if ok, _ := teardownYieldDecide(); ok {
		t.Fatal("deferred with the bridge unread")
	}
	bridgePortCount = func() int { return 10 }
	for i := 0; i < teardownYieldMaxPending; i++ {
		deferTeardown(fmt.Sprintf("sbx_CAP%d", i), fmt.Sprintf("pt-clo-%d", 3000+i), "")
	}
	if ok, why := teardownYieldDecide(); ok || !strings.HasPrefix(why, "pending=") {
		t.Fatalf("deferred with %d pending (%s)", teardownYieldMaxPending, why)
	}
}

// A command's arrival and end are what open and close the window.
func TestTeardownYieldCountsBringUpCommands(t *testing.T) {
	newYieldFixture(t, "60000")
	if q, _ := bringUpQuiet(time.Now()); !q {
		t.Fatal("quiet host reads busy")
	}
	trackCommandStart(hostCommand{ID: "cmd_yield_del", Op: "sandbox.delete"})
	trackCommandDone(hostCommand{ID: "cmd_yield_del", Op: "sandbox.delete"})
	if q, _ := bringUpQuiet(time.Now()); !q {
		t.Fatal("a delete counted as a VM coming up")
	}
	c := hostCommand{ID: "cmd_yield_rc", Op: "sandbox.restore_clone"}
	trackCommandStart(c)
	if q, n := bringUpQuiet(time.Now()); q || n != 1 {
		t.Fatalf("restore_clone in flight: quiet=%v n=%d", q, n)
	}
	trackCommandDone(c)
	trackCommandDone(c) // a second done for the same command counts nothing
	bringUps.mu.Lock()
	done := bringUps.lastDone
	bringUps.mu.Unlock()
	if q, n := bringUpQuiet(done.Add(teardownYieldSettle - time.Millisecond)); q || n != 0 {
		t.Fatalf("just finished: quiet=%v n=%d, want busy for the settle", q, n)
	}
	if q, _ := bringUpQuiet(done.Add(teardownYieldSettle)); !q {
		t.Fatal("not quiet after the settle")
	}
}

// The jail's bytes wait too: jail-trash leaves a delete's tombstone alone while
// a VM is coming up, and deletes it once none is, or once it has waited
// PT_TEARDOWN_YIELD_MAX_MS since it was trashed.
func TestTeardownYieldJailTrashWaits(t *testing.T) {
	newYieldFixture(t, "60000")
	trash := filepath.Join(dataRoot, jailTrashDirName)
	if err := os.MkdirAll(trash, 0o700); err != nil {
		t.Fatal(err)
	}
	fresh := filepath.Join(trash, fmt.Sprintf("sbx_TRASHA.%d", time.Now().UnixNano()))
	if err := os.MkdirAll(fresh, 0o700); err != nil {
		t.Fatal(err)
	}
	noteBringUpStart("sandbox.restore_clone")
	done := make(chan struct{})
	go func() { sweepJailTrash(); close(done) }()
	time.Sleep(teardownYieldSettle)
	if _, err := os.Stat(fresh); err != nil {
		t.Fatalf("the tombstone went while a VM was coming up: %v", err)
	}
	noteBringUpDone("sandbox.restore_clone")
	select {
	case <-done:
	case <-time.After(10 * time.Second):
		t.Fatal("jail-trash still waiting after the VM came up")
	}
	if _, err := os.Stat(fresh); !os.IsNotExist(err) {
		t.Fatalf("the tombstone is still there: %v", err)
	}
	// Overdue: trashed a minute ago against a 5 s bound goes at once; the bound
	// runs from the trash, not from the sweep.
	t.Setenv(envTeardownYieldMaxMs, "5000")
	old := filepath.Join(trash, fmt.Sprintf("sbx_TRASHB.%d", time.Now().Add(-time.Minute).UnixNano()))
	if err := os.MkdirAll(old, 0o700); err != nil {
		t.Fatal(err)
	}
	noteBringUpStart("sandbox.restore_clone")
	defer noteBringUpDone("sandbox.restore_clone")
	t0 := time.Now()
	sweepJailTrash()
	if _, err := os.Stat(old); !os.IsNotExist(err) || time.Since(t0) > 2*time.Second {
		t.Fatalf("an overdue tombstone waited %v (%v)", time.Since(t0), err)
	}
}

// The agent's shutdown leaves nothing held: every pending teardown runs.
func TestTeardownYieldShutdownRunsEverything(t *testing.T) {
	f := newYieldFixture(t, "60000")
	noteBringUpStart("sandbox.restore_clone")
	defer noteBringUpDone("sandbox.restore_clone")
	for i := 0; i < 6; i++ {
		ip := fmt.Sprintf("10.42.8.%d", 10+i)
		ipMu.Lock()
		usedIPs[guestIPIndex(ip)] = true
		ipMu.Unlock()
		deferTeardown(fmt.Sprintf("sbx_SHUT%d", i), fmt.Sprintf("pt-clo-%d", 4000+i), ip)
	}
	if n := flushDeferredTeardowns("shutdown", 5*time.Second); n != 6 {
		t.Fatalf("flushed %d, want 6", n)
	}
	if f.teardownNftReads() != 6 {
		t.Fatalf("%d teardowns reached nft, want 6", f.teardownNftReads())
	}
	for i := 0; i < 6; i++ {
		if ipUsed(guestIPIndex(fmt.Sprintf("10.42.8.%d", 10+i))) {
			t.Fatalf("address %d still held after the shutdown flush", i)
		}
	}
}

// Every pending TAP has a record on disk until its teardown runs; a new agent
// tears down what a previous one left recorded (a crash, a shutdown cut short),
// whatever the TAP's age, and leaves names it does not make alone.
func TestTeardownYieldHeldTAPsSurviveTheAgent(t *testing.T) {
	f := newYieldFixture(t, "60000")
	noteBringUpStart("sandbox.restore_clone")
	defer noteBringUpDone("sandbox.restore_clone")
	deferTeardown("sbx_HELD1", "pt-clo-5001", "10.42.19.137")
	rec := filepath.Join(heldTeardownDir(), "pt-clo-5001")
	if b, err := os.ReadFile(rec); err != nil || string(b) != "sbx_HELD1 10.42.19.137\n" {
		t.Fatalf("no record for the held TAP: %q %v", b, err)
	}
	claimDeferredTeardown("pt-clo-5001")
	if _, err := os.Stat(rec); !os.IsNotExist(err) {
		t.Fatalf("the record outlived its teardown: %v", err)
	}
	// What a previous agent left: two records and a stray file.
	for _, name := range []string{"pt-clo-5002", "pt-tap-1000099", "not-a-tap"} {
		if err := os.WriteFile(filepath.Join(heldTeardownDir(), name), []byte("x\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	before := f.teardownNftReads()
	if n := recoverHeldTeardowns(); n != 2 {
		t.Fatalf("recovered %d held TAPs, want 2", n)
	}
	if got := f.teardownNftReads() - before; got != 2 {
		t.Fatalf("%d teardowns reached nft, want 2", got)
	}
	left, _ := os.ReadDir(heldTeardownDir())
	if len(left) != 1 || left[0].Name() != "not-a-tap" {
		t.Fatalf("left %v, want only the stray file", left)
	}
}

// Wiring the behaviour above depends on: the boot runs the held TAPs before the
// orphan sweep and the poll loop, the shutdown flushes after the drain, and the
// orphan sweep leaves a pending TAP to its queue.
func TestTeardownYieldAgentLifecycleIsWired(t *testing.T) {
	main := srcOf(t, "main.go")
	rec, sweep, poll := strings.Index(main, "\trecoverHeldTeardowns()"), strings.Index(main, "\tsweepOrphanTaps()\n"), strings.Index(main, "\tpollLoop(ctx)")
	if rec < 0 || sweep < rec || poll < sweep {
		t.Fatalf("boot order: recoverHeldTeardowns at %d, sweepOrphanTaps at %d, pollLoop at %d", rec, sweep, poll)
	}
	drain, flush := strings.Index(main, "drainInFlightCommands(inflightDrainTimeout)"), strings.Index(main, "flushDeferredTeardowns(\"shutdown\"")
	if drain < 0 || flush < drain {
		t.Fatalf("shutdown: flushDeferredTeardowns at %d, drain at %d", flush, drain)
	}
	sw := funcBody(t, srcOf(t, "reaper.go"), "func sweepOrphanTaps(")
	if p, del := strings.Index(sw, "deferredTeardownPending(name)"), strings.Index(sw, `"tuntap", "del"`); p < 0 || del < p {
		t.Fatal("sweepOrphanTaps must leave a pending TAP to its queue before it deletes anything")
	}
}
