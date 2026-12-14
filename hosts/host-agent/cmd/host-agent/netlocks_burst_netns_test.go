package main

import (
	"fmt"
	"os"
	"os/exec"
	"sort"
	"sync"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/l2iso"
)

// TestNetLocksBurstNetns measures a burst's VM starts (meterBindTap and
// stageTapBindings, the real code against the real nft) while TAP teardowns
// (meterReleaseTapBehindStarts and releaseTapBindingsBehindStarts) run on the
// same host, in a throwaway network namespace loaded with a host's ruleset, in
// both lock orders. Opt-in: the ruleset is a host's `nft list ruleset` (cgroupv2
// rules stripped: a netns has no such cgroups).
//
//	PT_NETLOCKS_RULESET=/path/ruleset.nft go test ./cmd/host-agent -run TestNetLocksBurstNetns -v
func TestNetLocksBurstNetns(t *testing.T) {
	if os.Getenv("PT_NETLOCKS_BURST_CHILD") == "1" {
		netLocksBurstChild(t)
		return
	}
	rs := os.Getenv("PT_NETLOCKS_RULESET")
	if rs == "" {
		t.Skip("set PT_NETLOCKS_RULESET to a host's ruleset to run")
	}
	if out, err := exec.Command("unshare", "-Urn", "true").CombinedOutput(); err != nil {
		t.Skipf("netns unavailable: %s", out)
	}
	cmd := exec.Command("unshare", "-Urn", os.Args[0], "-test.run=^TestNetLocksBurstNetns$", "-test.v")
	cmd.Env = append(os.Environ(), "PT_NETLOCKS_BURST_CHILD=1")
	out, err := cmd.CombinedOutput()
	t.Log(string(out))
	if err != nil {
		t.Fatal(err)
	}
}

func netLocksBurstChild(t *testing.T) {
	prevData, prevOn := dataRoot, netLocksCreateFirst.Load()
	t.Cleanup(func() { dataRoot = prevData; netLocksCreateFirst.Store(prevOn) })
	dataRoot = t.TempDir()
	if out, err := exec.Command("nft", "-f", os.Getenv("PT_NETLOCKS_RULESET")).CombinedOutput(); err != nil {
		t.Fatalf("load ruleset: %s %v", out, err)
	}
	// The host's own meter elements would collide with the addresses below.
	exec.Command("nft", "flush", "map", "inet", meterTable, "m4").Run()
	exec.Command("nft", "flush", "map", "inet", meterTable, "m6").Run()
	if _, err := ensureMeterTable(); err != nil {
		t.Fatal(err)
	}
	tap := func(i int) string { return fmt.Sprintf("pt-clo-%d", i) }
	start := func(i int) {
		ip := fmt.Sprintf("10.42.%d.%d", 10+i/200, 1+i%200)
		meterBindTap(fmt.Sprintf("sbx_%026d", i), tap(i), ip)
		stageTapBindings(tap(i), l2iso.Binding{IP: ip, MAC: fmt.Sprintf("02:fc:00:00:%02x:%02x", i/256, i%256)})
	}
	teardown := func(i int) {
		meterReleaseTapBehindStarts(tap(i))
		releaseTapBindingsBehindStarts(tap(i))
	}
	const running, starts, teardowns = 120, 50, 25
	for i := 0; i < running; i++ {
		start(i)
	}
	pct := func(v []time.Duration, q float64) time.Duration {
		sort.Slice(v, func(i, j int) bool { return v[i] < v[j] })
		return v[int(q*float64(len(v)-1)+0.5)].Round(time.Millisecond)
	}
	// Starts arrive over 400 ms (as the c100 burst's did) while the teardowns of
	// running VMs are queued from the first one.
	burst := func(label string, firstNew, firstGone int) {
		var wg sync.WaitGroup
		var mu sync.Mutex
		var waits, gone []time.Duration
		for i := 0; i < teardowns; i++ {
			wg.Add(1)
			go func(i int) {
				defer wg.Done()
				t0 := time.Now()
				teardown(i)
				mu.Lock()
				gone = append(gone, time.Since(t0))
				mu.Unlock()
			}(firstGone + i)
		}
		for i := 0; i < starts; i++ {
			wg.Add(1)
			go func(i int) {
				defer wg.Done()
				time.Sleep(time.Duration(i*8) * time.Millisecond)
				t0 := time.Now()
				start(firstNew + i)
				mu.Lock()
				waits = append(waits, time.Since(t0))
				mu.Unlock()
			}(i)
		}
		wg.Wait()
		fmt.Printf("%s: %d starts beside %d teardowns: start p50=%v p90=%v max=%v | teardown p50=%v p90=%v max=%v\n",
			label, starts, teardowns, pct(waits, .5), pct(waits, .9), pct(waits, 1), pct(gone, .5), pct(gone, .9), pct(gone, 1))
	}
	netLocksCreateFirst.Store(false)
	burst("fifo", 1000, 0)
	burst("fifo", 2000, 25)
	netLocksCreateFirst.Store(true)
	burst("first", 3000, 50)
	burst("first", 4000, 75)
}
