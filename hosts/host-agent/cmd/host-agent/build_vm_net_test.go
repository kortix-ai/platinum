package main

import (
	"net/netip"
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
