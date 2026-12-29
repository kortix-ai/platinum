package main

// The network of a build VM: the internet, and nothing nearer. What a build on
// the host may not reach (l2iso/buildguard.go), one in a VM may not either:
//
//   - private ranges and link-local: its egress policy (buildVMEgress), on the path
//     of its forwarded packets
//   - the host itself, its public addresses too: pt_guest_in, by the source address
//     (l2iso.BuildVMNet4). Anti-spoof keeps a VM to the address it was given.
//   - other guests: every guest's rules (pt_xtenant, pt_l2_v1)
//   - IPv6: refused to every guest whose policy is not open
//
// Names are resolved by the public resolvers in the image.

import (
	"errors"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/egresspolicy"
)

// The pool positions of l2iso.BuildVMNet4, 10.42.0.128/25, without the broadcast
// address. They are in the /24 that allocIP gives to no sandbox, so a rule that
// names them never meets one.
const (
	buildVMFirstIP = 128
	buildVMLastIP  = 254
)

// takeBuildVMIP reserves an address for one build VM. releaseIP gives it back.
func takeBuildVMIP() (int, error) {
	ipMu.Lock()
	defer ipMu.Unlock()
	for n := buildVMFirstIP; n <= buildVMLastIP; n++ {
		if !usedIPs[n] && !templateIPClaims[n] {
			usedIPs[n] = true
			return n, nil
		}
	}
	return 0, errors.New("every address for build VMs is taken")
}

// isBuildVMAddress: pool position idx is in l2iso.BuildVMNet4. A sandbox on it would run
// cut off from the host (pt_guest_in), so one whose memory holds such an address is
// refused with a text instead. allocIP never gave one since its pool starts above.
func isBuildVMAddress(idx int) bool { return idx >= buildVMFirstIP && idx <= buildVMLastIP+1 }

func buildVMEgress() *egresspolicy.Wire {
	return &egresspolicy.Wire{V: 2, Deny: []string{
		"10.0.0.0/8", "100.64.0.0/10", "169.254.0.0/16", "172.16.0.0/12", "192.168.0.0/16",
	}}
}
