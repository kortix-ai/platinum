package main

import (
	"fmt"
	"os"
	"os/exec"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/l2iso"
)

// TestTeardownYieldBurstNetns measures, against the real kernel and the real
// nft, a burst's VM network bring-up (createTapLink, meterBindTap,
// stageTapBindings, joinTapBridge: a restore's tapup= and attach=) while
// deletes of running VMs land in the middle of it, with their TAP teardown
// inline (today) and deferred (PT_TEARDOWN_YIELD=1). A fresh netns with a
// bridge, loaded with a host's ruleset (`nft list ruleset`, socket cgroupv2
// rules stripped: a netns has no such cgroups). Opt-in, as root:
//
//	sudo PT_TEARDOWN_YIELD_NETNS_TEST=1 PT_TEARDOWN_YIELD_RULESET=/path/ruleset.nft \
//	  [PT_TEARDOWN_YIELD_SPIN=16] unshare -n -m sh -c \
//	  'mount -t tmpfs tmpfs /run && mount -t sysfs sysfs /sys && ip link set lo up && \
//	   ./host-agent.test -test.run TestTeardownYieldBurstNetns -test.v'
//
// PT_TEARDOWN_YIELD_SPIN=N runs N busy loops beside it, the way a burst's
// restores keep a host's CPUs busy.
func TestTeardownYieldBurstNetns(t *testing.T) {
	if os.Getenv("PT_TEARDOWN_YIELD_NETNS_TEST") != "1" || os.Geteuid() != 0 {
		t.Skip("needs root in a private netns: PT_TEARDOWN_YIELD_NETNS_TEST=1 (see the comment)")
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
	sh := func(args ...string) {
		t.Helper()
		if out, err := exec.Command(args[0], args[1:]...).CombinedOutput(); err != nil {
			t.Fatalf("%v: %v: %s", args, err, out)
		}
	}
	rs := os.Getenv("PT_TEARDOWN_YIELD_RULESET")
	if rs == "" {
		t.Fatal("PT_TEARDOWN_YIELD_RULESET: a host's ruleset")
	}
	raw, err := os.ReadFile(rs)
	if err != nil {
		t.Fatal(err)
	}
	var kept []string
	for _, line := range strings.Split(string(raw), "\n") {
		if !strings.Contains(line, "cgroupv2") {
			kept = append(kept, line)
		}
	}
	stripped := t.TempDir() + "/ruleset.nft"
	if err := os.WriteFile(stripped, []byte(strings.Join(kept, "\n")), 0o600); err != nil {
		t.Fatal(err)
	}
	sh("ip", "link", "add", bridgeName, "type", "bridge")
	sh("ip", "addr", "add", "10.42.0.1/16", "dev", bridgeName)
	sh("ip", "link", "set", bridgeName, "up")
	sh("nft", "-f", stripped)
	exec.Command("nft", "flush", "map", "inet", meterTable, "m4").Run()
	exec.Command("nft", "flush", "map", "inet", meterTable, "m6").Run()

	prevData, prevFirst := dataRoot, netLocksCreateFirst.Load()
	t.Cleanup(func() { dataRoot = prevData; netLocksCreateFirst.Store(prevFirst) })
	dataRoot = t.TempDir()
	netLocksCreateFirst.Store(true) // prod's order (restoreClone TOTAL ... netlocks=first)
	if _, err := ensureMeterTable(); err != nil {
		t.Fatal(err)
	}
	if n, _ := strconv.Atoi(os.Getenv("PT_TEARDOWN_YIELD_SPIN")); n > 0 {
		for i := 0; i < n; i++ {
			c := exec.Command("sh", "-c", "while :; do :; done")
			if err := c.Start(); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = c.Process.Kill(); _, _ = c.Process.Wait() })
		}
	}

	next := 0
	newVM := func() (sid, tap, ip, mac string) {
		n := 0x0a00 + next // 10.42.10.0 on
		for n&0xff == 0 || n&0xff == 255 {
			next++
			n = 0x0a00 + next
		}
		next++
		return fmt.Sprintf("sbx_NETNS%06d", n), fmt.Sprintf("pt-clo-%d", n), encodeIP(n), guestMAC(n)
	}
	up := func(sid, tap, ip, mac string) error {
		if err := createTapLink(tap); err != nil {
			return err
		}
		meterBindTap(sid, tap, ip)
		stageTapBindings(tap, l2iso.Binding{IP: ip, MAC: mac})
		return joinTapBridge(tap)
	}
	type vm struct{ sid, tap, ip string }
	var running []vm
	grow := func(to int) {
		for len(running) < to {
			sid, tap, ip, mac := newVM()
			if err := up(sid, tap, ip, mac); err != nil {
				t.Fatalf("bring up %s: %v", tap, err)
			}
			ipMu.Lock()
			usedIPs[guestIPIndex(ip)] = true
			ipMu.Unlock()
			running = append(running, vm{sid, tap, ip})
		}
	}
	const live, starts, deletes = 120, 50, 40
	pct := func(v []time.Duration, q float64) time.Duration {
		s := append([]time.Duration(nil), v...)
		sort.Slice(s, func(i, j int) bool { return s[i] < s[j] })
		return s[int(q*float64(len(s)-1)+0.5)].Round(time.Millisecond)
	}
	all := map[string][]time.Duration{}
	burst := func(mode string) {
		grow(live)
		t.Setenv(envTeardownYield, map[string]string{"inline": "0", "yield": "1"}[mode])
		gone := running[:deletes]
		running = append([]vm(nil), running[deletes:]...)
		var wg sync.WaitGroup
		var mu sync.Mutex
		var bring, del []time.Duration
		deferred := 0
		t0 := time.Now()
		for i := 0; i < starts; i++ {
			sid, tap, ip, mac := newVM()
			ipMu.Lock()
			usedIPs[guestIPIndex(ip)] = true
			ipMu.Unlock()
			wg.Add(1)
			go func(i int, sid, tap, ip, mac string) {
				defer wg.Done()
				time.Sleep(time.Until(t0.Add(time.Duration(i*8) * time.Millisecond)))
				noteBringUpStart("sandbox.restore_clone")
				s := time.Now()
				if err := up(sid, tap, ip, mac); err != nil {
					t.Errorf("bring up %s: %v", tap, err)
				}
				d := time.Since(s)
				// The rest of a restore (resume, reseed, the network check) keeps
				// the VM coming up for a while after its TAP is attached.
				time.Sleep(300 * time.Millisecond)
				noteBringUpDone("sandbox.restore_clone")
				mu.Lock()
				bring = append(bring, d)
				running = append(running, vm{sid, tap, ip})
				mu.Unlock()
			}(i, sid, tap, ip, mac)
		}
		// The deletes land from 100 ms in, while the burst is still arriving.
		for i, g := range gone {
			wg.Add(1)
			go func(i int, g vm) {
				defer wg.Done()
				time.Sleep(time.Until(t0.Add(time.Duration(100+i*10) * time.Millisecond)))
				s := time.Now()
				if ok, _ := teardownYieldDecide(); ok {
					deferTeardown(g.sid, g.tap, g.ip)
					mu.Lock()
					deferred++
					mu.Unlock()
				} else {
					teardownTAPBehindStarts(g.tap)
					releaseIP(guestIPIndex(g.ip))
				}
				mu.Lock()
				del = append(del, time.Since(s))
				mu.Unlock()
			}(i, g)
		}
		wg.Wait()
		burstEnd := time.Since(t0)
		yieldWaitFor(t, 30*time.Second, "deferred teardowns", func() bool {
			for _, g := range gone {
				if deferredTeardownPending(g.tap) {
					return false
				}
			}
			return true
		})
		freed := time.Since(t0)
		for _, g := range gone {
			if linkExists(g.tap) {
				t.Errorf("%s: %s still exists after its teardown", mode, g.tap)
			}
		}
		all[mode] = append(all[mode], bring...)
		t.Logf("YIELD %-6s %d starts beside %d deletes (%d deferred): bring-up p50=%v p95=%v max=%v | delete returns p50=%v p95=%v | burst %v, every TAP gone at %v",
			mode, starts, deletes, deferred, pct(bring, .5), pct(bring, .95), pct(bring, 1),
			pct(del, .5), pct(del, .95), burstEnd.Round(time.Millisecond), freed.Round(time.Millisecond))
		time.Sleep(teardownYieldSettle * 2)
	}
	// What one delete's network teardown costs, alone on a quiet host: the CPU of
	// this process and of the ip/nft processes it runs, per teardown.
	grow(live)
	var ru0, rc0 syscall.Rusage
	_ = syscall.Getrusage(syscall.RUSAGE_SELF, &ru0)
	_ = syscall.Getrusage(syscall.RUSAGE_CHILDREN, &rc0)
	const alone = 20
	var walls []time.Duration
	for _, g := range running[:alone] {
		s := time.Now()
		teardownTAPBehindStarts(g.tap)
		releaseIP(guestIPIndex(g.ip))
		walls = append(walls, time.Since(s))
	}
	running = append([]vm(nil), running[alone:]...)
	var ru1, rc1 syscall.Rusage
	_ = syscall.Getrusage(syscall.RUSAGE_SELF, &ru1)
	_ = syscall.Getrusage(syscall.RUSAGE_CHILDREN, &rc1)
	cpu := func(a, b syscall.Rusage) time.Duration {
		return time.Duration((b.Utime.Nano()-a.Utime.Nano())+(b.Stime.Nano()-a.Stime.Nano())) / alone
	}
	t.Logf("YIELD COST one TAP teardown alone (%d, %d TAPs on the bridge): wall p50=%v max=%v | CPU per teardown: agent %v + ip/nft children %v",
		alone, live, pct(walls, .5), pct(walls, 1), cpu(ru0, ru1).Round(100*time.Microsecond), cpu(rc0, rc1).Round(100*time.Microsecond))
	for round := 0; round < 3; round++ {
		burst("inline")
		burst("yield")
	}
	for _, mode := range []string{"inline", "yield"} {
		v := all[mode]
		t.Logf("YIELD TOTAL %-6s n=%d bring-up p50=%v p95=%v max=%v", mode, len(v), pct(v, .5), pct(v, .95), pct(v, 1))
	}
}
