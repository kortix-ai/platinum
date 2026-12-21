package main

import (
	"fmt"
	"math/rand"
	"os"
	"os/exec"
	"sort"
	"testing"
	"time"
)

// Real kernel: how long after a guest takes its new address does verifyGuestOnIP
// pass, with the bridge's ARP retry at the default 100 ms and at
// PT_BRIDGE_NEIGH_RETRANS_MS? A bridge on the host side, a guest namespace on a
// veth port that adds its address 0-120 ms after the verify starts (a restore's
// guest moving off its baked address while the host already dials):
//
//	sudo PT_BRIDGE_NETNS_TEST=1 unshare -n -m sh -c \
//	  'mount -t tmpfs tmpfs /run && mount -t sysfs sysfs /sys && ip link set lo up && ./host-agent.test -test.run TestBridgeNeighRetryNetns -test.v'
func TestBridgeNeighRetryNetns(t *testing.T) {
	if os.Getenv("PT_BRIDGE_NETNS_TEST") != "1" || os.Geteuid() != 0 {
		t.Skip("needs root in a private netns: PT_BRIDGE_NETNS_TEST=1 (see the comment)")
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
	sh("ip", "link", "add", bridgeName, "type", "bridge")
	sh("ip", "addr", "add", "10.42.0.1/16", "dev", bridgeName)
	sh("ip", "link", "set", bridgeName, "up")
	sh("ip", "netns", "add", "ptguest")
	t.Cleanup(func() { exec.Command("ip", "netns", "del", "ptguest").Run() })
	sh("ip", "link", "add", "pt-veth-h", "type", "veth", "peer", "name", "eth0", "netns", "ptguest")
	sh("ip", "link", "set", "pt-veth-h", "master", bridgeName)
	sh("ip", "link", "set", "pt-veth-h", "up")
	sh("ip", "-n", "ptguest", "link", "set", "lo", "up")
	sh("ip", "-n", "ptguest", "link", "set", "eth0", "up")
	oldResend := verifyResend
	verifyResend = func(string, string, string, bool) {}
	t.Cleanup(func() { verifyResend = oldResend })

	rng := rand.New(rand.NewSource(1))
	for _, retrans := range []string{"", "20"} {
		t.Setenv("PT_BRIDGE_NEIGH_RETRANS_MS", retrans)
		ensureBridgeNeighProbe(bridgeName)
		var after []float64
		for i := 0; i < 40; i++ {
			ip := fmt.Sprintf("10.42.%d.%d", 10+i/200, 10+i%200)
			delay := time.Duration(rng.Intn(120)) * time.Millisecond
			moved := make(chan time.Time, 1)
			go func() {
				time.Sleep(delay)
				exec.Command("ip", "-n", "ptguest", "addr", "add", ip+"/16", "dev", "eth0").Run()
				moved <- time.Now()
			}()
			if err := verifyGuestOnIP("sbx_neigh", ip, "02:42:00:00:00:01", false, 5*time.Second); err != nil {
				t.Fatalf("retrans %q, guest %s: %v", retrans, ip, err)
			}
			done := time.Now()
			at := <-moved
			after = append(after, float64(done.Sub(at).Microseconds())/1000)
			exec.Command("ip", "-n", "ptguest", "addr", "del", ip+"/16", "dev", "eth0").Run()
			exec.Command("ip", "neigh", "flush", "dev", bridgeName).Run()
		}
		sort.Float64s(after)
		r, _ := bridgeNeighRetry()
		t.Logf("NEIGH retrans %d ms: verify passed after the guest moved: p50 %.1f ms p90 %.1f ms max %.1f ms (n=%d)",
			r, after[len(after)/2], after[len(after)*9/10], after[len(after)-1], len(after))
		if retrans == "20" && after[len(after)*9/10] > 60 {
			t.Errorf("at 20 ms the verify passed %.1f ms (p90) after the guest moved: the retry is not taking effect", after[len(after)*9/10])
		}
	}
}
