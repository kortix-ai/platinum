package main

import (
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

// Fair sharing off with one guest still redirecting into the IFB: every TAP
// teardown wakes the retry loop, and its scan ran one `tc` per link (7 per
// delete on the prod OVH host). With PT_NET_NOSPAWN=1 a wake while that guest's
// link is still the same link (its ifindex) scans nothing; once the link is
// gone the next wake scans and removes the IFB. Without the flag every wake
// scans, as before.
func TestFairOffWakeSkipsTheScanWhileTheBlockerStands(t *testing.T) {
	redirect := "filter protocol all pref 1 matchall chain 0 handle 0x1\n  action order 2: mirred (Egress Redirect to device pt-fair-tx) stolen\n"
	for _, on := range []bool{true, false} {
		t.Run(map[bool]string{true: "on", false: "off"}[on], func(t *testing.T) {
			t.Setenv("PT_NET_NOSPAWN", map[bool]string{true: "1", false: ""}[on])
			setFairEnv(t, "", "", "", "", "")
			fakeTC(t, nil)
			fairActive.Store(nil)
			dir := t.TempDir()
			oldDir := netClassDir
			netClassDir = dir
			t.Cleanup(func() { netClassDir = oldDir })
			var mu sync.Mutex
			links := map[string]string{"enp6s0": "", "lo": "", "pt-br0": "", "pt-clo-26661": redirect, "pt-clo-40898": "", "pt-fair-tx": ""}
			for i, n := range []string{"enp6s0", "lo", "pt-br0", "pt-clo-26661", "pt-clo-40898", "pt-fair-tx"} {
				os.MkdirAll(filepath.Join(dir, n), 0o755)
				os.WriteFile(filepath.Join(dir, n, "ifindex"), []byte{byte('1' + i), '\n'}, 0o644)
			}
			reads := 0
			removed := make(chan struct{}, 1)
			fairListLinks = func() ([]string, error) {
				mu.Lock()
				defer mu.Unlock()
				var ns []string
				for n := range links {
					ns = append(ns, n)
				}
				return ns, nil
			}
			fairLinkExists = func(n string) bool { mu.Lock(); defer mu.Unlock(); _, ok := links[n]; return ok }
			tcShowErr = func(args ...string) (string, error) {
				mu.Lock()
				defer mu.Unlock()
				reads++
				return links[args[3]], nil
			}
			fairRemoveHost = func() { removed <- struct{}{} }
			oldEvery := fairOffRetryEvery
			fairOffRetryEvery = time.Hour // only a teardown wakes it here
			t.Cleanup(func() { fairOffRetryEvery = oldEvery; fairOffPending.Store(false) })

			fairShareStartup() // the scan at start: pt-clo-26661 keeps the IFB
			if !fairOffPending.Load() {
				t.Fatal("IFB kept but no retry pending")
			}
			mu.Lock()
			first := reads
			mu.Unlock()
			// 20 deletes of other guests, as a burst's.
			for i := 0; i < 20; i++ {
				fairShareDetachTap("pt-clo-40898")
				time.Sleep(2 * time.Millisecond)
			}
			// Without the flag the wakes scan: wait (bounded) for the first of them.
			extra := 0
			for deadline := time.Now().Add(5 * time.Second); ; time.Sleep(10 * time.Millisecond) {
				mu.Lock()
				extra = reads - first
				mu.Unlock()
				if extra > 0 || time.Now().After(deadline) || on && time.Now().After(deadline.Add(-4800*time.Millisecond)) {
					break
				}
			}
			if on && extra != 0 {
				t.Errorf("with %s=1, 20 teardown wakes ran %d tc reads while the redirecting guest stood, want 0", "PT_NET_NOSPAWN", extra)
			}
			if !on && extra == 0 {
				t.Errorf("without the flag, teardown wakes ran no scan")
			}
			// The guest goes.
			mu.Lock()
			delete(links, "pt-clo-26661")
			mu.Unlock()
			os.RemoveAll(filepath.Join(dir, "pt-clo-26661"))
			fairShareDetachTap("pt-clo-26661")
			select {
			case <-removed:
			case <-time.After(5 * time.Second):
				t.Fatal("the IFB stayed after the last redirecting guest was torn down")
			}
			for i := 0; i < 50 && fairOffPending.Load(); i++ {
				time.Sleep(10 * time.Millisecond)
			}
		})
	}
}
