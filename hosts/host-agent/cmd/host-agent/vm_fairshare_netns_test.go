package main

import (
	"fmt"
	"os"
	"os/exec"
	"regexp"
	"strconv"
	"strings"
	"testing"
)

// Kernel check of the review fixes, against real tc. It changes links, so it
// runs only in a network namespace of its own, with sysfs mounted for it:
//
//	sudo PT_FAIR_NETNS_TEST=1 unshare -n -m sh -c \
//	  'mount -t sysfs sysfs /sys && ip link set lo up && ./host-agent.test -test.run TestFairShareNetns -test.v'
//
// It refuses to run where the uplink or the tailnet is visible, so it can never
// touch a host's own links.
func TestFairShareNetns(t *testing.T) {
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
	sh := func(args ...string) {
		t.Helper()
		if out, err := exec.Command(args[0], args[1:]...).CombinedOutput(); err != nil {
			t.Fatalf("%v: %v: %s", args, err, out)
		}
	}
	sh("ip", "link", "add", bridgeName, "type", "bridge")
	sh("ip", "link", "set", bridgeName, "up")
	setFairEnv(t, "1000", "", "", "", "500") // budget 850, floor 50, TX 500
	t.Setenv(envSplitRxMbps, "")
	t.Setenv(envSplitTxMbps, "")
	c := fairShareFromEnv()
	if err := fairShareInstallHost(c); err != nil {
		t.Fatal(err)
	}
	fairActive.Store(c)
	t.Cleanup(func() { fairActive.Store(nil) })

	rateRe := regexp.MustCompile(`class htb (\S+) parent (\S+) .*?rate (\d+)([KMG]?)bit`)
	floors := func(dev string) (sum uint64, byID map[string]uint64) {
		byID = map[string]uint64{}
		for _, l := range strings.Split(tcShow("class", "show", "dev", dev), "\n") {
			m := rateRe.FindStringSubmatch(l)
			if m == nil || !strings.HasSuffix(m[2], ":1") {
				continue
			}
			v, _ := strconv.ParseUint(m[3], 10, 64)
			switch m[4] {
			case "K":
				v /= 1000
			case "G":
				v *= 1000
			case "":
				v /= 1_000_000
			}
			byID[m[1]] = v
			sum += v
		}
		return sum, byID
	}
	tap := func(i int) (string, string) {
		name := fmt.Sprintf("pt-tap-%d", i)
		sh("ip", "tuntap", "add", "dev", name, "mode", "tap")
		sh("ip", "link", "set", name, "up")
		return name, fmt.Sprintf("02:42:00:00:01:%02x", i+10)
	}

	// 1) Admission: 18 guests x 50 > 850. The kernel's floors never add up past it.
	var taps []string
	for i := 0; i < 18; i++ {
		name, mac := tap(i)
		if err := fairShareAttachTap(name, mac); err != nil {
			t.Fatalf("attach %s: %v", name, err)
		}
		taps = append(taps, name)
		for _, dev := range []string{fairTxDev, bridgeName} {
			if sum, _ := floors(dev); sum > c.GuestMbps {
				t.Fatalf("after %d guests %s floors add up to %d > %d", i+1, dev, sum, c.GuestMbps)
			}
		}
	}
	sum, by := floors(fairTxDev)
	t.Logf("18 guests: TX floors sum %d Mb/s, guest 1:10a %d, default 1:2 %d", sum, by["1:10a"], by["1:2"])
	if by["1:10a"] != 44 {
		t.Errorf("18 guests: floor %d, want 44 (850/19)", by["1:10a"])
	}

	// 2) Partial attach: the redirect fails (a matchall already at pref 1,
	// as the split cap installs), and nothing of the guest is left behind.
	bad, badMAC := tap(40)
	sh("tc", "qdisc", "add", "dev", bad, "clsact")
	sh("tc", "filter", "add", "dev", bad, "ingress", "pref", "1", "handle", "1", "matchall", "action", "pass")
	if err := fairShareAttachTap(bad, badMAC); err == nil {
		t.Fatal("attach over an existing matchall succeeded")
	} else {
		t.Logf("partial attach failed as expected: %v", err)
	}
	if s := tcShow("class", "show", "dev", fairTxDev, "classid", "1:132"); strings.TrimSpace(s) != "" {
		t.Errorf("TX class left after a failed attach: %s", s)
	}
	if s := tcShow("class", "show", "dev", bridgeName, "classid", "2:132"); strings.TrimSpace(s) != "" {
		t.Errorf("RX class left after a failed attach: %s", s)
	}
	if s := tcShow("filter", "show", "dev", bridgeName); strings.Contains(s, "0x132") {
		t.Errorf("RX filter left after a failed attach: %s", s)
	}
	if sum, _ := floors(fairTxDev); sum > c.GuestMbps {
		t.Errorf("after the failed attach TX floors add up to %d", sum)
	}
	sh("ip", "link", "del", bad)

	// 3) Detach all but one: classes go, floors rise back.
	for _, name := range taps[1:] {
		sh("ip", "link", "del", name)
		fairShareDetachTap(name)
	}
	if _, by := floors(fairTxDev); len(by) != 2 || by["1:2"] != 50 || by["1:10a"] != 50 {
		t.Errorf("after 17 detaches: %v, want the default class and 1:10a at 50", by)
	}

	// 4) Rollback (the flag unset, the agent restarted) with one guest still
	// redirecting: its TX keeps the IFB, but pt-br0's RX root goes at once
	// (dropping it loses no packet; kept, it would hold every guest booted
	// after the rollback in its one default class).
	fairActive.Store(nil)
	setFairEnv(t, "", "", "", "", "500")
	fairShareStartup()
	if !linkExists(fairTxDev) {
		t.Fatal("rollback deleted the IFB while a TAP redirects into it")
	}
	if strings.Contains(tcShow("qdisc", "show", "dev", bridgeName, "root"), "htb 2:") {
		t.Error("rollback kept pt-br0's RX HTB: guests booted after it share its default class")
	}
	oldList := fairListLinks
	fairListLinks = func() ([]string, error) { return nil, fmt.Errorf("EIO") }
	fairShareOffCleanup()
	fairListLinks = oldList
	if !linkExists(fairTxDev) {
		t.Fatal("rollback deleted the IFB although the links could not be listed")
	}
	// 5) The last guest goes, with no agent restart: the IFB goes with it.
	sh("ip", "link", "del", taps[0])
	fairShareDetachTap(taps[0])
	for i := 0; i < 50 && linkExists(fairTxDev); i++ {
		exec.Command("sleep", "0.1").Run()
	}
	if linkExists(fairTxDev) {
		t.Error("the IFB is still there 5 s after the last redirecting guest went (no restart)")
	}
	if strings.Contains(tcShow("qdisc", "show", "dev", bridgeName, "root"), "htb 2:") {
		t.Error("pt-br0's HTB is still there with nothing redirecting")
	}
}
