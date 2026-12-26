package main

import (
	"encoding/json"
	"fmt"
	"net"
	"net/netip"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"testing"
	"time"
)

// The move, measured in a real guest. Opt-in (PT_NETMOVE_INGUEST=1, as root in
// a throwaway sandbox): it moves eth0 onto PT_NETMOVE_IP with a new MAC twice,
// once live (netconfApplyLive) and once with the bounce (netconfApply), each
// followed by the move back, and prints one JSON line per move: how long each
// step took, and the link's carrier counters and link-local addresses before
// and after. PT_NETMOVE_ORDER=bounce-first swaps the order. The sandbox's
// network is unusable while it holds the test MAC (the host binds its TAP to
// its own MAC); its vsock exec is not affected. Built with `go test -c` and run
// on Dev to show what drops the carrier on the fleet's guest kernel and VMM.
func TestInGuestNetMove(t *testing.T) {
	if os.Getenv("PT_NETMOVE_INGUEST") != "1" {
		t.Skip("in-guest measurement: PT_NETMOVE_INGUEST=1, as root, in a throwaway sandbox")
	}
	const iface = "eth0"
	ifi, err := net.InterfaceByName(iface)
	if err != nil {
		t.Fatal(err)
	}
	origMAC := ifi.HardwareAddr
	have, err := ipv4Prefixes(ifi)
	if err != nil || len(have) != 1 {
		t.Fatalf("eth0 IPv4: %v %v", have, err)
	}
	orig := have[0]
	gw := strings.TrimSpace(os.Getenv("PT_NETMOVE_GW"))
	moveIP := os.Getenv("PT_NETMOVE_IP")
	if moveIP == "" {
		t.Fatal("PT_NETMOVE_IP")
	}
	_, v6s, _ := globalAddrs6(ifi.Index)
	gw6 := os.Getenv("PT_NETMOVE_GW6")
	restore6 := func() {
		for _, a := range v6s {
			if gw6 != "" {
				_ = netconf6Apply(iface, netip.PrefixFrom(a, 64).String(), gw6)
			}
		}
	}
	testMAC := func(i int) string { return fmt.Sprintf("02:42:0a:%02x:%02x:%02x", 0xee, os.Getpid()&0xff, i) }
	type shot struct {
		Carrier   string   `json:"carrier"`
		Changes   int      `json:"changes"`
		Up        int      `json:"up"`
		Down      int      `json:"down"`
		Oper      string   `json:"oper"`
		LinkLocal []string `json:"link_local"`
		MAC       string   `json:"mac"`
	}
	read := func() shot {
		rd := func(f string) string {
			b, _ := os.ReadFile("/sys/class/net/" + iface + "/" + f)
			return strings.TrimSpace(string(b))
		}
		n := func(f string) int { v, _ := strconv.Atoi(rd(f)); return v }
		s := shot{Carrier: rd("carrier"), Changes: n("carrier_changes"), Up: n("carrier_up_count"), Down: n("carrier_down_count"), Oper: rd("operstate"), MAC: rd("address")}
		_, lls, _ := linkLocalAddrs6(ifi.Index)
		for _, a := range lls {
			s.LinkLocal = append(s.LinkLocal, a.String())
		}
		return s
	}
	// time to a settled link, as the host's settle loop would see it (operstate
	// up and a link-local address), polled every ms after the move returns.
	settledAfter := func() int64 {
		t0 := time.Now()
		for time.Since(t0) < 3*time.Second {
			if linkSettled(iface) {
				return time.Since(t0).Microseconds()
			}
			time.Sleep(time.Millisecond)
		}
		return -1
	}
	emit := func(kind string, before, after shot, took time.Duration, settle int64, extra map[string]any) {
		m := map[string]any{"kind": kind, "took_us": took.Microseconds(), "settled_after_us": settle, "before": before, "after": after}
		for k, v := range extra {
			m[k] = v
		}
		b, _ := json.Marshal(m)
		fmt.Printf("NETMOVE %s\n", b)
	}
	live := func(i int) {
		b := read()
		t0 := time.Now()
		rep, err := netconfApplyLive(iface, moveIP, orig.Bits(), gw, testMAC(i), nil)
		took := time.Since(t0)
		st := settledAfter()
		emit("live", b, read(), took, st, map[string]any{"report": rep, "err": fmt.Sprint(err)})
		if _, err := netconfApplyLive(iface, orig.Addr().String(), orig.Bits(), gw, origMAC.String(), nil); err != nil {
			t.Errorf("live move back: %v", err)
		}
		restore6()
	}
	var settleUs int64
	bounce := func(i int) {
		b := read()
		saved := nlLinkSettle
		nlLinkSettle = func(n string) bool {
			t := time.Now()
			ok := saved(n)
			settleUs = time.Since(t).Microseconds()
			return ok
		}
		t0 := time.Now()
		err := netconfApply(iface, moveIP, orig.Bits(), gw, testMAC(i), nil)
		took := time.Since(t0)
		nlLinkSettle = saved
		st := settledAfter()
		emit("bounce", b, read(), took, st, map[string]any{"settle_us": settleUs, "err": fmt.Sprint(err)})
		if err := netconfApply(iface, orig.Addr().String(), orig.Bits(), gw, origMAC.String(), nil); err != nil {
			t.Errorf("bounce move back: %v", err)
		}
		restore6()
	}
	if os.Getenv("PT_NETMOVE_ORDER") == "bounce-first" {
		bounce(1)
		live(2)
	} else {
		live(1)
		bounce(2)
	}
	if s := read(); s.MAC != origMAC.String() {
		t.Errorf("eth0 ended on %s, not %s", s.MAC, origMAC)
	}
}

// The guest's side of a restore's setup, timed step by step in a real guest:
// what the old requests made it do (the reseed; reconfigure_net's 20 ms
// post-reply sleep and its bouncing move; the host's settle shell; the host's
// env shell) against restore_init's (the reseed, the live move, the env file
// written in-process). Opt-in like TestInGuestNetMove, with the host's two
// scripts in files (PT_NETMOVE_SETTLE_SH, PT_NETMOVE_ENV_SH, as host-agent
// guestNewIPSettleScript and guestEnvWriteScript make them for PT_NETMOVE_IP).
// It prints one JSON line per arm; the network goes back after each.
func TestInGuestSetupWork(t *testing.T) {
	if os.Getenv("PT_NETMOVE_INGUEST") != "1" || os.Getenv("PT_NETMOVE_SETTLE_SH") == "" {
		t.Skip("in-guest measurement: PT_NETMOVE_INGUEST=1 and the host's scripts, as root, in a throwaway sandbox")
	}
	const iface = "eth0"
	ifi, err := net.InterfaceByName(iface)
	if err != nil {
		t.Fatal(err)
	}
	origMAC := ifi.HardwareAddr
	have, _ := ipv4Prefixes(ifi)
	if len(have) != 1 {
		t.Fatalf("eth0 IPv4: %v", have)
	}
	orig, gw, moveIP := have[0], os.Getenv("PT_NETMOVE_GW"), os.Getenv("PT_NETMOVE_IP")
	_, v6s, _ := globalAddrs6(ifi.Index)
	back := func() {
		if _, err := netconfApplyLive(iface, orig.Addr().String(), orig.Bits(), gw, origMAC.String(), nil); err != nil {
			t.Errorf("move back: %v", err)
		}
		for _, a := range v6s {
			_ = netconf6Apply(iface, netip.PrefixFrom(a, 64).String(), os.Getenv("PT_NETMOVE_GW6"))
		}
	}
	envBody, _ := os.ReadFile(os.Getenv("PT_NETMOVE_ENV_BODY"))
	entropy := make([]byte, 64)
	mac := func(i int) string { return fmt.Sprintf("02:42:0a:%02x:%02x:%02x", 0xed, os.Getpid()&0xff, i) }
	run := func(name string, steps map[string]int64, f func() error) {
		t0 := time.Now()
		if err := f(); err != nil {
			t.Errorf("%s: %v", name, err)
		}
		steps[name] = time.Since(t0).Microseconds()
	}
	shell := func(path string) func() error {
		return func() error {
			out, err := exec.Command("/bin/sh", path).CombinedOutput()
			if err != nil {
				return fmt.Errorf("%v: %s", err, out)
			}
			return nil
		}
	}
	old := func() {
		s := map[string]int64{}
		t0 := time.Now()
		run("reseed", s, func() error { return crngReseed(entropy) })
		run("sleep20", s, func() error { time.Sleep(20 * time.Millisecond); return nil })
		run("move", s, func() error { return netconfApply(iface, moveIP, orig.Bits(), gw, mac(1), nil) })
		run("settle_sh", s, shell(os.Getenv("PT_NETMOVE_SETTLE_SH")))
		run("env_sh", s, shell(os.Getenv("PT_NETMOVE_ENV_SH")))
		s["total"] = time.Since(t0).Microseconds()
		b, _ := json.Marshal(map[string]any{"kind": "old", "steps_us": s})
		fmt.Printf("SETUP %s\n", b)
		back()
	}
	neu := func() {
		s := map[string]int64{}
		t0 := time.Now()
		run("reseed", s, func() error { return crngReseed(entropy) })
		run("move", s, func() error { _, err := netconfApplyLive(iface, moveIP, orig.Bits(), gw, mac(2), nil); return err })
		run("env", s, func() error { return writeEnvFile(envBody) })
		s["total"] = time.Since(t0).Microseconds()
		b, _ := json.Marshal(map[string]any{"kind": "new", "steps_us": s})
		fmt.Printf("SETUP %s\n", b)
		back()
	}
	if os.Getenv("PT_NETMOVE_ORDER") == "bounce-first" {
		old()
		neu()
	} else {
		neu()
		old()
	}
}
