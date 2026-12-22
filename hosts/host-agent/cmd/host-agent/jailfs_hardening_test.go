package main

import (
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/egresspolicy"
)

func TestOpenInJailRefusesSymlinksAndTraversal(t *testing.T) {
	outsideDir := t.TempDir()
	secret := filepath.Join(outsideDir, "host.env")
	if err := os.WriteFile(secret, []byte("SECRET=1\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	jail := t.TempDir()

	// Symlink to outside file must be rejected by openRegularInJail,
	// writeFileInJail, readFileInJailCapped, truncateRegularInJail, capCHLog,
	// openLogShared, and verifySocketInJail.
	linkPath := filepath.Join(jail, "ch.log")
	if err := os.Symlink(secret, linkPath); err != nil {
		t.Fatal(err)
	}
	if _, err := openRegularInJail(jail, "ch.log", uint64(os.O_RDONLY), 0); err == nil {
		t.Fatal("openRegularInJail followed symlink outside jail")
	}
	if err := writeFileInJail(jail, "ch.log", []byte("overwrite"), 0o644); err == nil {
		t.Fatal("writeFileInJail followed symlink outside jail")
	}
	if _, err := readFileInJailCapped(jail, "ch.log", 1024); err == nil {
		t.Fatal("readFileInJailCapped followed symlink outside jail")
	}
	if err := truncateRegularInJail(jail, "ch.log", 1); err == nil {
		t.Fatal("truncateRegularInJail followed symlink outside jail")
	}
	if capCHLog(linkPath, 0, 1) {
		t.Fatal("capCHLog truncated symlink target")
	}
	if f := openLogShared(jail, "ch.log"); f != nil {
		f.Close()
		t.Fatal("openLogShared opened symlink target")
	}
	if tail := chLogTail(jail, 1024); tail != "" {
		t.Fatalf("chLogTail leaked symlink target: %q", tail)
	}
	// Traversal via .. must be rejected.
	if _, err := openRegularInJail(jail, "../"+filepath.Base(outsideDir)+"/host.env", uint64(os.O_RDONLY), 0); err == nil {
		t.Fatal("openRegularInJail allowed .. traversal")
	}
	// Target file must remain completely untouched.
	got, err := os.ReadFile(secret)
	if err != nil || string(got) != "SECRET=1\n" {
		t.Fatalf("outside file mutated: %q err=%v", string(got), err)
	}
}

func TestVerifySocketInJailRefusesSymlinkToVictimSocket(t *testing.T) {
	victimDir := t.TempDir()
	victimSock := filepath.Join(victimDir, "vsock.sock")
	ln, err := net.Listen("unix", victimSock)
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()

	attackerDir := t.TempDir()
	if err := os.Symlink(victimSock, filepath.Join(attackerDir, "vsock.sock")); err != nil {
		t.Fatal(err)
	}
	if err := verifySocketInJail(attackerDir, "vsock.sock"); err == nil {
		t.Fatal("verifySocketInJail accepted symlink pointing to victim socket")
	}
	if err := verifySocketInJail(victimDir, "vsock.sock"); err != nil {
		t.Fatalf("verifySocketInJail rejected real socket: %v", err)
	}
}

func TestCHRestoreSourcesRejectsStopSnapAndArbitraryHostTargets(t *testing.T) {
	h := newPerVMHarness(t)
	outside := t.TempDir()
	secret := filepath.Join(outside, "host.env")
	if err := os.WriteFile(secret, []byte("TOKEN=x\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	j := h.jail("sbx_evil")
	// 1. Symlink inside stop-snap pointing to host secret must never return any source.
	snapDir := filepath.Join(j, "stop-snap")
	_ = os.Remove(filepath.Join(snapDir, "memory-ranges"))
	if err := os.Symlink(secret, filepath.Join(snapDir, "memory-ranges")); err != nil {
		t.Fatal(err)
	}
	if got := chRestoreSources(j, []string{"--restore", "source_url=file://" + snapDir + ",resume=true"}); len(got) != 0 {
		t.Fatalf("stop-snap symlink returned external restore sources: %+v", got)
	}

	// 2. Non-stop-snap restore dir symlinking outside snapshot roots must also be refused.
	cloneDir := filepath.Join(j, "clone-snap")
	if err := os.MkdirAll(cloneDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(secret, filepath.Join(cloneDir, "state.json")); err != nil {
		t.Fatal(err)
	}
	if got := chRestoreSources(j, []string{"--restore", "source_url=file://" + cloneDir + ",resume=true"}); len(got) != 0 {
		t.Fatalf("clone-snap symlink outside snapshot roots returned sources: %+v", got)
	}
}

func TestValidateStopSnapMetaNetworkRejectsInjection(t *testing.T) {
	good := stopSnapMeta{
		IP:     "10.42.0.10",
		Mac:    "02:42:00:00:00:0a",
		Tap:    "pt-tap-10",
		Rootfs: "/var/platinum/data/vms/sbx_1/rootfs.ext4",
		Cpu:    2,
		RamMb:  1024,
	}
	if err := validateStopSnapMetaNetwork(good); err != nil {
		t.Fatalf("valid meta rejected: %v", err)
	}

	badCases := []struct {
		name string
		mod  func(*stopSnapMeta)
	}{
		{"nft injection in mac", func(m *stopSnapMeta) { m.Mac = "02:42:00:00:00:0a }\nflush table bridge pt_l2_v1\n#" }},
		{"non-pt tap deletion", func(m *stopSnapMeta) { m.Tap = "eth0" }},
		{"bridge tap name", func(m *stopSnapMeta) { m.Tap = "pt-br0;rm" }},
		{"ip outside guest subnet", func(m *stopSnapMeta) { m.IP = "127.0.0.1" }},
		{"ipv6 in ip4 field", func(m *stopSnapMeta) { m.IP = "::1" }},
	}
	for _, tc := range badCases {
		m := good
		tc.mod(&m)
		if err := validateStopSnapMetaNetwork(m); err == nil {
			t.Errorf("%s: expected error, got nil", tc.name)
		}
	}
}

func TestVerifyNoSymlinksInTreeAndGitSourceFlags(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "package.json"), []byte("{}"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := verifyNoSymlinksInTree(dir); err != nil {
		t.Fatalf("clean tree rejected: %v", err)
	}
	if err := os.Symlink("/etc/hostname", filepath.Join(dir, "nixpacks.toml")); err != nil {
		t.Fatal(err)
	}
	if err := verifyNoSymlinksInTree(dir); err == nil {
		t.Fatal("tree containing symlink was accepted")
	}

	cmds := gitSourceCommands("https://example.com/repo.git", "main", "", dir)
	joined := strings.Join(cmds[0], " ")
	if !strings.Contains(joined, "core.symlinks=false") {
		t.Fatalf("git clone missing core.symlinks=false: %s", joined)
	}
	if !strings.Contains(joined, "http.followRedirects=false") || !strings.Contains(joined, "protocol.allow=never") {
		t.Fatalf("git clone missing redirect/protocol restrictions: %s", joined)
	}
}

func TestVolPauseFinishClearsForgedVolMetaWhenEmpty(t *testing.T) {
	snapDir := t.TempDir()
	forged := filepath.Join(snapDir, volMetaFile)
	if err := os.WriteFile(forged, []byte(`[{"mount":{"mountId":"m1","volumeId":"v1","orgId":"victim"}}]`), 0o644); err != nil {
		t.Fatal(err)
	}
	var s *volPauseState
	_ = s.finish(snapDir)
	if _, err := os.Lstat(forged); !os.IsNotExist(err) {
		t.Fatalf("expected forged vol-meta.json to be removed when no volumes attached, err=%v", err)
	}
}

func TestValidTransferHostAndSanitizeGuestReason(t *testing.T) {
	if !validTransferHost("10.0.0.5") || !validTransferHost("host-1.internal") {
		t.Fatal("valid transfer hosts rejected")
	}
	for _, bad := range []string{"", "-oProxyCommand=sh", "1.2.3.4;id", "1.2.3.4 foo", "a/b"} {
		if validTransferHost(bad) {
			t.Errorf("bad transfer host %q accepted", bad)
		}
	}
	long := strings.Repeat("a", 400) + "\x00\x1b[31m"
	clean := sanitizeGuestReason(long)
	if len(clean) != 256 {
		t.Fatalf("expected capped 256 len, got %d", len(clean))
	}
}

func TestEgressDNSTCPCapsConnectionsAndQueryLen(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()

	// Seed a dummy dnsEntry for 127.0.0.1 so serveDNSTCP admits loopback test dials.
	dnsReg.Lock()
	prev, hadPrev := dnsReg.byIP["127.0.0.1"]
	dnsReg.byIP["127.0.0.1"] = dnsEntry{sandboxID: "sbx_dnstest"}
	dnsReg.Unlock()
	defer func() {
		dnsReg.Lock()
		if hadPrev {
			dnsReg.byIP["127.0.0.1"] = prev
		} else {
			delete(dnsReg.byIP, "127.0.0.1")
		}
		dnsReg.Unlock()
	}()

	go serveDNSTCP(ln)

	// Send an oversized length prefix (65000 > dnsTCPMaxQueryLen=4096) and verify
	// the server closes immediately without waiting for 65000 bytes.
	c, err := net.DialTimeout("tcp", ln.Addr().String(), time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	_, _ = c.Write([]byte{0xfd, 0xe8}) // 65000
	_ = c.SetReadDeadline(time.Now().Add(time.Second))
	buf := make([]byte, 1)
	if n, err := c.Read(buf); err == nil || n != 0 {
		t.Fatalf("expected immediate close on oversized DNS query, got n=%d err=%v", n, err)
	}
}

func TestDialUpstreamForPolicyRejectsPrivateOnExplicitDeny(t *testing.T) {
	pol, err := egresspolicy.Parse(egresspolicy.Wire{
		V:    2,
		Deny: []string{"1.2.3.4/32"},
	})
	if err != nil {
		t.Fatal(err)
	}
	// Also verify bootTestTemplate's deny-all policy parses cleanly and denies egress.
	bootPol, err := egresspolicy.Parse(egresspolicy.Wire{V: 2, Deny: []string{"0.0.0.0/0"}})
	if err != nil {
		t.Fatalf("bootTest deny-all policy failed Parse: %v", err)
	}
	if !bootPol.DefaultDeny() {
		t.Fatal("bootTest deny-all policy should be DefaultDeny")
	}
	prevLookup := lookupUpstreamIPsFn
	prevDial := dialUpstreamFn
	t.Cleanup(func() {
		lookupUpstreamIPsFn = prevLookup
		dialUpstreamFn = prevDial
	})

	lookupUpstreamIPsFn = func(host string) ([]netip.Addr, error) {
		return []netip.Addr{
			netip.MustParseAddr("10.0.0.5"),
			netip.MustParseAddr("192.168.1.2"),
		}, nil
	}
	dialed := 0
	dialUpstreamFn = func(v egresspolicy.Verdict, host string, dst netip.AddrPort, port int) (net.Conn, error) {
		dialed++
		a, b := net.Pipe()
		_ = b.Close()
		return a, nil
	}

	_, err = dialUpstreamForPolicy(pol, egresspolicy.VerdictAllowByDomain, "rebind.example.com", netip.MustParseAddrPort("93.184.216.34:443"), 443)
	if err == nil {
		t.Fatal("dialUpstreamForPolicy dialed private IP under explicit-deny policy")
	}
	if dialed != 0 {
		t.Fatalf("expected 0 dial attempts for private IPs, got %d", dialed)
	}
}

func TestSnapshotConfigHelpersRefuseSymlinks(t *testing.T) {
	outside := t.TempDir()
	secret := filepath.Join(outside, "host.env")
	if err := os.WriteFile(secret, []byte("SECRET=stay\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	snapDir := t.TempDir()
	// 1. Symlink at config.json itself must be rejected by both helpers.
	cfgPath := filepath.Join(snapDir, "config.json")
	if err := os.Symlink(secret, cfgPath); err != nil {
		t.Fatal(err)
	}
	if err := bufferRootDiskInSnapshot(cfgPath); err == nil {
		t.Fatal("bufferRootDiskInSnapshot followed symlink at config.json")
	}
	if _, err := stripSnapshotFSDevices(cfgPath); err == nil {
		t.Fatal("stripSnapshotFSDevices followed symlink at config.json")
	}

	// 2. Real config.json + pre-planted symlink at .rootdisk.new / .fs-strip.new
	// must NEVER write through the symlink to secret.
	_ = os.Remove(cfgPath)
	rawCfg := `{"disks":[{"path":"/var/platinum/data/vms/s1/rootfs.ext4","direct":true}],"fs":[{"tag":"x"}]}`
	if err := os.WriteFile(cfgPath, []byte(rawCfg), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(secret, cfgPath+".rootdisk.new"); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(secret, cfgPath+".fs-strip.new"); err != nil {
		t.Fatal(err)
	}
	if err := bufferRootDiskInSnapshot(cfgPath); err != nil {
		t.Fatalf("bufferRootDiskInSnapshot failed with staged symlink removed: %v", err)
	}
	if _, err := stripSnapshotFSDevices(cfgPath); err != nil {
		t.Fatalf("stripSnapshotFSDevices failed with staged symlink removed: %v", err)
	}
	got, err := os.ReadFile(secret)
	if err != nil || string(got) != "SECRET=stay\n" {
		t.Fatalf("outside host file modified through staged symlink: %q err=%v", string(got), err)
	}
}

func BenchmarkOpenInJailRegular(b *testing.B) {
	jail := b.TempDir()
	if err := os.WriteFile(filepath.Join(jail, "marker"), []byte("ok"), 0o644); err != nil {
		b.Fatal(err)
	}
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if err := verifyRegularInJail(jail, "marker"); err != nil {
			b.Fatal(err)
		}
	}
}

func BenchmarkValidateStopSnapMetaNetwork(b *testing.B) {
	m := stopSnapMeta{
		IP:     "10.42.0.10",
		Mac:    "02:42:00:00:00:0a",
		Tap:    "pt-tap-10",
		Rootfs: "/var/platinum/data/vms/sbx_1/rootfs.ext4",
		Cpu:    2,
		RamMb:  1024,
	}
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if err := validateStopSnapMetaNetwork(m); err != nil {
			b.Fatal(err)
		}
	}
}
