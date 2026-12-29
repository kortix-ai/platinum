package main

import (
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/egresspolicy"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/l2iso"
)

// A build in a VM reaches nothing that a build on the host does not.
func TestABuildVMReachesWhatABuildDoes(t *testing.T) {
	pol, err := egresspolicy.Parse(*buildVMEgress())
	if err != nil {
		t.Fatal(err)
	}
	reaches := func(a netip.Addr) bool { return pol.Decide("", a) != egresspolicy.VerdictDeny }
	for _, net := range strings.Split(strings.Trim(l2iso.BuildGuardIPv4Drops, "{ }")+", 169.254.0.0/16", ", ") {
		p := netip.MustParsePrefix(net)
		if !reaches(p.Addr().Prev()) || reaches(p.Addr()) || reaches(p.Addr().Next()) {
			t.Errorf("%s: want it refused, and what is before it not", p)
		}
	}
	if pol.Unrestricted() || pol.Proxy || pol.DefaultDeny() || !reaches(netip.MustParseAddr("1.1.1.1")) {
		t.Errorf("policy = %+v", pol)
	}
}

func TestBuildVMAddressesAreNoSandboxes(t *testing.T) {
	block := netip.MustParsePrefix(l2iso.BuildVMNet4)
	for n := buildVMFirstIP; n <= buildVMLastIP; n++ {
		if !block.Contains(netip.MustParseAddr(encodeIP(n))) || n >= ipMinNum {
			t.Fatalf("%s: not in %s, or a sandbox may get it", encodeIP(n), block)
		}
	}
	if block.Contains(netip.MustParseAddr(hostGwIP)) {
		t.Fatal("the gateway is in the block")
	}
	var got []int
	defer func() {
		for _, n := range got {
			releaseIP(n)
		}
	}()
	for range 1000 {
		n, err := takeBuildVMIP()
		if err != nil {
			break
		}
		got = append(got, n)
	}
	if len(got) != buildVMLastIP-buildVMFirstIP+1 {
		t.Fatalf("%d addresses", len(got))
	}
}

func TestABuildVMsTrafficIsNoSandboxes(t *testing.T) {
	id, _ := newBuildVMID()
	meter.Lock()
	defer meter.Unlock()
	if meterPrepareLocked(id, "pt-tap-none", "10.42.0.128") != nil || meterPrepareLocked("sbx_01", "pt-tap-none", "10.42.1.9") == nil {
		t.Error("metered as a sandbox's, or a sandbox is not")
	}
}

// A sandbox whose memory holds an address of the build VMs is told so, not cut off.
func TestNoSandboxComesBackOnABuildVMsAddress(t *testing.T) {
	withCleanIPPool(t)
	for ip, refused := range map[string]bool{"10.42.0.127": false, "10.42.0.128": true, "10.42.0.255": true, "10.42.1.128": false} {
		early := precheckArrivingResumeIP("sbx_old", ip)
		if _, err := reclaimGuestIP("sbx_old", ip); (err != nil) != refused || (early != nil) != refused {
			t.Errorf("%s: resume %v, its precheck %v", ip, err, early)
		}
		// On another host it is the same, so the control plane must not look for one.
		if refused && (early == nil || !strings.Contains(early.Error(), "kept for template builds") || isGuestIPConflictRefusal(early.Error())) {
			t.Errorf("%s: %v", ip, early)
		}
	}

	old := dataRoot
	t.Cleanup(func() { dataRoot = old })
	dataRoot = t.TempDir()
	disk := filepath.Join(dataRoot, "vms", "sbx_old", "rootfs.ext4")
	snap := filepath.Join(dataRoot, "snapshots", "sbx_old", "snap_old")
	for path, is := range map[string]string{
		disk:                               "the sandbox's",
		filepath.Join(snap, "rootfs.ext4"): "the snapshot's",
		filepath.Join(snap, "config.json"): `{"disks":[{"path":"` + disk + `"}],"net":[{"tap":"pt-tap-1","mac":"` + guestMAC(200) + `"}]}`,
	} {
		_ = os.MkdirAll(filepath.Dir(path), 0o755)
		if err := os.WriteFile(path, []byte(is), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	trackFakeVM("sbx_old", "10.42.0.200")
	vmsMu.Lock()
	vms["sbx_old"].jailDir = filepath.Dir(disk)
	vmsMu.Unlock()
	_, err := restoreVM("sbx_old", "snap_old", 3, false, "", "/nowhere", "/nowhere", 0, nil)
	if err == nil || !strings.Contains(err.Error(), "create a new sandbox from the snapshot") {
		t.Errorf("restore: %v", err)
	}
	if b, _ := os.ReadFile(disk); string(b) != "the sandbox's" {
		t.Errorf("a refused restore changed the disk: %q", b)
	}
	if _, runs := tracked("sbx_old"); !runs {
		t.Error("a refused restore ended the sandbox")
	}
	restore := caseBody(t, srcOf(t, "main.go"), "sandbox.restore")
	if ask, closes := strings.Index(restore, "refuseBuildVMAddress("), strings.Index(restore, "volFinalCommitAndClose("); ask < 0 || closes < ask {
		t.Error("the volumes of the sandbox are closed before the restore is refused")
	}
	if err := os.WriteFile(filepath.Join(snap, "snap-meta.json"), []byte(`{"diskOnly":true}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := refuseBuildVMAddress("sbx_old", "snap_old"); err != nil {
		t.Errorf("a snapshot of the disk alone, which starts on a new address: %v", err)
	}

	// A fork wakes up with its template's address and leaves it for one of its own.
	ipMu.Lock()
	saved := templateIPClaims
	templateIPClaims = map[int]bool{buildVMFirstIP: true}
	ipMu.Unlock()
	n, err := takeBuildVMIP()
	ipMu.Lock()
	templateIPClaims = saved
	ipMu.Unlock()
	if err != nil || n == buildVMFirstIP {
		t.Errorf("a build VM got the address its forks wake up with: %d, %v", n, err)
	}
}
