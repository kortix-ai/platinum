package main

import (
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/egresspolicy"
)

// Real kernel, PT_NET_NOSPAWN off and on: a restore's detached TAP and bridge
// join, a boot's TAP and join, the IP verify's neighbour read, an egress
// policy's chain, fair sharing's tc attach and a link delete, with every `ip`,
// `nft` and `tc` the agent starts counted (a shim on PATH logs each and runs
// the real one). It checks that the two settings leave the same links (flags,
// TAP type and persistence, bridge port, qdiscs), the same nft ruleset and the
// same tc classes and filters, that the neighbour read prints the same, and
// that with the flag the restore and the delete start no `ip`. Then it times
// 50 restores' tapup and join at once, without the shims, each way.
//
//	sudo PT_NOSPAWN_NETNS_TEST=1 unshare -n -m sh -c \
//	  'mount -t sysfs sysfs /sys && mount -t tmpfs tmpfs /run && ip link set lo up && ./host-agent.test -test.run TestNetNoSpawnNetns -test.v'
//
// PT_NOSPAWN_NETNS_BURN=<n> runs n busy loops during the timed bursts (a host
// whose CPUs its guests already use). It refuses to run where any link but lo
// is visible, so it can never touch a host's own links.
func TestNetNoSpawnNetns(t *testing.T) {
	if os.Getenv("PT_NOSPAWN_NETNS_TEST") != "1" || os.Geteuid() != 0 {
		t.Skip("needs root in a private netns: PT_NOSPAWN_NETNS_TEST=1 (see the comment)")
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
	sh := func(args ...string) string {
		t.Helper()
		out, err := exec.Command(args[0], args[1:]...).CombinedOutput()
		if err != nil {
			t.Fatalf("%v: %v: %s", args, err, out)
		}
		return string(out)
	}
	// The host side: pt-br0 with the gateway address, and nft's filter table
	// with a forward chain, as on a host.
	sh("ip", "link", "add", bridgeName, "type", "bridge")
	sh("ip", "addr", "add", hostGwIP+"/16", "dev", bridgeName)
	sh("ip", "link", "set", bridgeName, "up")
	sh("nft", "add", "table", "inet", "platinum_filter")
	sh("nft", "add", "chain", "inet", "platinum_filter", "forward", "{ type filter hook forward priority 0 ; policy accept ; }")
	// A guest on a veth port at 10.42.1.2, answering ARP, for the neighbour read.
	sh("ip", "netns", "add", "ptguest")
	t.Cleanup(func() { exec.Command("ip", "netns", "del", "ptguest").Run() })
	sh("ip", "link", "add", "pt-veth-h", "type", "veth", "peer", "name", "eth0", "netns", "ptguest")
	sh("ip", "link", "set", "pt-veth-h", "master", bridgeName)
	sh("ip", "link", "set", "pt-veth-h", "up")
	sh("ip", "-n", "ptguest", "addr", "add", "10.42.1.2/16", "dev", "eth0")
	sh("ip", "-n", "ptguest", "link", "set", "eth0", "up")
	sh("ping", "-c", "1", "-W", "2", "10.42.1.2")
	// Fair sharing on, so a TAP's tc attach is in what is compared.
	setFairEnv(t, "1000", "", "", "", "500")
	t.Setenv(envSplitRxMbps, "")
	t.Setenv(envSplitTxMbps, "")
	t.Setenv(envNetFairBatch, "")
	c := fairShareFromEnv()
	if err := fairShareInstallHost(c); err != nil {
		t.Fatal(err)
	}
	fairActive.Store(c)
	t.Cleanup(func() { fairActive.Store(nil) })
	oldAttach := restoreAttachFast.Load()
	t.Cleanup(func() { restoreAttachFast.Store(oldAttach) })
	restoreAttachFast.Store(true) // prod's setting: the restore's join was native already
	pol, err := egresspolicy.Parse(egresspolicy.Wire{V: 2, Allow: []string{"1.1.1.1/32"}, Deny: []string{egresspolicy.AllTraffic}})
	if err != nil {
		t.Fatal(err)
	}

	// The shims: each logs "<tool> <args>" and runs the real tool.
	shim := t.TempDir()
	logf := filepath.Join(shim, "calls.log")
	for _, tool := range []string{"ip", "nft", "tc"} {
		real, err := exec.LookPath(tool)
		if err != nil {
			t.Fatal(err)
		}
		script := fmt.Sprintf("#!/bin/sh\necho \"%s $*\" >> %s\nexec %s \"$@\"\n", tool, logf, real)
		if err := os.WriteFile(filepath.Join(shim, tool), []byte(script), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	plainPath := os.Getenv("PATH")
	calls := func() []string {
		b, _ := os.ReadFile(logf)
		os.Remove(logf)
		var out []string
		for _, l := range strings.Split(strings.TrimSpace(string(b)), "\n") {
			if l != "" {
				out = append(out, l)
			}
		}
		return out
	}

	type state struct {
		links, nft, tc, neigh string
		calls                 map[string][]string
	}
	run := func(on bool, n int) state {
		t.Setenv("PT_NET_NOSPAWN", map[bool]string{true: "1", false: ""}[on])
		t.Setenv("PATH", shim+":"+plainPath)
		defer t.Setenv("PATH", plainPath)
		calls()
		st := state{calls: map[string][]string{}}
		// A restore: the detached TAP (tapup=), its policy, the bridge join.
		r := fmt.Sprintf("pt-clo-%d", n)
		ip := fmt.Sprintf("10.42.2.%d", n)
		mac := fmt.Sprintf("02:42:00:00:02:%02x", n)
		if err := setupTAPDetached(r, mac); err != nil {
			t.Fatal(err)
		}
		st.calls["restore tapup"] = calls()
		if err := applyEgressChain(egressChainName(r), r, ip, pol); err != nil {
			t.Fatal(err)
		}
		st.calls["restore egress policy"] = calls()
		if how, err := joinBridge(r); err != nil || how != "native" {
			t.Fatalf("restore join %q %v", how, err)
		}
		st.calls["restore join"] = calls()
		exec.Command("ping", "-c", "1", "-W", "2", "10.42.1.2").Run() // REACHABLE for both reads
		calls()
		st.neigh = verifyNeigh("10.42.1.2") + "|" + verifyNeigh("10.42.9.9")
		st.calls["restore verify neighbour read"] = calls()
		// A boot: its TAP, then the join.
		b := fmt.Sprintf("pt-tap-%d", n)
		if err := createTapLink(b); err != nil {
			t.Fatal(err)
		}
		if err := joinTapBridge(b); err != nil {
			t.Fatal(err)
		}
		st.calls["boot tap+join"] = calls()
		st.links = linkState(t, r, n) + linkState(t, b, n)
		st.nft = sh("nft", "list", "ruleset")
		st.tc = tcState(t, n)
		calls()
		// The deletes' link step.
		delLinkIfPresent(r)
		delLinkIfPresent(b)
		st.calls["delete link"] = calls()
		fairShareDetachTap(r)
		clearEgressZombie(r)
		calls()
		return st
	}
	off, on := run(false, 11), run(true, 12)
	// The two lives differ only in their names and addresses: map them.
	norm := func(s string, n int) string {
		r := strings.NewReplacer(fmt.Sprintf("pt-clo-%d", n), "pt-clo-N", fmt.Sprintf("pt-tap-%d", n), "pt-tap-N",
			fmt.Sprintf("10.42.2.%d", n), "10.42.2.N", fmt.Sprintf("02:%02x", n), "02:NN", fmt.Sprintf("2%02x", n), "2NN",
			fmt.Sprintf("egress_pt_clo_%d", n), "egress_pt_clo_N")
		return r.Replace(s)
	}
	for _, f := range []struct{ name, a, b string }{
		{"links", norm(off.links, 11), norm(on.links, 12)},
		{"nft ruleset", norm(off.nft, 11), norm(on.nft, 12)},
		{"tc classes and filters", norm(off.tc, 11), norm(on.tc, 12)},
		{"neighbour read", off.neigh, on.neigh},
	} {
		if f.a != f.b {
			t.Errorf("%s differ:\n--- off\n%s\n--- on\n%s", f.name, f.a, f.b)
		} else {
			t.Logf("%s identical (%d bytes)", f.name, len(f.a))
		}
	}
	if !strings.Contains(on.neigh, "10.42.1.2 lladdr ") || !strings.HasSuffix(on.neigh, "|") {
		t.Errorf("neighbour read %q, want the guest's entry and nothing for an unknown address", on.neigh)
	}
	steps := make([]string, 0, len(off.calls))
	for k := range off.calls {
		steps = append(steps, k)
	}
	sort.Strings(steps)
	for _, k := range steps {
		fmt.Printf("spawns %-30s off=%d on=%d  off: %q\n", k, len(off.calls[k]), len(on.calls[k]), off.calls[k])
	}
	for _, k := range []string{"restore tapup", "restore join", "restore verify neighbour read", "boot tap+join", "delete link"} {
		for _, c := range on.calls[k] {
			if strings.HasPrefix(c, "ip ") {
				t.Errorf("with PT_NET_NOSPAWN=1, %s started %q", k, c)
			}
		}
	}

	// 50 restores' tapup and join at once, each way, without the shims; fair
	// sharing off as on the prod hosts.
	fairActive.Store(nil)
	burn := 0
	fmt.Sscanf(os.Getenv("PT_NOSPAWN_NETNS_BURN"), "%d", &burn)
	pct := func(v []time.Duration, q float64) string {
		s := append([]time.Duration(nil), v...)
		sort.Slice(s, func(i, j int) bool { return s[i] < s[j] })
		return fmt.Sprintf("%.2f", float64(s[int(q*float64(len(s)-1)+0.5)].Microseconds())/1000)
	}
	// One at a time: what one restore's tapup costs on a quiet host.
	for _, mode := range []bool{false, true} {
		t.Setenv("PT_NET_NOSPAWN", map[bool]string{true: "1", false: ""}[mode])
		var up, del []time.Duration
		for i := 0; i < 30; i++ {
			tap := fmt.Sprintf("pt-clo-%d", 900+i)
			t0 := time.Now()
			if err := setupTAPDetached(tap, fmt.Sprintf("02:42:00:00:03:%02x", i)); err != nil {
				t.Fatal(err)
			}
			up = append(up, time.Since(t0))
			t0 = time.Now()
			delLinkIfPresent(tap)
			del = append(del, time.Since(t0))
		}
		fmt.Printf("serial nospawn=%-5v N=30  tapup ms p50=%s p95=%s | delete p50=%s p95=%s\n", mode, pct(up, .5), pct(up, .95), pct(del, .5), pct(del, .95))
	}
	rounds := 2
	fmt.Sscanf(os.Getenv("PT_NOSPAWN_NETNS_ROUNDS"), "%d", &rounds)
	all := map[bool][3][]time.Duration{}
	var modes []bool
	for r := 0; r < rounds; r++ {
		modes = append(modes, false, true)
	}
	for _, mode := range modes {
		t.Setenv("PT_NET_NOSPAWN", map[bool]string{true: "1", false: ""}[mode])
		var burners []*exec.Cmd
		for i := 0; i < burn; i++ {
			b := exec.Command("sh", "-c", "while :; do :; done")
			if err := b.Start(); err == nil {
				burners = append(burners, b)
			}
		}
		time.Sleep(200 * time.Millisecond)
		const N = 50
		tapup := make([]time.Duration, N)
		join := make([]time.Duration, N)
		del := make([]time.Duration, N)
		var wg sync.WaitGroup
		for i := 0; i < N; i++ {
			wg.Add(1)
			go func(i int) {
				defer wg.Done()
				tap := fmt.Sprintf("pt-clo-%d", 1000+i)
				t0 := time.Now()
				if err := setupTAPDetached(tap, fmt.Sprintf("02:42:00:00:03:%02x", i)); err != nil {
					t.Error(err)
					return
				}
				t1 := time.Now()
				if _, err := joinBridge(tap); err != nil {
					t.Error(err)
				}
				tapup[i], join[i] = t1.Sub(t0), time.Since(t1)
			}(i)
		}
		wg.Wait()
		for i := 0; i < N; i++ {
			wg.Add(1)
			go func(i int) {
				defer wg.Done()
				t0 := time.Now()
				delLinkIfPresent(fmt.Sprintf("pt-clo-%d", 1000+i))
				del[i] = time.Since(t0)
			}(i)
		}
		wg.Wait()
		for _, b := range burners {
			b.Process.Kill()
			b.Wait()
		}
		fmt.Printf("burst nospawn=%-5v burners=%d N=%d  tapup ms p50=%s p95=%s max=%s | join p50=%s p95=%s | delete p50=%s p95=%s\n",
			mode, len(burners), N, pct(tapup, .5), pct(tapup, .95), pct(tapup, 1), pct(join, .5), pct(join, .95), pct(del, .5), pct(del, .95))
		a := all[mode]
		all[mode] = [3][]time.Duration{append(a[0], tapup...), append(a[1], join...), append(a[2], del...)}
		for i := 0; i < N; i++ {
			if linkExists(fmt.Sprintf("pt-clo-%d", 1000+i)) {
				t.Errorf("pt-clo-%d still there after its delete", 1000+i)
			}
		}
	}
	for _, mode := range []bool{false, true} {
		a := all[mode]
		fmt.Printf("bursts nospawn=%-5v burners=%d rounds=%d n=%d  tapup ms p50=%s p95=%s | join p50=%s p95=%s | delete p50=%s p95=%s\n",
			mode, burn, rounds, len(a[0]), pct(a[0], .5), pct(a[0], .95), pct(a[1], .5), pct(a[1], .95), pct(a[2], .5), pct(a[2], .95))
	}
}

// linkState is what `ip -d -j link show` says of a link, minus what differs
// between two lives by design (index, name, address, statistics), plus its
// TAP flags and bridge-port settings from sysfs.
func linkState(t *testing.T, name string, n int) string {
	t.Helper()
	out, err := exec.Command("ip", "-d", "-j", "link", "show", "dev", name).Output()
	if err != nil {
		t.Fatalf("ip link show %s: %v", name, err)
	}
	var v []map[string]any
	if err := json.Unmarshal(out, &v); err != nil || len(v) != 1 {
		t.Fatalf("ip -j link show %s: %v %s", name, err, out)
	}
	for _, k := range []string{"ifindex", "ifname", "address", "broadcast", "stats64", "addr_info", "altnames", "inet6_addr_gen_mode"} {
		delete(v[0], k)
	}
	if li, ok := v[0]["linkinfo"].(map[string]any); ok {
		if ii, ok := li["info_slave_data"].(map[string]any); ok {
			for _, k := range []string{"id", "no", "bridge_id", "root_id", "hold_timer", "message_age_timer", "forward_delay_timer", "topology_change_ack", "config_pending", "state"} {
				delete(ii, k)
			}
		}
	}
	b, _ := json.Marshal(v[0])
	var sb strings.Builder
	sb.WriteString(name + " " + string(b) + "\n")
	tf, _ := os.ReadFile(filepath.Join(netClassDir, name, "tun_flags"))
	sb.WriteString(name + " tun_flags=" + strings.TrimSpace(string(tf)) + "\n")
	ents, _ := os.ReadDir(filepath.Join(netClassDir, name, "brport"))
	for _, e := range ents {
		switch e.Name() {
		case "port_no", "port_id", "designated_port", "designated_cost", "designated_bridge", "designated_root", "bridge",
			"hold_timer", "message_age_timer", "forward_delay_timer", "state", "change_ack", "config_pending":
			continue
		}
		v, err := os.ReadFile(filepath.Join(netClassDir, name, "brport", e.Name()))
		if err == nil {
			sb.WriteString(fmt.Sprintf("%s brport/%s=%s\n", name, e.Name(), strings.TrimSpace(string(v))))
		}
	}
	return sb.String()
}

// tcState is the fair-share classes and filters of one life's guest (class id
// 2NN) on both devices, and the TAPs' qdiscs and ingress filters.
func tcState(t *testing.T, n int) string {
	t.Helper()
	var sb strings.Builder
	id := fmt.Sprintf("2%02x", n)
	stat := regexp.MustCompile(`(?m)^\s*(Sent|backlog|rate|lended|tokens|maxpacket|new_flows_len|drop_overlimits).*$`)
	// Handles the kernel picks itself (a leaf qdisc's, an action's index) differ between lives.
	auto := regexp.MustCompile(`leaf [0-9a-f]+:|index \d+ ref`)
	for _, args := range [][]string{
		{"class", "show", "dev", fairTxDev, "classid", "1:" + id},
		{"class", "show", "dev", bridgeName, "classid", "2:" + id},
		{"filter", "show", "dev", bridgeName},
		{"qdisc", "show", "dev", fmt.Sprintf("pt-clo-%d", n)},
		{"qdisc", "show", "dev", fmt.Sprintf("pt-tap-%d", n)},
		{"filter", "show", "dev", fmt.Sprintf("pt-clo-%d", n), "ingress"},
		{"filter", "show", "dev", fmt.Sprintf("pt-tap-%d", n), "ingress"},
	} {
		out, _ := exec.Command("tc", append([]string{"-s"}, args...)...).CombinedOutput()
		sb.WriteString("tc " + strings.Join(args, " ") + "\n" + auto.ReplaceAllString(stat.ReplaceAllString(string(out), ""), "<auto>") + "\n")
	}
	// Filters of other lives on pt-br0 (an id of the off run) are not this life's.
	keep := []string{}
	for _, l := range strings.Split(sb.String(), "\n") {
		if strings.Contains(l, "handle 0x2") && !strings.Contains(l, "handle 0x"+id) {
			continue
		}
		keep = append(keep, l)
	}
	return strings.Join(keep, "\n")
}
