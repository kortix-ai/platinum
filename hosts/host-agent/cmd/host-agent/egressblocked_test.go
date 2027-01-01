package main

import (
	"encoding/binary"
	"errors"
	"net/netip"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/egresspolicy"
	"github.com/mdlayher/netlink"
)

func blockedSnapshotForTest(sid string) ([]egresspolicy.BlockedEntry, uint64) {
	blockedLogs.Lock()
	l := blockedLogs.m[sid]
	blockedLogs.Unlock()
	if l == nil {
		return nil, 0
	}
	return l.Snapshot()
}

func ipv4Packet(dst string, proto byte, dport uint16) []byte {
	p := make([]byte, 28)
	p[0] = 0x45
	p[9] = proto
	d := netip.MustParseAddr(dst).As4()
	copy(p[16:20], d[:])
	binary.BigEndian.PutUint16(p[22:24], dport)
	return p
}

func TestParseDroppedPacketReadsOnlyAddressProtocolAndPort(t *testing.T) {
	for _, c := range []struct {
		pkt   []byte
		dst   string
		proto string
		port  int
	}{
		{ipv4Packet("162.159.200.1", 17, 123), "162.159.200.1", "udp", 123},
		{ipv4Packet("8.8.8.8", 6, 443), "8.8.8.8", "tcp", 443},
		{ipv4Packet("8.8.4.4", 1, 0), "8.8.4.4", "icmp", 0},
	} {
		d, ok := parseDroppedPacket(c.pkt)
		if !ok || d.dst.String() != c.dst || d.proto != c.proto || d.port != c.port {
			t.Fatalf("parse %s: got %+v ok=%v", c.dst, d, ok)
		}
	}
	v6 := make([]byte, 44)
	v6[0], v6[6] = 0x60, 6
	copy(v6[24:40], netip.MustParseAddr("2606:4700::1111").AsSlice())
	binary.BigEndian.PutUint16(v6[42:44], 443)
	if d, ok := parseDroppedPacket(v6); !ok || d.dst.String() != "2606:4700::1111" || d.port != 443 || d.proto != "tcp" {
		t.Fatalf("ipv6: %+v %v", d, ok)
	}
	if _, ok := parseDroppedPacket([]byte{0x45, 0}); ok {
		t.Fatal("a truncated packet must be ignored")
	}
}

func TestDropLogMessageMapsTheChainPrefixToItsSandbox(t *testing.T) {
	setVMsByID(t, map[string]*vmEntry{"sbx_nflog": {tapName: "pt-tap-7", ip: "10.42.0.7"}})
	forgetBlocked("sbx_nflog")
	ae := netlink.NewAttributeEncoder()
	ae.ByteOrder = binary.BigEndian
	ae.String(nfulaPrefix, egressChainName("pt-tap-7"))
	ae.Bytes(nfulaPayload, ipv4Packet("162.159.200.1", 17, 123))
	attrs, _ := ae.Encode()
	m := netlink.Message{Header: netlink.Header{Type: netlink.HeaderType(nfnlSubsysULOG<<8 | nfulnlMsgPacket)},
		Data: append([]byte{2, 0, 0x10, 0x72}, attrs...)}
	prefix, d, ok := parseDropLogMessage(m)
	if !ok {
		t.Fatal("NFLOG packet message not parsed")
	}
	recordDropFromChain(prefix, d)
	recordDropFromChain(prefix, d)
	got, _ := blockedSnapshotForTest("sbx_nflog")
	if len(got) != 1 || got[0].Destination != "162.159.200.1" || got[0].Port != 123 || got[0].Protocol != "udp" ||
		got[0].Via != egresspolicy.ViaFirewall || got[0].Count != 2 {
		t.Fatalf("blocked log = %+v", got)
	}
	r, err := blockedReport("sbx_nflog")
	if err != nil || r["capacity"] != egresspolicy.BlockedCapacity {
		t.Fatalf("report: %v %v", r, err)
	}
	if _, err := blockedReport("sbx_not_here"); err == nil || !strings.Contains(err.Error(), "not running on this host") {
		t.Fatalf("a sandbox not on this host must be an error, got %v", err)
	}
}

func TestProxyRefusalsAreRecordedByNameAndPort(t *testing.T) {
	sid := "sbx_proxy_blocked"
	forgetBlocked(sid)
	ent := &proxyEntry{sandboxID: sid}
	dst := netip.MustParseAddrPort("142.250.74.36:443")
	proxyLog(ent, "deny", "WWW.Google.com.", dst, "")
	proxyLog(ent, "connect-refused", "www.google.com:443", netip.MustParseAddrPort("162.159.142.41:80"), "")
	proxyLog(ent, "deny", "", netip.MustParseAddrPort("8.8.8.8:443"), "")
	proxyLog(ent, "splice", "postman-echo.com", dst, "") // allowed: not recorded
	got, _ := blockedSnapshotForTest(sid)
	seen := map[string]int{}
	for _, e := range got {
		if e.Protocol != "tcp" || e.Via != egresspolicy.ViaProxy || strings.ContainsAny(e.Destination, "/?") {
			t.Fatalf("bad proxy entry %+v", e)
		}
		seen[e.Destination+":"+itoa(e.Port)]++
	}
	for _, k := range []string{"www.google.com:443", "www.google.com:80", "8.8.8.8:443"} {
		if seen[k] != 1 {
			t.Fatalf("missing %s in %+v", k, got)
		}
	}
	if len(got) != 3 {
		t.Fatalf("an allowed connection was recorded: %+v", got)
	}
}

// TestDropLogEndToEndInANetns proves the kernel half: an nft rule built by
// DropLogRule copies a dropped packet over NFLOG to bindDropLog's socket.
// It needs root and its own network namespace, so it runs only when asked:
//
//	sudo unshare -n env PATH=$PATH PT_NFLOG_E2E=1 go test -run TestDropLogEndToEndInANetns ./cmd/host-agent/
func TestDropLogEndToEndInANetns(t *testing.T) {
	if os.Getenv("PT_NFLOG_E2E") != "1" || os.Geteuid() != 0 {
		t.Skip("set PT_NFLOG_E2E=1 and run as root inside `unshare -n`")
	}
	sh := func(args ...string) {
		t.Helper()
		if out, err := exec.Command(args[0], args[1:]...).CombinedOutput(); err != nil {
			t.Fatalf("%v: %v: %s", args, err, out)
		}
	}
	sh("ip", "link", "set", "lo", "up")
	sh("ip", "link", "add", "d0", "type", "dummy")
	sh("ip", "addr", "add", "198.51.100.1/24", "dev", "d0")
	sh("ip", "link", "set", "d0", "up")
	sh("ip", "route", "replace", "default", "dev", "d0")
	c, err := bindDropLog(egresspolicy.DropLogGroup)
	if err != nil {
		t.Fatalf("bind NFLOG: %v", err)
	}
	defer c.Close()
	rule := append([]string{"add", "rule", "inet", "t", "out", "ip", "daddr", "203.0.113.9"}, egresspolicy.DropLogRule("egress_pt_tap_e2e")...)
	sh("nft", "add", "table", "inet", "t")
	sh("nft", "add", "chain", "inet", "t", "out", "{ type filter hook output priority 0 ; policy accept ; }")
	cmd := exec.Command("nft", rule...)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("nft rejected DropLogRule: %v: %s", err, out)
	}
	sh("nft", "add", "rule", "inet", "t", "out", "ip", "daddr", "203.0.113.9", "drop")
	got := make(chan string, 4)
	go readDropLog(c, func(prefix string, d droppedPacket) {
		got <- prefix + " " + d.dst.String() + " " + d.proto + " " + itoa(d.port)
	})
	exec.Command("sh", "-c", "echo x > /dev/udp/203.0.113.9/4444 || true").Run()
	exec.Command("bash", "-c", "echo x > /dev/udp/203.0.113.9/4444").Run()
	select {
	case s := <-got:
		if s != "egress_pt_tap_e2e 203.0.113.9 udp 4444" {
			t.Fatalf("logged %q", s)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("no NFLOG copy of the dropped packet within 5 s")
	}
}

// A restrictive policy on a TAP anti-spoof does not cover is refused before
// any rule is touched: the chain is hooked by source address, so a guest that
// can forge one would leave through a chain that is not its own.
func TestRestrictivePolicyIsRefusedWhenAntispoofDoesNotCoverTheTap(t *testing.T) {
	prev := egressSpoofGate
	egressSpoofGate = func(string) bool { return false }
	t.Cleanup(func() { egressSpoofGate = prev })
	err := applyEgressPolicyToTap("sbx_spoofable", "pt-tap-3", "10.42.0.3", egresspolicy.Wire{V: 2,
		Allow: []string{"1.1.1.1/32"}, Deny: []string{egresspolicy.AllTraffic}})
	if !errors.Is(err, errSpoofable) {
		t.Fatalf("apply = %v, want errSpoofable", err)
	}
	// An open policy restricts nothing, so there is nothing to bypass.
	if !(&egresspolicy.Policy{}).Unrestricted() {
		t.Fatal("the zero policy must read as unrestricted")
	}
}

func TestAntispoofCoversNeedsEnforceAndANonExemptTap(t *testing.T) {
	t.Setenv("PT_L2_ISOLATION", "enforce")
	l2Mu.Lock()
	prevI, prevE := antispoofInstalled, antispoofExempt
	antispoofInstalled, antispoofExempt = true, []string{"pt-orphan"}
	l2Mu.Unlock()
	t.Cleanup(func() { l2Mu.Lock(); antispoofInstalled, antispoofExempt = prevI, prevE; l2Mu.Unlock() })
	if !antispoofCovers("pt-tap-1") || antispoofCovers("pt-orphan") || antispoofCovers("") {
		t.Fatal("covers must be true only for a bound, non-exempt TAP")
	}
	t.Setenv("PT_L2_ISOLATION", "audit")
	if antispoofCovers("pt-tap-1") {
		t.Fatal("audit mode only counts forged sources: it covers nothing")
	}
}

// TestRulesetsAreAcceptedByNftInANetns applies, with the real nft, every rule
// text this change emits: a per-sandbox chain with its drop-log rules, the DNS
// redirect, the resolver's input rule and the guest-input accept. A syntax nft
// refuses would fail every restrictive start, so it is proven, not assumed.
//
//	sudo unshare -n env PATH=$PATH PT_NFLOG_E2E=1 go test -run TestRulesetsAreAcceptedByNftInANetns ./cmd/host-agent/
func TestRulesetsAreAcceptedByNftInANetns(t *testing.T) {
	if os.Getenv("PT_NFLOG_E2E") != "1" || os.Geteuid() != 0 {
		t.Skip("set PT_NFLOG_E2E=1 and run as root inside `unshare -n`")
	}
	if _, err := bindDropLog(egresspolicy.DropLogGroup); err != nil {
		t.Fatalf("bind NFLOG: %v", err)
	}
	dropLogOnce.Do(func() {})
	dropLogBound.Store(true)
	t.Cleanup(func() { dropLogBound.Store(false) })
	pol, err := egresspolicy.Parse(egresspolicy.Wire{V: 2, Proxy: true,
		Allow: []string{"1.1.1.1/32"}, Deny: []string{"9.9.9.9/32", egresspolicy.AllTraffic},
		Domains: []string{"postman-echo.com", "*.wikipedia.org"}, AllowDNS: []string{"1.1.1.1/32", "8.8.8.8/32"}})
	if err != nil {
		t.Fatal(err)
	}
	chain := egressChainName("pt-tap-e2e")
	base := "add table inet platinum_filter\n" +
		"add chain inet platinum_filter forward { type filter hook forward priority 0 ; policy accept ; }\n" +
		"add chain inet platinum_filter input { type filter hook input priority 0 ; policy accept ; }\n" +
		"add table ip " + egressNatTable + "\n" +
		"add chain ip " + egressNatTable + " prerouting { type nat hook prerouting priority dstnat ; policy accept ; }\n"
	script := base + egressChainScript(chain, "10.42.0.5", pol, nil)
	for _, r := range append(pol.RedirectRules("10.42.0.5", proxyPort), pol.DNSRedirectRules("10.42.0.5", dnsPort)...) {
		script += "add rule ip " + egressNatTable + " prerouting " + strings.Join(r, " ") + "\n"
	}
	script += "insert rule inet platinum_filter input iifname pt-br0 ip saddr 10.42.0.0/16 meta l4proto { tcp, udp } th dport " +
		itoa(dnsPort) + " ct state new accept\n"
	cmd := exec.Command("nft", "-f", "-")
	cmd.Stdin = strings.NewReader(script)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("nft refused the emitted rules: %v: %s\n--- script ---\n%s", err, out, script)
	}
	out, _ := exec.Command("nft", "list", "chain", "inet", "platinum_filter", chain).CombinedOutput()
	for _, want := range []string{`log prefix "` + chain + `" group 4210`, "ip daddr 9.9.9.9 drop", "meta nfproto ipv6"} {
		if !strings.Contains(string(out), want) {
			t.Fatalf("chain lacks %q:\n%s", want, out)
		}
	}
	if strings.Contains(string(out), "dport 53 accept") {
		t.Fatalf("a default-deny chain must not accept :53 to a resolver:\n%s", out)
	}
	nat, _ := exec.Command("nft", "list", "chain", "ip", egressNatTable, "prerouting").CombinedOutput()
	if !strings.Contains(string(nat), "udp dport 53 redirect to :18053") || !strings.Contains(string(nat), "tcp dport 53 redirect to :18053") {
		t.Fatalf("DNS redirect missing:\n%s", nat)
	}
	// A restrictive install that fails part way leaves the chain dropping all.
	failClosedChain(chain)
	out, _ = exec.Command("nft", "list", "chain", "inet", "platinum_filter", chain).CombinedOutput()
	if strings.Count(string(out), "drop") != 1 || strings.Contains(string(out), "accept") {
		t.Fatalf("fail-closed chain:\n%s", out)
	}
}

// TestDefaultDenyDatapathInANetns drives applyEgressPolicyToTap against the
// real kernel: a bridge, a guest in its own network namespace on a veth "TAP",
// the bypass-matrix policy, and then the guest's own packets. It proves the DNS
// redirect, the resolver's answers and refusals, the firewall drop and its
// NFLOG record, end to end.
//
//	sudo unshare -n env PATH=$PATH PT_NFLOG_E2E=1 go test -run TestDefaultDenyDatapathInANetns ./cmd/host-agent/
func TestDefaultDenyDatapathInANetns(t *testing.T) {
	if os.Getenv("PT_NFLOG_E2E") != "1" || os.Geteuid() != 0 {
		t.Skip("set PT_NFLOG_E2E=1 and run as root inside `unshare -n`")
	}
	sh := func(args ...string) string {
		t.Helper()
		out, err := exec.Command(args[0], args[1:]...).CombinedOutput()
		if err != nil {
			t.Fatalf("%v: %v: %s", args, err, out)
		}
		return string(out)
	}
	sh("ip", "link", "set", "lo", "up")
	sh("ip", "link", "add", "up0", "type", "dummy")
	sh("ip", "addr", "add", "198.51.100.1/24", "dev", "up0")
	sh("ip", "link", "set", "up0", "up")
	sh("ip", "route", "replace", "default", "dev", "up0")
	sh("sysctl", "-qw", "net.ipv4.ip_forward=1")
	sh("ip", "link", "add", bridgeName, "type", "bridge")
	sh("ip", "addr", "add", hostGwIP+"/16", "dev", bridgeName)
	sh("ip", "link", "set", bridgeName, "up")
	sh("ip", "link", "add", "pt-tap-e2e", "type", "veth", "peer", "name", "g0")
	sh("ip", "link", "set", "pt-tap-e2e", "master", bridgeName, "up")
	guest := exec.Command("unshare", "-n", "sleep", "120")
	if err := guest.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = guest.Process.Kill(); _ = guest.Wait() })
	time.Sleep(200 * time.Millisecond)
	pid := itoa(guest.Process.Pid)
	sh("ip", "link", "set", "g0", "netns", pid)
	in := func(args ...string) (string, error) {
		out, err := exec.Command("nsenter", append([]string{"-t", pid, "-n"}, args...)...).CombinedOutput()
		return string(out), err
	}
	for _, c := range [][]string{{"ip", "link", "set", "lo", "up"}, {"ip", "addr", "add", "10.42.0.5/16", "dev", "g0"},
		{"ip", "link", "set", "g0", "up"}, {"ip", "route", "add", "default", "via", hostGwIP}} {
		if out, err := in(c...); err != nil {
			t.Fatalf("guest %v: %v %s", c, err, out)
		}
	}
	base := exec.Command("nft", "-f", "-")
	base.Stdin = strings.NewReader("add table inet platinum_filter\n" +
		"add chain inet platinum_filter forward { type filter hook forward priority 0 ; policy accept ; }\n" +
		"add chain inet platinum_filter input { type filter hook input priority 0 ; policy accept ; }\n")
	if out, err := base.CombinedOutput(); err != nil {
		t.Fatalf("base ruleset: %v %s", err, out)
	}
	setVMsByID(t, map[string]*vmEntry{"sbx_e2e": {tapName: "pt-tap-e2e", ip: "10.42.0.5"}})
	stubLookup(t, map[string][]string{"postman-echo.com": {"203.0.113.10", "192.168.1.1"}})
	prevGate := egressSpoofGate
	egressSpoofGate = func(string) bool { return true }
	t.Cleanup(func() { egressSpoofGate = prevGate })
	t.Setenv("PT_EGRESS_GUARD", "off")
	forgetBlocked("sbx_e2e")
	if err := applyEgressPolicyToTap("sbx_e2e", "pt-tap-e2e", "10.42.0.5", egresspolicy.Wire{V: 2, Proxy: true,
		Allow: []string{"1.1.1.1/32"}, Deny: []string{egresspolicy.AllTraffic},
		Domains: []string{"postman-echo.com", "*.wikipedia.org"}, AllowDNS: []string{"1.1.1.1/32", "8.8.8.8/32"}}); err != nil {
		t.Fatalf("apply: %v", err)
	}
	// One query per line: "<resolver> <transport> <name> <type>" -> "rcode answers".
	py := `
import socket,struct,sys,random
def q(name,typ):
    h=struct.pack(">HHHHHH",random.randint(0,65535),0x0100,1,0,0,0)
    b=b"".join(bytes([len(l)])+l.encode() for l in name.split("."))+b"\0"
    return h+b+struct.pack(">HH",typ,1)
for line in sys.stdin:
    srv,tr,name,typ=line.split()
    m=q(name,int(typ))
    try:
        if tr=="udp":
            s=socket.socket(socket.AF_INET,socket.SOCK_DGRAM);s.settimeout(3);s.sendto(m,(srv,53));r=s.recv(4096)
        else:
            s=socket.create_connection((srv,53),3);s.sendall(struct.pack(">H",len(m))+m);r=s.recv(4096)[2:]
        print(r[3]&15, struct.unpack(">H",r[6:8])[0], ".".join(str(x) for x in r[-4:]) if struct.unpack(">H",r[6:8])[0] else "-")
    except Exception as e:
        print("ERR",type(e).__name__,"-")
`
	cmd := exec.Command("nsenter", "-t", pid, "-n", "python3", "-c", py)
	cmd.Stdin = strings.NewReader("8.8.8.8 udp www.google.com 1\n9.9.9.9 tcp www.google.com 1\n1.1.1.1 udp x7f3a9c.tunnel.example.com 16\n" +
		"8.8.8.8 udp postman-echo.com 1\n9.9.9.9 udp en.wikipedia.org 1\n")
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("guest queries: %v %s", err, out)
	}
	lines := strings.Split(strings.TrimSpace(string(out)), "\n")
	want := []string{"5 0 -", "5 0 -", "5 0 -", "0 1 203.0.113.10", ""}
	for i, w := range want[:4] {
		if i >= len(lines) || lines[i] != w {
			t.Fatalf("query %d: got %q, want %q (all: %q)", i, lines, w, lines)
		}
	}
	// en.wikipedia.org is admitted by the wildcard; the stub does not know it: NXDOMAIN.
	if len(lines) < 5 || !strings.HasPrefix(lines[4], "3 0") {
		t.Fatalf("wildcard name: %q", lines)
	}
	// A UDP packet to a disallowed address is dropped and recorded.
	_, _ = in("python3", "-c", "import socket;s=socket.socket(socket.AF_INET,socket.SOCK_DGRAM);[s.sendto(b'x',('162.159.200.1',123)) for _ in range(3)]")
	// The kernel flushes an NFLOG batch after at most 1 s (its default timeout).
	time.Sleep(1500 * time.Millisecond)
	r, err := blockedReport("sbx_e2e")
	if err != nil {
		t.Fatal(err)
	}
	got := map[string]egresspolicy.BlockedEntry{}
	for _, e := range r["entries"].([]egresspolicy.BlockedEntry) {
		got[e.Destination+"/"+itoa(e.Port)+"/"+e.Protocol] = e
	}
	for _, k := range []string{"www.google.com/53/dns", "x7f3a9c.tunnel.example.com/53/dns", "162.159.200.1/123/udp"} {
		if _, ok := got[k]; !ok {
			rs, _ := exec.Command("nft", "-a", "list", "ruleset").CombinedOutput()
			st, _ := exec.Command("ip", "-s", "link", "show", "pt-tap-e2e").CombinedOutput()
			t.Fatalf("blocked log lacks %s: %+v\n%s\n%s", k, got, rs, st)
		}
	}
	if e := got["162.159.200.1/123/udp"]; e.Via != egresspolicy.ViaFirewall || e.Count != 3 {
		t.Fatalf("firewall entry %+v, want 3 packets via firewall", e)
	}
	if e := got["www.google.com/53/dns"]; e.Count != 2 {
		t.Fatalf("www.google.com refused twice (udp to 8.8.8.8, tcp to 9.9.9.9), entry %+v", e)
	}
}

// TestWebOnlyDatapathInANetns drives a managed-proxy browser's policy
// (egresspolicy.Wire.WebOnly) through applyEgressPolicyToTap against the real
// kernel, with a guest in its own network namespace, and counts what leaves by
// the uplink. Before webOnly (measured on Dev 2026-12-03) Chromium reached
// http://portquiz.net:8080 and Google's :5228 from the host's address. Now: a
// connect to :443 reaches the egress proxy; DNS to the image's resolver leaves;
// TCP to :8080 and :5228, DNS to another resolver, QUIC and ping leave nothing
// by the uplink. Its own device names, so it runs in the same namespace as the
// test above. NFLOG records are TestDefaultDenyDatapathInANetns's business:
// they need a real root (a user namespace gets none).
//
//	unshare -rn env PATH=$PATH PT_NFLOG_E2E=1 go test -run TestWebOnlyDatapathInANetns ./cmd/host-agent/
func TestWebOnlyDatapathInANetns(t *testing.T) {
	if os.Getenv("PT_NFLOG_E2E") != "1" || os.Geteuid() != 0 {
		t.Skip("set PT_NFLOG_E2E=1 and run as root inside `unshare -n` (or `unshare -rn`)")
	}
	sh := func(args ...string) string {
		t.Helper()
		out, err := exec.Command(args[0], args[1:]...).CombinedOutput()
		if err != nil {
			t.Fatalf("%v: %v: %s", args, err, out)
		}
		return string(out)
	}
	sh("ip", "link", "set", "lo", "up")
	sh("ip", "link", "add", "upw0", "type", "dummy")
	sh("ip", "addr", "add", "198.51.100.1/24", "dev", "upw0")
	sh("ip", "link", "set", "upw0", "up")
	sh("ip", "route", "replace", "default", "dev", "upw0")
	sh("sysctl", "-qw", "net.ipv4.ip_forward=1")
	if exec.Command("ip", "link", "show", bridgeName).Run() != nil {
		sh("ip", "link", "add", bridgeName, "type", "bridge")
		sh("ip", "addr", "add", hostGwIP+"/16", "dev", bridgeName)
		sh("ip", "link", "set", bridgeName, "up")
	}
	sh("ip", "link", "add", "pt-tap-web", "type", "veth", "peer", "name", "gw0")
	sh("ip", "link", "set", "pt-tap-web", "master", bridgeName, "up")
	guest := exec.Command("unshare", "-n", "sleep", "120")
	if err := guest.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = guest.Process.Kill(); _ = guest.Wait() })
	time.Sleep(200 * time.Millisecond)
	pid := itoa(guest.Process.Pid)
	sh("ip", "link", "set", "gw0", "netns", pid)
	for _, c := range [][]string{{"ip", "link", "set", "lo", "up"}, {"ip", "addr", "add", "10.42.0.6/16", "dev", "gw0"},
		{"ip", "link", "set", "gw0", "up"}, {"ip", "route", "add", "default", "via", hostGwIP}} {
		if out, err := exec.Command("nsenter", append([]string{"-t", pid, "-n"}, c...)...).CombinedOutput(); err != nil {
			t.Fatalf("guest %v: %v %s", c, err, out)
		}
	}
	// The base chains, and a counter per probe on what leaves by the uplink.
	base := exec.Command("nft", "-f", "-")
	base.Stdin = strings.NewReader("add table inet platinum_filter\n" +
		"add chain inet platinum_filter forward { type filter hook forward priority 0 ; policy accept ; }\n" +
		"add chain inet platinum_filter input { type filter hook input priority 0 ; policy accept ; }\n" +
		"add table inet webprobe\n" +
		"add chain inet webprobe out { type filter hook postrouting priority 100 ; policy accept ; }\n" +
		"add rule inet webprobe out oifname upw0 ip daddr 8.8.8.8 udp dport 53 counter comment \"dns_resolver\"\n" +
		"add rule inet webprobe out oifname upw0 ip daddr 9.9.9.9 counter comment \"dns_other\"\n" +
		"add rule inet webprobe out oifname upw0 tcp dport 8080 counter comment \"tcp_8080\"\n" +
		"add rule inet webprobe out oifname upw0 tcp dport 5228 counter comment \"tcp_5228\"\n" +
		"add rule inet webprobe out oifname upw0 udp dport 443 counter comment \"quic\"\n" +
		"add rule inet webprobe out oifname upw0 icmp type echo-request counter comment \"ping\"\n" +
		"add rule inet webprobe out oifname upw0 tcp dport 443 counter comment \"tcp_443_direct\"\n")
	if out, err := base.CombinedOutput(); err != nil {
		t.Fatalf("base ruleset: %v %s", err, out)
	}
	setVMsByID(t, map[string]*vmEntry{"sbx_web": {tapName: "pt-tap-web", ip: "10.42.0.6"}})
	prevGate := egressSpoofGate
	egressSpoofGate = func(string) bool { return true }
	t.Cleanup(func() { egressSpoofGate = prevGate })
	t.Setenv("PT_EGRESS_GUARD", "off")
	if err := applyEgressPolicyToTap("sbx_web", "pt-tap-web", "10.42.0.6", egresspolicy.Wire{V: 2, Proxy: true,
		Upstream: true, WebOnly: true, AllowDNS: []string{"1.1.1.1/32", "8.8.8.8/32"}}); err != nil {
		t.Fatalf("apply: %v", err)
	}
	t.Cleanup(func() { proxyUnregister("10.42.0.6") })
	py := `
import socket,sys
for line in sys.stdin:
    kind,host,port=line.split()
    port=int(port)
    try:
        if kind=="tcp":
            s=socket.socket();s.settimeout(1.5);s.connect((host,port));print("open")
        elif kind=="udp":
            s=socket.socket(socket.AF_INET,socket.SOCK_DGRAM);s.sendto(b"\x12\x34\x01\x00\x00\x01\x00\x00\x00\x00\x00\x00\x00\x00\x01\x00\x01",(host,port));print("sent")
        else:
            s=socket.socket(socket.AF_INET,socket.SOCK_RAW,socket.IPPROTO_ICMP);s.sendto(b"\x08\x00\xf7\xff\x00\x00\x00\x00",(host,0));print("sent")
    except socket.timeout:
        print("timeout")
    except Exception as e:
        print(type(e).__name__)
`
	cmd := exec.Command("nsenter", "-t", pid, "-n", "python3", "-c", py)
	cmd.Stdin = strings.NewReader("tcp 198.51.100.7 443\ntcp 198.51.100.7 8080\ntcp 198.51.100.7 5228\n" +
		"udp 8.8.8.8 53\nudp 9.9.9.9 53\nudp 198.51.100.7 443\nicmp 198.51.100.7 0\n")
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("guest probes: %v %s", err, out)
	}
	got := strings.Split(strings.TrimSpace(string(out)), "\n")
	// :443 is taken by the egress proxy (the connect completes on this host);
	// :8080 and :5228 are dropped, so the connects time out.
	if len(got) != 7 || got[0] != "open" || got[1] != "timeout" || got[2] != "timeout" {
		t.Fatalf("guest saw %q, want open, timeout, timeout, then four sends", got)
	}
	counters, _ := exec.Command("nft", "list", "table", "inet", "webprobe").CombinedOutput()
	count := func(name string) string {
		for _, l := range strings.Split(string(counters), "\n") {
			if strings.Contains(l, `comment "`+name+`"`) {
				f := strings.Fields(l[strings.Index(l, "packets"):])
				return f[1]
			}
		}
		t.Fatalf("no counter %s:\n%s", name, counters)
		return ""
	}
	if count("dns_resolver") != "1" {
		t.Fatalf("DNS to the image's resolver must leave (1 packet):\n%s", counters)
	}
	for _, name := range []string{"dns_other", "tcp_8080", "tcp_5228", "quic", "ping", "tcp_443_direct"} {
		if count(name) != "0" {
			t.Fatalf("%s left by the uplink under webOnly:\n%s", name, counters)
		}
	}
	// nft took the chain as emitted: it ends in the drop, after its log copy
	// when this namespace has an NFLOG listener.
	chain, _ := exec.Command("nft", "list", "chain", "inet", "platinum_filter", egressChainName("pt-tap-web")).CombinedOutput()
	rules := strings.Split(strings.TrimSpace(string(chain)), "\n")
	if len(rules) < 3 || strings.TrimSpace(rules[len(rules)-3]) != "drop" {
		t.Fatalf("the chain does not end in a drop:\n%s", chain)
	}
	if dropLogBound.Load() && !strings.Contains(string(chain), `log prefix "`+egressChainName("pt-tap-web")+`" group 4210`) {
		t.Fatalf("the terminal drop has no log copy:\n%s", chain)
	}
}
