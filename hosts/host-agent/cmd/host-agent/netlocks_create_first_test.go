package main

import (
	"fmt"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/l2iso"
)

// slowNftHost stands in for a prod host: every nft PROCESS takes hold (a prod
// host's 15-30 ms per process), the native netlink batches a start uses take
// none. Everything it changes is put back when the test ends.
func slowNftHost(t *testing.T, hold time.Duration) {
	t.Helper()
	prevMeterNft, prevRun, prevScript := meterNft, runNft, runNftScript
	prevNativeMeter, prevNativeTap, prevAbsent := tryNativeMeterBind, tryNativeTapBindings, tryEgressChainAbsent
	prevNetDir, prevOn, prevData := netClassDir, netLocksCreateFirst.Load(), dataRoot
	meter.Lock()
	prevByTap, prevOwner := meter.byTap, meter.owner
	meter.byTap, meter.owner = map[string]*meterBinding{}, map[string]string{}
	meter.Unlock()
	l2Mu.Lock()
	prevManaged := managedTaps
	managedTaps = map[string]struct{}{}
	l2Mu.Unlock()
	t.Cleanup(func() {
		l2Mu.Lock()
		managedTaps = prevManaged
		l2Mu.Unlock()
		select { // the stagings' wake for the flood guard
		case <-floodPinWake:
		default:
		}
		meterNft, runNft, runNftScript = prevMeterNft, prevRun, prevScript
		tryNativeMeterBind, tryNativeTapBindings, tryEgressChainAbsent = prevNativeMeter, prevNativeTap, prevAbsent
		netClassDir, dataRoot = prevNetDir, prevData
		netLocksCreateFirst.Store(prevOn)
		meter.Lock()
		meter.byTap, meter.owner = prevByTap, prevOwner
		meter.Unlock()
	})
	dataRoot = t.TempDir()
	netClassDir = t.TempDir() // no TAP link exists, so teardown deletes none
	meterNft = func(stdin string, args ...string) ([]byte, error) {
		time.Sleep(hold)
		if strings.Contains(strings.Join(args, " "), "list counter") {
			return nil, fmt.Errorf("gone") // no final to spool
		}
		return nil, nil
	}
	runNft = func(args ...string) ([]byte, error) {
		time.Sleep(hold)
		return []byte(`{"nftables":[]}`), nil
	}
	runNftScript = func(string) ([]byte, error) { time.Sleep(hold); return nil, nil }
	tryNativeMeterBind = func(*meterBinding) error { return nil }
	tryNativeTapBindings = func(string, []tapBindingAdd) error { return nil }
	tryEgressChainAbsent = func(string) bool { return true }
}

func ip4(i int) string { return fmt.Sprintf("10.42.%d.%d", 20+i/200, 1+i%200) }

// startNet is a VM start's two host-wide critical sections: the meter bind and
// the bridge staging (restoreClone's attach=, setupTAP, a resume).
func startNet(i int) {
	tap := fmt.Sprintf("pt-clo-%d", i)
	meterBindTap(fmt.Sprintf("sbx_%026d", i), tap, ip4(i))
	stageTapBindings(tap, l2iso.Binding{IP: ip4(i), MAC: fmt.Sprintf("02:fc:00:00:%02x:%02x", i/256, i%256)})
}

// startBehindTeardowns times one start issued while n teardowns of running
// VMs are queued on the same locks.
func startBehindTeardowns(t *testing.T, n int) time.Duration {
	t.Helper()
	for i := 0; i < n; i++ {
		startNet(i)
	}
	var wg sync.WaitGroup
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func(i int) { defer wg.Done(); teardownTAPBehindStarts(fmt.Sprintf("pt-clo-%d", i)) }(i)
	}
	time.Sleep(10 * time.Millisecond) // the teardowns are queued on the meter lock
	t0 := time.Now()
	startNet(1000)
	took := time.Since(t0)
	wg.Wait()
	return took
}

// Prod us-east c100 burst, 2026-12-14 06:33Z: once the burst's first deletes
// reached a host, every restore's attach= waited 250-1235 ms behind the queue
// of TAP teardowns. With flags.net_locks_create_first a start waits for at most
// the teardown step already holding each lock.
func TestNetLocksStartGoesAheadOfQueuedTeardowns(t *testing.T) {
	const hold = 25 * time.Millisecond
	const n = 12
	slowNftHost(t, hold)
	netLocksCreateFirst.Store(true)
	took := startBehindTeardowns(t, n)
	// Each teardown holds the meter lock for two nft processes (2 x hold) and
	// l2Mu for one (hold). Behind all of them FIFO: ~n x 2 x hold = 600 ms.
	// Ahead of them: at most the meter step and the l2 step already inside.
	if took > 8*hold {
		t.Fatalf("a start behind %d queued teardowns waited %v with the flag on: want at most %v (one teardown step per lock)", n, took, 8*hold)
	}
	meter.Lock()
	left := len(meter.byTap)
	meter.Unlock()
	if left != 1 {
		t.Fatalf("after %d teardowns and one start the meter holds %d bindings, want 1 (every teardown still ran)", n, left)
	}
	t.Logf("flag on: the start waited %v behind %d queued teardowns", took.Round(time.Millisecond), n)
}

// Flag off: the order is the plain mutex's, and a start waits for the queue.
// This is the baseline the flag removes, and the old behaviour the flag keeps.
func TestNetLocksFlagOffKeepsTheQueueOrder(t *testing.T) {
	const hold = 25 * time.Millisecond
	const n = 12
	slowNftHost(t, hold)
	netLocksCreateFirst.Store(false)
	took := startBehindTeardowns(t, n)
	if took < time.Duration(n/2)*2*hold {
		t.Fatalf("flag off: a start behind %d queued teardowns waited only %v; the plain order makes it wait for most of them", n, took)
	}
	t.Logf("flag off: the start waited %v behind %d queued teardowns", took.Round(time.Millisecond), n)
}

// The yield is bounded: a stream of starts that never lets up cannot hold a
// teardown off for longer than netLockMaxYield, and the lock is never held by
// two callers at once.
func TestNetLocksTeardownYieldIsBoundedAndExclusive(t *testing.T) {
	prevOn, prevMax := netLocksCreateFirst.Load(), netLockMaxYield
	t.Cleanup(func() { netLocksCreateFirst.Store(prevOn); netLockMaxYield = prevMax })
	netLocksCreateFirst.Store(true)
	netLockMaxYield = 150 * time.Millisecond
	var m createFirstMutex
	var inside, overlap atomic.Int32
	enter := func() {
		if inside.Add(1) != 1 {
			overlap.Add(1)
		}
		time.Sleep(time.Millisecond)
		inside.Add(-1)
	}
	stop := make(chan struct{})
	var starts sync.WaitGroup
	for w := 0; w < 4; w++ {
		starts.Add(1)
		go func() {
			defer starts.Done()
			for {
				select {
				case <-stop:
					return
				default:
				}
				m.LockStart()
				enter()
				m.Unlock()
			}
		}()
	}
	time.Sleep(5 * time.Millisecond)
	t0 := time.Now()
	m.LockBehindStarts()
	enter()
	m.Unlock()
	took := time.Since(t0)
	close(stop)
	starts.Wait()
	if took > netLockMaxYield+200*time.Millisecond {
		t.Fatalf("a teardown behind an endless stream of starts waited %v, want about netLockMaxYield (%v)", took, netLockMaxYield)
	}
	if overlap.Load() != 0 {
		t.Fatalf("%d entries overlapped: the lock admitted two holders at once", overlap.Load())
	}
}

// The heartbeat's field switches the order; a CP that does not send it leaves
// the order as it was.
func TestNetLocksHeartbeatField(t *testing.T) {
	prev := netLocksCreateFirst.Load()
	t.Cleanup(func() { netLocksCreateFirst.Store(prev) })
	on, off := true, false
	netLocksCreateFirst.Store(false)
	noteNetLocksCreateFirst(&on)
	if !netLocksCreateFirst.Load() || netLocksLabel() != "first" {
		t.Fatal("netLocksCreateFirst=true did not switch the order on")
	}
	noteNetLocksCreateFirst(nil)
	if !netLocksCreateFirst.Load() {
		t.Fatal("a beat without the field switched the order off")
	}
	noteNetLocksCreateFirst(&off)
	if netLocksCreateFirst.Load() || netLocksLabel() != "fifo" {
		t.Fatal("netLocksCreateFirst=false did not switch the order off")
	}
}

// Only a VM that is going away lets starts go first: its own start's cleanup
// (a stale TAP before setupTAP, a failed start or resume) keeps the plain
// order, so a start never waits behind other starts for its own teardown.
func TestNetLocksOnlyGoingAwayTeardownsYield(t *testing.T) {
	main := srcOf(t, "main.go")
	for _, decl := range []string{"func teardownVM(", "func reapStaleVM(", "func releaseDeadVM("} {
		fn := funcBody(t, main, decl)
		if !strings.Contains(fn, "teardownTAPBehindStarts(v.tapName)") || strings.Contains(fn, "teardownTAP(v.tapName)") {
			t.Errorf("%s must tear its TAP down behind queued starts (teardownTAPBehindStarts)", decl)
		}
	}
	for _, file := range []string{"snapshot.go", "pause.go", "network.go", "recovery_pending.go", "reaper.go"} {
		if strings.Contains(srcOf(t, file), "teardownTAPBehindStarts(") && file != "network.go" {
			t.Errorf("%s: a start, resume or sweep path tears a TAP down behind starts", file)
		}
	}
	// releaseDeadVM has two: a dead sandbox VM's and a dead warm-capture builder's (snapshot_warm.go),
	// both VMs going away.
	if n := strings.Count(main, "teardownTAPBehindStarts("); n != 5 {
		t.Errorf("main.go has %d teardownTAPBehindStarts calls, want 5 (teardownVM x2, reapStaleVM, releaseDeadVM x2)", n)
	}
}
