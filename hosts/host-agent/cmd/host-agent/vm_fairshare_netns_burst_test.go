package main

import (
	"fmt"
	"os"
	"os/exec"
	"sort"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

// Kernel check of a burst: PT_FAIR_BURST_N (default 80) restores reach
// setupTAPDetached (restoreClone's tapup= phase) at the same moment, against
// real tc, then every guest is checked for its two classes, its RX filter and
// its TAP redirect, with the floors inside the budget. It logs each attach's
// wait (p50/p90/max), the number to compare with and without
// PT_NET_FAIR_BATCH=1. Same private netns as TestFairShareNetns:
//
//	sudo PT_FAIR_NETNS_TEST=1 [PT_NET_FAIR_BATCH=1] unshare -n -m sh -c \
//	  'mount -t sysfs sysfs /sys && ip link set lo up && ./host-agent.test -test.run TestFairShareNetnsBurst -test.v'
func TestFairShareNetnsBurst(t *testing.T) {
	if os.Getenv("PT_FAIR_NETNS_TEST") != "1" || os.Geteuid() != 0 {
		t.Skip("needs root in a private netns: PT_FAIR_NETNS_TEST=1 (see the comment)")
	}
	links, err := fairListLinks()
	if err != nil {
		t.Fatal(err)
	}
	for _, l := range links {
		if l != "lo" {
			t.Fatalf("not a fresh netns (sees %q): refusing", l)
		}
	}
	n := 80
	if v, err := strconv.Atoi(os.Getenv("PT_FAIR_BURST_N")); err == nil && v > 0 {
		n = v
	}
	sh := func(args ...string) {
		t.Helper()
		if out, err := exec.Command(args[0], args[1:]...).CombinedOutput(); err != nil {
			t.Fatalf("%v: %v: %s", args, err, out)
		}
	}
	sh("ip", "link", "add", bridgeName, "type", "bridge")
	sh("ip", "link", "set", bridgeName, "up")
	t.Setenv("PT_NET_FAIR_LINK_MBPS", "1000")
	t.Setenv("PT_NET_FAIR_FLOOR_MBPS", "5") // as on pt-us-east-fast-1
	t.Setenv("PT_VM_NET_MBPS", "500")
	t.Setenv("PT_VM_NET_RX_MBPS", "")
	t.Setenv("PT_VM_NET_TX_MBPS", "")
	c := fairShareFromEnv()
	if err := fairShareInstallHost(c); err != nil {
		t.Fatal(err)
	}
	fairActive.Store(c)
	t.Cleanup(func() { fairActive.Store(nil) })

	name := func(i int) string { return fmt.Sprintf("pt-clo-%d", 100+i) }
	mac := func(i int) string { return guestMAC(ipSliceMin + 300 + i) } // as allocIP mints them
	// Count tc runs: with PT_NET_FAIR_BATCH=1 the burst must share them.
	run := tcRun
	var runs int64
	var runsMu sync.Mutex
	tcRun = func(lines []string) ([]byte, error) {
		runsMu.Lock()
		runs++
		runsMu.Unlock()
		return run(lines)
	}
	t.Cleanup(func() { tcRun = run })
	waits := make([]time.Duration, n)
	errs := make([]error, n)
	start := make(chan struct{})
	var wg sync.WaitGroup
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			<-start
			t0 := time.Now()
			errs[i] = setupTAPDetached(name(i), mac(i))
			waits[i] = time.Since(t0)
		}(i)
	}
	t0 := time.Now()
	close(start)
	wg.Wait()
	wall := time.Since(t0)
	for i, err := range errs {
		if err != nil {
			t.Errorf("%s: %v", name(i), err)
		}
	}
	sorted := append([]time.Duration(nil), waits...)
	sort.Slice(sorted, func(a, b int) bool { return sorted[a] < sorted[b] })
	ms := func(d time.Duration) float64 { return float64(d.Microseconds()) / 1000 }
	t.Logf("BURST n=%d batch=%q tapup p50 %.1f ms p90 %.1f ms max %.1f ms, all done in %.1f ms, %d tc runs",
		n, os.Getenv("PT_NET_FAIR_BATCH"), ms(sorted[n/2]), ms(sorted[n*9/10]), ms(sorted[n-1]), ms(wall), runs)
	if os.Getenv("PT_NET_FAIR_BATCH") == "1" && runs > int64(n/2) {
		t.Errorf("%d attaches at once ran tc %d times with PT_NET_FAIR_BATCH=1: they did not share runs", n, runs)
	}

	txClasses := tcShow("class", "show", "dev", fairTxDev)
	rxClasses := tcShow("class", "show", "dev", bridgeName)
	rxFilters := tcShow("filter", "show", "dev", bridgeName)
	floor := fairFloorFor(c, n)
	for i := 0; i < n; i++ {
		id, err := fairClassID(mac(i))
		if err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(txClasses, fmt.Sprintf("class htb 1:%x parent 1:1 ", id)) {
			t.Errorf("%s: no TX class 1:%x", name(i), id)
		}
		if !strings.Contains(rxClasses, fmt.Sprintf("class htb 2:%x parent 2:1 ", id)) {
			t.Errorf("%s: no RX class 2:%x", name(i), id)
		}
		if !strings.Contains(rxFilters, fmt.Sprintf("handle 0x%x ", id)) {
			t.Errorf("%s: no RX filter 0x%x", name(i), id)
		}
		if !strings.Contains(tcShow("filter", "show", "dev", name(i), "ingress"), fairTxDev) {
			t.Errorf("%s: its ingress does not redirect to %s", name(i), fairTxDev)
		}
	}
	for _, dev := range []string{fairTxDev, bridgeName} {
		var sum uint64
		for _, l := range strings.Split(tcShow("class", "show", "dev", dev), "\n") {
			f := strings.Fields(l)
			for j := 0; j+1 < len(f); j++ {
				if f[j] == "parent" && strings.HasSuffix(f[j+1], ":1") {
					for k := j; k+1 < len(f); k++ {
						if f[k] == "rate" {
							v := strings.TrimSuffix(f[k+1], "bit")
							mult := uint64(1)
							switch {
							case strings.HasSuffix(v, "Mbit"), strings.HasSuffix(v, "M"):
								v = strings.TrimSuffix(v, "M")
							case strings.HasSuffix(v, "K"):
								v, mult = strings.TrimSuffix(v, "K"), 0
							case strings.HasSuffix(v, "G"):
								v, mult = strings.TrimSuffix(v, "G"), 1000
							}
							x, _ := strconv.ParseUint(v, 10, 64)
							sum += x * mult
							break
						}
					}
				}
			}
		}
		if sum > c.GuestMbps {
			t.Errorf("%s floors add up to %d Mb/s, over the %d Mb/s budget", dev, sum, c.GuestMbps)
		}
		t.Logf("%s: floors sum %d Mb/s of %d (each guest %d)", dev, sum, c.GuestMbps, floor)
	}
}
