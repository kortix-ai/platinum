package nodefs

import (
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"sync/atomic"
	"testing"
	"time"
)

// The recall of a host client's lease that guest leases rest on, as
// another host sees it (lease_linux.go waiter): these run on the sharedfs
// rig (NODEFS_SHAREDFS_BIN).

// otherHostsFirstWrites leases n directories to g's relay, one at a time,
// and times host b's first create in each: the create waits for host a's
// client to release its lease, which waits for the guest's lease to end.
// The guest sees each new file at once.
func otherHostsFirstWrites(t *testing.T, g *guest, bmnt string, n int) []time.Duration {
	t.Helper()
	var took []time.Duration
	for i := 0; i < n; i++ {
		d := leasedDir(t, g, fmt.Sprintf("r%d", i))
		for j := 0; j < 3; j++ {
			if err := writeFile(filepath.Join(d, fmt.Sprintf("f%d", j)), []byte("guest"), 0o644); err != nil {
				t.Fatal(err)
			}
		}
		if err := lstatErr(filepath.Join(d, "new")); err == nil {
			t.Fatal("new exists before host b made it")
		}
		rel, _ := filepath.Rel(g.mnt, d)
		other := filepath.Join(bmnt, rel)
		for wait := time.Now().Add(10 * time.Second); ; {
			if _, err := os.Stat(filepath.Join(other, "f2")); err == nil {
				break
			}
			if time.Now().After(wait) {
				t.Fatalf("host b never saw %s", rel)
			}
			time.Sleep(20 * time.Millisecond)
		}
		if g.relay.Leases().Held == 0 {
			t.Fatalf("round %d: the relay holds no lease before host b's create", i)
		}
		t0 := time.Now()
		if err := os.WriteFile(filepath.Join(other, "new"), []byte("host b"), 0o644); err != nil {
			t.Fatal(err)
		}
		took = append(took, time.Since(t0))
		if err := lstatErr(filepath.Join(d, "new")); err != nil {
			t.Fatalf("round %d: the guest's lookup after host b's create returned: %v", i, err)
		}
	}
	return took
}

func durStats(ds []time.Duration) string {
	s := append([]time.Duration(nil), ds...)
	sort.Slice(s, func(i, j int) bool { return s[i] < s[j] })
	r := func(d time.Duration) time.Duration { return d.Round(100 * time.Microsecond) }
	return fmt.Sprintf("median %v, p90 %v, max %v (n=%d)", r(s[len(s)/2]), r(s[len(s)*9/10]), r(s[len(s)-1]), len(s))
}

// Another host's first create in a directory a guest leases: how long it
// waits (logged; it ran 20 ms or more longer when the hub only polled the
// host client every 50 ms).
func TestAnotherHostsFirstWriteToALeasedDir(t *testing.T) {
	start := sharedfsRig(t)
	a, b := start("a"), start("b")
	g := mountGuest(t, newTestHub(), Options{Root: a.mnt})
	took := otherHostsFirstWrites(t, g, b.mnt, 20)
	t.Logf("host b's first create in a leased directory: %s", durStats(took))
}

// The hub hears of a recall when it happens, not at its next poll of the
// host client: with the keeper asking only to renew (as it does while
// recalls are pushed), host b's create still waits only for the guest.
// Without the waiter it waits for the next renewal (hundreds of ms).
func TestRecallIsPushedToTheHub(t *testing.T) {
	start := sharedfsRig(t)
	a, b := start("a"), start("b")
	testKeeperRenewOnly.Store(true)
	defer testKeeperRenewOnly.Store(false)
	g := mountGuest(t, newTestHub(), Options{Root: a.mnt})
	took := otherHostsFirstWrites(t, g, b.mnt, 8)
	t.Logf("host b's first create in a leased directory: %s", durStats(took))
	sort.Slice(took, func(i, j int) bool { return took[i] < took[j] })
	if m := took[len(took)/2]; m > 100*time.Millisecond {
		t.Errorf("host b's create took %v (median): the recall waited for a poll", m)
	}
}

// A MKDIR in a leased directory, granted on the parent's host client
// lease, gets nothing if that lease was recalled meanwhile: the recall
// does not wait for a guest lease it did not see, so one granted on it
// later could outlive the release, and the guest would not find what
// another host makes there.
func TestNoGrantOnAHostLeaseBeingRecalled(t *testing.T) {
	start := sharedfsRig(t)
	a, b := start("a"), start("b")
	g := mountGuest(t, newTestHub(), Options{Root: a.mnt})
	d := leasedDir(t, g, "p")
	rel, _ := filepath.Rel(g.mnt, d)
	other := filepath.Join(b.mnt, rel)
	for wait := time.Now().Add(10 * time.Second); ; {
		if _, err := os.Stat(other); err == nil {
			break
		}
		if time.Now().After(wait) {
			t.Fatalf("host b never saw %s", rel)
		}
		time.Sleep(20 * time.Millisecond)
	}
	tab := g.sess.leaseTab()
	bDone := make(chan error, 1)
	var fired atomic.Bool
	hook := func(p, key string) {
		if filepath.Base(p) != "child" || !fired.CompareAndSwap(false, true) {
			return
		}
		// Host b's create recalls host a's lease; wait until the hub has
		// taken the key off (it is recalling the leases it saw).
		go func() { bDone <- os.WriteFile(filepath.Join(other, "x"), []byte("b"), 0o644) }()
		for wait := time.Now().Add(5 * time.Second); time.Now().Before(wait); time.Sleep(time.Millisecond) {
			tab.mu.Lock()
			k := tab.keys[key]
			tab.mu.Unlock()
			if k == nil {
				return
			}
		}
		t.Error("the hub never took the key off")
	}
	testGrantKeyHook.Store(&hook)
	defer testGrantKeyHook.Store(nil)
	if err := os.Mkdir(filepath.Join(d, "child"), 0o755); err != nil {
		t.Fatal(err)
	}
	testGrantKeyHook.Store(nil)
	if !fired.Load() {
		t.Fatal("the MKDIR was not granted on the parent's host lease")
	}
	if err := <-bDone; err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(other, "child", "y"), []byte("b"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := lstatErr(filepath.Join(d, "child", "y")); err != nil {
		t.Errorf("the guest's lookup of child/y after host b made it: %v (leases %+v)", err, g.relay.Leases())
	}
}
