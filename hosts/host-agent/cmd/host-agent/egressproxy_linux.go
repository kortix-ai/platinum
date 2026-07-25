//go:build linux

package main

import (
	"fmt"
	"net"
	"net/netip"
	"syscall"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/egresspolicy"
)

// soOriginalDst is the getsockopt that recovers a redirected connection's
// pre-DNAT destination from its conntrack entry. Not exported by the syscall
// package; the value is stable ABI (linux/netfilter_ipv4.h).
const soOriginalDst = 80

// originalDst returns the address the guest actually dialed, before nft
// rewrote it to this listener.
//
// Without it the proxy would know only that "something wants out on :443" and
// would have to take the guest's word for the destination — which is exactly
// the trust we are not extending.
func originalDst(c net.Conn) (netip.AddrPort, error) {
	tc, ok := c.(*net.TCPConn)
	if !ok {
		return netip.AddrPort{}, fmt.Errorf("not a TCP connection")
	}
	raw, err := tc.SyscallConn()
	if err != nil {
		return netip.AddrPort{}, err
	}
	var (
		out    netip.AddrPort
		optErr error
	)
	ctlErr := raw.Control(func(fd uintptr) {
		// The option returns a sockaddr_in in an IPv6Mreq-shaped buffer:
		//   [0:2] sin_family  [2:4] sin_port (network order)  [4:8] sin_addr
		mreq, err := syscall.GetsockoptIPv6Mreq(int(fd), syscall.IPPROTO_IP, soOriginalDst)
		if err != nil {
			optErr = err
			return
		}
		addr := netip.AddrFrom4([4]byte{mreq.Multiaddr[4], mreq.Multiaddr[5], mreq.Multiaddr[6], mreq.Multiaddr[7]})
		port := uint16(mreq.Multiaddr[2])<<8 | uint16(mreq.Multiaddr[3])
		out = netip.AddrPortFrom(addr, port)
	})
	if ctlErr != nil {
		return netip.AddrPort{}, ctlErr
	}
	if optErr != nil {
		return netip.AddrPort{}, fmt.Errorf("SO_ORIGINAL_DST: %w", optErr)
	}
	if !out.IsValid() || out.Port() == 0 {
		return netip.AddrPort{}, fmt.Errorf("SO_ORIGINAL_DST returned %v", out)
	}
	return out, nil
}

// controlDialable re-checks the destination on the real sockaddr, after
// resolution and immediately before connect(2).
//
// The address string here is what the kernel is about to dial, so a DNS answer
// that changed between our resolve and this moment cannot slip past — which is
// the whole DNS-rebinding class.
func controlDialable(_, address string, _ syscall.RawConn) error {
	ap, err := netip.ParseAddrPort(address)
	if err != nil {
		return fmt.Errorf("egress proxy: unparseable dial address %q", address)
	}
	return egresspolicy.CheckDialable(ap.Addr())
}
