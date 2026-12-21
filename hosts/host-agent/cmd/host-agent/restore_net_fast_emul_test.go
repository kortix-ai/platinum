package main

import (
	"fmt"
	"os"
	"os/exec"
	"sort"
	"strconv"
	"strings"
	"testing"
	"time"
)

// TestRestoreNetMoveEmulation measures, on this machine's kernel, how long each IP
// verify takes to notice a guest's new address: a bridge named like the hosts'
// (pt-br0, 10.42.0.1/16, ensureBridgeNeighProbe's 100 ms ARP retry) in one network
// namespace, a "guest" in another on a veth port, and a guest move that takes its
// new address a set time after the verify starts, as reconfigure_net's
// asynchronous apply does. The guest sends nothing of its own. Each round runs
// verifyGuestOnIP or verifyGuestOnIPFast, alternating, and logs the time from the
// guest holding the address to the verify passing.
//
// Opt-in, as root (it makes two network namespaces and removes them after):
//
//	cd hosts/host-agent && go test -c -o /tmp/ha.test ./cmd/host-agent/ &&
//	sudo PT_RESTORE_NET_EMUL=1 /tmp/ha.test -test.run '^TestRestoreNetMoveEmulation$' -test.v
func TestRestoreNetMoveEmulation(t *testing.T) {
	if os.Getenv("PT_RESTORE_NET_EMUL") != "1" {
		t.Skip("opt-in: PT_RESTORE_NET_EMUL=1, as root (it makes two network namespaces)")
	}
	if os.Getenv("PT_RESTORE_NET_EMUL_CHILD") == "1" {
		restoreNetEmulChild(t)
		return
	}
	if os.Geteuid() != 0 {
		t.Skip("needs root")
	}
	run := func(args ...string) {
		t.Helper()
		if out, err := exec.Command(args[0], args[1:]...).CombinedOutput(); err != nil {
			t.Fatalf("%v: %v %s", args, err, out)
		}
	}
	h, g := "ptnf-emul-h", "ptnf-emul-g"
	for _, ns := range []string{h, g} {
		_ = exec.Command("ip", "netns", "del", ns).Run()
		run("ip", "netns", "add", ns)
	}
	t.Cleanup(func() {
		for _, ns := range []string{h, g} {
			_ = exec.Command("ip", "netns", "del", ns).Run()
		}
	})
	in := func(ns string, args ...string) {
		t.Helper()
		run(append([]string{"ip", "netns", "exec", ns}, args...)...)
	}
	in(h, "ip", "link", "add", bridgeName, "type", "bridge")
	in(h, "ip", "addr", "add", hostGwIP+"/16", "dev", bridgeName)
	in(h, "ip", "link", "set", bridgeName, "up")
	for _, kv := range []string{"retrans_time_ms=" + strconv.Itoa(bridgeNeighRetransMs), "mcast_solicit=" + strconv.Itoa(bridgeNeighSolicit), "ucast_solicit=" + strconv.Itoa(bridgeNeighSolicit)} {
		in(h, "sysctl", "-qw", "net.ipv4.neigh."+bridgeName+"."+kv)
	}
	in(h, "ip", "link", "add", "pt-clo-emul", "type", "veth", "peer", "name", "eth0", "netns", g)
	in(h, "ip", "link", "set", "pt-clo-emul", "master", bridgeName, "up")
	in(g, "ip", "link", "set", "lo", "up")
	in(g, "ip", "link", "set", "eth0", "up")
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command("ip", "netns", "exec", h, exe, "-test.run", "^TestRestoreNetMoveEmulation$", "-test.v")
	cmd.Env = append(os.Environ(), "PT_RESTORE_NET_EMUL_CHILD=1", "PT_RESTORE_NET_EMUL_GUEST="+g)
	out, err := cmd.CombinedOutput()
	t.Logf("%s", out)
	if err != nil {
		t.Fatal(err)
	}
}

func restoreNetEmulChild(t *testing.T) {
	g := os.Getenv("PT_RESTORE_NET_EMUL_GUEST")
	rounds := 10
	if n, err := strconv.Atoi(os.Getenv("PT_RESTORE_NET_EMUL_ROUNDS")); err == nil && n > 0 {
		rounds = n
	}
	prev := verifyResend
	verifyResend = func(string, string, string, bool) {} // the guest here has no agent to re-send to
	t.Cleanup(func() { verifyResend = prev })
	lags := map[string][]float64{}
	ip := 10
	for _, delay := range []int{30, 75, 120} {
		for r := 0; r < rounds; r++ {
			for _, fast := range []bool{r%2 == 0, r%2 != 0} {
				ip++
				newIP := fmt.Sprintf("10.42.31.%d", ip)
				if out, err := exec.Command("ip", "netns", "exec", g, "sh", "-c", "ip addr flush dev eth0 && ip addr add 10.42.214.38/16 dev eth0").CombinedOutput(); err != nil {
					t.Fatalf("baked address: %v %s", err, out)
				}
				mv := exec.Command("ip", "netns", "exec", g, "sh", "-c", fmt.Sprintf(
					"sleep %.3f; ip addr flush dev eth0 && ip addr add %s/16 dev eth0 && date +%%s%%N", float64(delay)/1000, newIP))
				var so strings.Builder
				mv.Stdout = &so
				if err := mv.Start(); err != nil {
					t.Fatal(err)
				}
				time.Sleep(3 * time.Millisecond) // the TAP attach
				mode := "classic"
				var verr error
				var vr fastVerifyResult
				if fast {
					mode = "fast"
					vr, verr = verifyGuestOnIPFast("sbx_emul", "pt-clo-emul", newIP, "02:42:00:00:1f:00", false, 8*time.Second)
				} else {
					verr = verifyGuestOnIP("sbx_emul", newIP, "02:42:00:00:1f:00", false, 8*time.Second)
				}
				passed := time.Now()
				if err := mv.Wait(); err != nil {
					t.Fatalf("move: %v", err)
				}
				if verr != nil {
					t.Fatalf("%s verify of %s: %v", mode, newIP, verr)
				}
				ns, err := strconv.ParseInt(strings.TrimSpace(so.String()), 10, 64)
				if err != nil {
					t.Fatalf("move answered %q", so.String())
				}
				lag := float64(passed.UnixNano()-ns) / 1e6
				key := fmt.Sprintf("%s/%dms", mode, delay)
				lags[key] = append(lags[key], lag)
				t.Logf(`{"mode":%q,"move_ms":%d,"ip":%q,"noticed_after_ms":%.1f,"probes":%d,"dials":%d}`, mode, delay, newIP, lag, vr.probes, vr.dials)
			}
		}
	}
	keys := make([]string, 0, len(lags))
	for k := range lags {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		v := lags[k]
		sort.Float64s(v)
		t.Logf("SUMMARY %s n=%d p50=%.1f p90=%.1f max=%.1f ms", k, len(v), v[(len(v)-1)/2], v[(len(v)*9+9)/10-1], v[len(v)-1])
	}
}
