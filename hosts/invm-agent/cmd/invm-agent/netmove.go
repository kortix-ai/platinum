package main

// A restored clone's network move without a link bounce: restore_init
// (restoreinit.go), and reconfigure_net when the host sends live_mac. The host
// sends either only with flags.restore_one_trip on; every other move is
// netconfApply's, as before.
//
// WHAT DROPS THE CARRIER. netconfApply's ifSetMAC takes eth0 down before its
// SIOCSIFHWADDR, for a rule virtio-net does not have: its driver sets
// IFF_LIVE_ADDR_CHANGE (virtnet_probe), so the kernel takes a new address on a
// running link (eth_prepare_mac_addr_change). Cloud Hypervisor's virtio-net
// offers neither VIRTIO_NET_F_CTRL_MAC_ADDR nor VIRTIO_NET_F_STATUS (bits 23
// and 16 of /sys/class/net/eth0/device/features read 0 in a Platinum guest),
// so with VIRTIO_F_VERSION_1 the driver commits the address in the guest and
// the device is never told: the VMM takes no part in a MAC change, and no
// CH patch can make it cheaper. The down is what costs: dev_close drops the
// carrier (virtio-net's close), and addrconf's NETDEV_DOWN removes every IPv6
// address on the link, its link-local one included, and the routes through
// it. The up raises the carrier through link-watch, and the kernel adds the
// new link-local address only once that event is processed: up to 1 s later
// unless something asks (linkSync), then a workqueue hop. That is the wait
// netconfApply's settle exists for, and the late address a restored Chromium
// read as a network change (net::ERR_NETWORK_CHANGED, prod 2026-12-09).
//
// Live, the address changes in place: no carrier event, no NETDEV_DOWN, so
// IPv6 keeps its addresses, IPv4 its routes, and nothing appears later. The
// kernel's EUI-64 link-local address was derived from the MAC the link had
// when it came up, the template's, which every clone of it shares;
// linkLocalSwap puts the new MAC's in its place (NODAD, final at once) before
// IPv6 and IPv4, which is what a bounce did, sooner and without the wait. A
// link-local address of another form is left alone (stable-privacy derives
// from the device's permanent address, which a restamp does not change).
// IPv4 then goes on last, as netconfApply puts it: once the host sees it,
// nothing on the guest's links changes any more, so the ordering a restored
// Chromium needs holds with no settle at all.
//
// A driver that refuses the change on a running link (EBUSY: no
// IFF_LIVE_ADDR_CHANGE) is bounced and settled, as netconfApply does.
//
// One more wait keeps that order where listeners see it. The kernel announces
// a new IPv6 address (RTM_NEWADDR to RTNLGRP_IPV6_IFADDR, what Chromium's
// address tracker reads) from addrconf's DAD work, a workqueue item, even for
// a NODAD address: the RTM_NEWADDR request is acknowledged before the
// announcement goes out, and an IPv4 address added right after is announced
// first (a veth on 6.8.0-88: the new link-local's RTM_NEWADDR after the IPv4
// one). So the move subscribes to those announcements before its IPv6 steps
// and adds IPv4 only once every IPv6 address it added has been announced
// (ip6Notified), within ip6NotifyWait.

import (
	"encoding/binary"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"syscall"
	"time"
	"unsafe"
)

// ifSetMACLive sets iface's hardware address without taking the link down
// (SIOCSIFHWADDR on a running interface). EBUSY: the driver needs the link down.
func ifSetMACLive(name string, mac net.HardwareAddr) error {
	fd, err := syscall.Socket(syscall.AF_INET, syscall.SOCK_DGRAM, 0)
	if err != nil {
		return err
	}
	defer syscall.Close(fd)
	var hw [40]byte
	copy(hw[:16], name)
	binary.LittleEndian.PutUint16(hw[16:], 1) // ARPHRD_ETHER
	copy(hw[18:24], mac)
	if _, _, e := syscall.Syscall(syscall.SYS_IOCTL, uintptr(fd), syscall.SIOCSIFHWADDR, uintptr(unsafe.Pointer(&hw))); e != 0 {
		return e
	}
	return nil
}

// eui64LinkLocal is the link-local address the kernel derives from mac
// (addr_gen_mode eui64, the default): fe80::/64 with the MAC split by ff:fe
// and its universal/local bit flipped.
func eui64LinkLocal(mac net.HardwareAddr) netip.Addr {
	var a [16]byte
	a[0], a[1] = 0xfe, 0x80
	if len(mac) != 6 {
		return netip.Addr{}
	}
	a[8], a[9], a[10] = mac[0]^0x02, mac[1], mac[2]
	a[11], a[12] = 0xff, 0xfe
	a[13], a[14], a[15] = mac[3], mac[4], mac[5]
	return netip.AddrFrom16(a)
}

// linkLocalAddrs6 lists iface index's IPv6 link-local addresses, as the raw
// RTM_NEWADDR payloads (to echo back as a delete) and the addresses.
func linkLocalAddrs6(index int) ([][]byte, []netip.Addr, error) {
	tab, err := syscall.NetlinkRIB(syscall.RTM_GETADDR, syscall.AF_INET6)
	if err != nil {
		return nil, nil, err
	}
	msgs, err := syscall.ParseNetlinkMessage(tab)
	if err != nil {
		return nil, nil, err
	}
	var raws [][]byte
	var addrs []netip.Addr
	for _, m := range msgs {
		if m.Header.Type != syscall.RTM_NEWADDR || len(m.Data) < 8 {
			continue
		}
		if m.Data[0] != syscall.AF_INET6 || m.Data[3] != syscall.RT_SCOPE_LINK || binary.LittleEndian.Uint32(m.Data[4:8]) != uint32(index) {
			continue
		}
		attrs, err := syscall.ParseNetlinkRouteAttr(&m)
		if err != nil {
			continue
		}
		for _, a := range attrs {
			if a.Attr.Type == syscall.IFA_ADDRESS && len(a.Value) == 16 {
				addrs = append(addrs, netip.AddrFrom16([16]byte(a.Value)))
				raws = append(raws, m.Data)
				break
			}
		}
	}
	return raws, addrs, nil
}

// addLinkLocal6 adds addr/64 to iface index, NODAD: the MAC it is derived from is
// host-allocated and unique, so there is nothing to detect, and a tentative
// address would change its flags later, which is a network change of its own.
func addLinkLocal6(index int, addr netip.Addr) error {
	var b nlBuilder
	b.hdr(syscall.RTM_NEWADDR, syscall.NLM_F_REQUEST|syscall.NLM_F_ACK|syscall.NLM_F_CREATE|syscall.NLM_F_REPLACE)
	msg := ifaddrmsg(syscall.AF_INET6, 64, syscall.RT_SCOPE_LINK, uint32(index))
	msg[2] = ifaFNodad
	b.raw(msg)
	a := addr.As16()
	b.attr(syscall.IFA_LOCAL, a[:])
	b.attr(syscall.IFA_ADDRESS, a[:])
	return nlTalk(b.finish())
}

// linkLocalSwap replaces iface's EUI-64 link-local address of oldMAC with
// newMAC's: the new one first, so the link always has one. It answers what it
// found: "swapped", "absent" (no link-local address: IPv6 off on the link, or
// a kernel without it), or "other" (a link-local address of another form,
// left alone).
func linkLocalSwap(index int, oldMAC, newMAC net.HardwareAddr) (string, error) {
	raws, addrs, err := nlLinkLocalAddrs(index)
	if err != nil {
		return "", fmt.Errorf("list link-local: %w", err)
	}
	if len(addrs) == 0 {
		return "absent", nil
	}
	oldLL, newLL := eui64LinkLocal(oldMAC), eui64LinkLocal(newMAC)
	at := -1
	for i, a := range addrs {
		if a == newLL {
			return "swapped", nil // a repeated request: already in place
		}
		if a == oldLL {
			at = i
		}
	}
	if at < 0 {
		return "other", nil
	}
	if err := nlAddLinkLocal(index, newLL); err != nil {
		return "", fmt.Errorf("add %s: %w", newLL, err)
	}
	if err := nlDelAddrRaw(raws[at]); err != nil {
		return "", fmt.Errorf("del %s: %w", oldLL, err)
	}
	return "swapped", nil
}

// The live move's own kernel operations, as variables so a test can record
// their order (netconfApply's are in netconf.go).
var (
	nlIP6Watch       = openIP6Watch
	nlAllAddrs6      = allAddrs6
	ip6NotifyWait    = 500 * time.Millisecond
	nlSetMACLive     = ifSetMACLive
	nlLinkLocalAddrs = linkLocalAddrs6
	nlAddLinkLocal   = addLinkLocal6
	nlDelAddrRaw     = delAddrRaw
	nlSendGARP       = sendGARP
	moveClock        = time.Now
	errNeedsLinkDown = syscall.EBUSY
)

// moveReport is what a live move did, read back where it matters. It is the
// first reply's account of the guest's network, which the host logs and
// trusts in place of its old settle wait.
type moveReport struct {
	MAC string `json:"mac,omitempty"` // eth0's address after the move, read back from the kernel
	// IP6Notified: every IPv6 address the move added was announced to
	// netlink listeners before IPv4 went on (false: the wait ran out).
	IP6Notified bool             `json:"ip6_notified"`
	Live        bool             `json:"live"`                 // the MAC changed on the running link
	Bounced     bool             `json:"bounced"`              // the link went down and up (EBUSY)
	Settled     bool             `json:"settled"`              // no bounce, or a bounced link that settled before IPv4
	LinkLocal   string           `json:"link_local,omitempty"` // linkLocalSwap's answer, or "bounced"
	GARP        bool             `json:"garp"`                 // the announcement for the new address went out
	Error       string           `json:"error,omitempty"`      // the move failed; the host moves the guest the old way
	StepsUs     map[string]int64 `json:"steps_us,omitempty"`   // each step's time: mac ll v4flush up settle ip6 v4 route garp
	TookUs      int64            `json:"took_us"`
}

// netconfApplyLive is netconfApply without the link bounce: the MAC set on the
// running link, the EUI-64 link-local address swapped to the new MAC's, the
// old IPv4 addresses flushed, IPv6 (beforeIPv4), then the IPv4 address and the
// default route, then a gratuitous ARP for it. Idempotent like netconfApply. A
// driver that cannot change the MAC live is bounced and settled instead
// (rep.Bounced), and then the order is netconfApply's.
func netconfApplyLive(iface, ipStr string, prefix int, gwStr, macStr string, beforeIPv4 func()) (rep moveReport, err error) {
	t0 := moveClock()
	rep.StepsUs = map[string]int64{}
	last := t0
	step := func(name string) {
		now := moveClock()
		rep.StepsUs[name] += now.Sub(last).Microseconds()
		last = now
	}
	defer func() {
		rep.TookUs = moveClock().Sub(t0).Microseconds()
		if err != nil {
			rep.Error = err.Error()
		}
	}()
	ifi, err := nlInterfaceByName(iface)
	if err != nil {
		return rep, fmt.Errorf("iface %s: %w", iface, err)
	}
	ip := net.ParseIP(ipStr)
	if ip == nil || ip.To4() == nil {
		return rep, fmt.Errorf("bad ip %q", ipStr)
	}
	var gw net.IP
	if gwStr != "" {
		if gw = net.ParseIP(gwStr); gw == nil || gw.To4() == nil {
			return rep, fmt.Errorf("bad gw %q", gwStr)
		}
	}
	want := netip.PrefixFrom(netip.AddrFrom4([4]byte(ip.To4())), prefix)
	rep.MAC = ifi.HardwareAddr.String()
	// Subscribed before any IPv6 change, so no announcement is missed.
	a6 := startIP6Announce(ifi.Index)
	defer a6.close()
	if macStr != "" {
		mac, merr := net.ParseMAC(macStr)
		if merr != nil {
			return rep, fmt.Errorf("bad mac %q: %w", macStr, merr)
		}
		if ifi.HardwareAddr.String() != mac.String() {
			old := ifi.HardwareAddr
			switch e := nlSetMACLive(iface, mac); {
			case e == nil:
				rep.Live = true
				step("mac")
				ll, lerr := linkLocalSwap(ifi.Index, old, mac)
				if lerr != nil {
					return rep, fmt.Errorf("link-local: %w", lerr)
				}
				rep.LinkLocal = ll
				step("ll")
			case errors.Is(e, errNeedsLinkDown):
				// This driver changes its address only while down: the bounce,
				// and its settle before anything else is added.
				dadOff(iface)
				if err := nlSetMAC(iface, mac); err != nil {
					return rep, fmt.Errorf("set mac: %w", err)
				}
				rep.Bounced, rep.LinkLocal = true, "bounced"
				step("mac")
			default:
				return rep, fmt.Errorf("set mac: %w", e)
			}
		} else {
			rep.LinkLocal = "kept"
		}
		rep.MAC = mac.String()
	}
	have, err := nlIPv4Prefixes(ifi)
	if err != nil {
		return rep, fmt.Errorf("list: %w", err)
	}
	keep := len(have) == 1 && have[0] == want
	if !keep {
		if err := nlAddrFlush(ifi.Index); err != nil {
			return rep, fmt.Errorf("flush: %w", err)
		}
	}
	step("v4flush")
	// Up, as netconfApply: a no-op on a running link, and what brings back a
	// bounced one (and lo, harmless).
	_ = nlIfUp("lo")
	if err := nlIfUp(iface); err != nil {
		return rep, fmt.Errorf("link up: %w", err)
	}
	step("up")
	rep.Settled = true
	if rep.Bounced {
		// A link that did not settle in time is reported so: the host then
		// settles the old way, after its verify.
		rep.Settled = nlLinkSettle(iface)
		step("settle")
	}
	if beforeIPv4 != nil {
		beforeIPv4()
	}
	rep.IP6Notified = a6.wait()
	step("ip6")
	if !keep {
		if err := nlAddrAdd(ifi.Index, ip, prefix); err != nil {
			return rep, fmt.Errorf("addr add: %w", err)
		}
	}
	step("v4")
	if gw != nil {
		if err := nlRouteDefault(ifi.Index, gw); err != nil {
			return rep, fmt.Errorf("route: %w", err)
		}
	}
	step("route")
	// What the kernel now has, not what was asked for.
	if now, err := nlInterfaceByName(iface); err == nil {
		rep.MAC = now.HardwareAddr.String()
	}
	// The announcement the host's verify listens for on the clone's TAP. Best
	// effort: without it the host asks for the address itself.
	if hw, perr := net.ParseMAC(rep.MAC); perr == nil {
		rep.GARP = nlSendGARP(ifi.Index, ip, hw) == nil
	}
	step("garp")
	return rep, nil
}

// garpFrame is a broadcast ARP announcement of ip from mac (RFC 5227: a
// request whose sender and target address are both ip), as the kernel's own
// gratuitous ARP is.
func garpFrame(ip net.IP, mac net.HardwareAddr) []byte {
	f := make([]byte, 42)
	for i := 0; i < 6; i++ {
		f[i] = 0xff
	}
	copy(f[6:12], mac)
	binary.BigEndian.PutUint16(f[12:14], syscall.ETH_P_ARP)
	binary.BigEndian.PutUint16(f[14:16], 1)      // hardware: Ethernet
	binary.BigEndian.PutUint16(f[16:18], 0x0800) // protocol: IPv4
	f[18], f[19] = 6, 4
	binary.BigEndian.PutUint16(f[20:22], 1) // request
	copy(f[22:28], mac)
	copy(f[28:32], ip.To4())
	copy(f[38:42], ip.To4()) // the target hardware address stays zero
	return f
}

// sendGARP writes garpFrame to interface index over a packet socket. The
// socket's close waits for an RCU grace period (packet_release ->
// synchronize_net), so it closes behind the caller.
func sendGARP(index int, ip net.IP, mac net.HardwareAddr) error {
	if ip.To4() == nil || len(mac) != 6 {
		return fmt.Errorf("not an IPv4/Ethernet pair: %v %v", ip, mac)
	}
	fd, err := syscall.Socket(syscall.AF_PACKET, syscall.SOCK_RAW|syscall.SOCK_CLOEXEC, 0)
	if err != nil {
		return err
	}
	defer func() { go syscall.Close(fd) }()
	to := &syscall.SockaddrLinklayer{Ifindex: index, Protocol: htons(syscall.ETH_P_ARP), Halen: 6}
	for i := 0; i < 6; i++ {
		to.Addr[i] = 0xff
	}
	return syscall.Sendto(fd, garpFrame(ip, mac), 0, to)
}

func htons(v uint16) uint16 { return v<<8 | v>>8 }

// newAddrs is what after holds that before did not.
func newAddrs(before, after []netip.Addr) []netip.Addr {
	var out []netip.Addr
	for _, a := range after {
		seen := false
		for _, b := range before {
			if a == b {
				seen = true
				break
			}
		}
		if !seen {
			out = append(out, a)
		}
	}
	return out
}

// allAddrs6 lists iface index's IPv6 addresses, every scope.
func allAddrs6(index int) ([][]byte, []netip.Addr, error) {
	tab, err := syscall.NetlinkRIB(syscall.RTM_GETADDR, syscall.AF_INET6)
	if err != nil {
		return nil, nil, err
	}
	msgs, err := syscall.ParseNetlinkMessage(tab)
	if err != nil {
		return nil, nil, err
	}
	var raws [][]byte
	var addrs []netip.Addr
	for _, m := range msgs {
		if a, ok := addr6Of(m, index); ok {
			addrs = append(addrs, a)
			raws = append(raws, m.Data)
		}
	}
	return raws, addrs, nil
}

// addr6Of is an RTM_NEWADDR message's IPv6 address on interface index.
func addr6Of(m syscall.NetlinkMessage, index int) (netip.Addr, bool) {
	if m.Header.Type != syscall.RTM_NEWADDR || len(m.Data) < 8 || m.Data[0] != syscall.AF_INET6 ||
		binary.LittleEndian.Uint32(m.Data[4:8]) != uint32(index) {
		return netip.Addr{}, false
	}
	attrs, err := syscall.ParseNetlinkRouteAttr(&m)
	if err != nil {
		return netip.Addr{}, false
	}
	for _, a := range attrs {
		if a.Attr.Type == syscall.IFA_ADDRESS && len(a.Value) == 16 {
			return netip.AddrFrom16([16]byte(a.Value)), true
		}
	}
	return netip.Addr{}, false
}

// ip6Watch is a netlink socket subscribed to the kernel's IPv6 address
// announcements (RTNLGRP_IPV6_IFADDR), the ones an address tracker reads.
type ip6Watch interface {
	waitAnnounced(index int, addrs []netip.Addr, within time.Duration) bool
	close()
}

type nlIP6Sock struct{ fd int }

const rtmgrpIPv6IfAddr = 0x100 // RTMGRP_IPV6_IFADDR

func openIP6Watch() (ip6Watch, error) {
	fd, err := syscall.Socket(syscall.AF_NETLINK, syscall.SOCK_RAW|syscall.SOCK_CLOEXEC, syscall.NETLINK_ROUTE)
	if err != nil {
		return nil, err
	}
	if err := syscall.Bind(fd, &syscall.SockaddrNetlink{Family: syscall.AF_NETLINK, Groups: rtmgrpIPv6IfAddr}); err != nil {
		syscall.Close(fd)
		return nil, err
	}
	return &nlIP6Sock{fd: fd}, nil
}

func (s *nlIP6Sock) close() { syscall.Close(s.fd) }

// waitAnnounced reads announcements until every one of addrs on index has
// been announced, or within passes.
func (s *nlIP6Sock) waitAnnounced(index int, addrs []netip.Addr, within time.Duration) bool {
	left := append([]netip.Addr(nil), addrs...)
	end := time.Now().Add(within)
	buf := make([]byte, 16384)
	for len(left) > 0 {
		d := time.Until(end)
		if d <= 0 {
			return false
		}
		tv := syscall.NsecToTimeval(d.Nanoseconds())
		_ = syscall.SetsockoptTimeval(s.fd, syscall.SOL_SOCKET, syscall.SO_RCVTIMEO, &tv)
		n, _, err := syscall.Recvfrom(s.fd, buf, 0)
		if err != nil {
			if err == syscall.EINTR {
				continue
			}
			return false
		}
		msgs, err := syscall.ParseNetlinkMessage(buf[:n])
		if err != nil {
			continue
		}
		for _, m := range msgs {
			a, ok := addr6Of(m, index)
			if !ok {
				continue
			}
			for i, x := range left {
				if x == a {
					left = append(left[:i], left[i+1:]...)
					break
				}
			}
		}
	}
	return true
}

// ip6Announce waits, before an IPv4 address goes on, until every IPv6 address
// added since it started has been announced to netlink listeners (the file
// comment). Opened before the IPv6 changes; wait after them.
type ip6Announce struct {
	index  int
	w      ip6Watch
	before []netip.Addr
	err    error // the subscription or the first listing failed
}

func startIP6Announce(index int) *ip6Announce {
	a := &ip6Announce{index: index}
	if a.w, a.err = nlIP6Watch(); a.err != nil {
		return a
	}
	_, a.before, a.err = nlAllAddrs6(index)
	return a
}

// wait reports whether every IPv6 address added since start was announced
// within ip6NotifyWait. When it cannot tell (no subscription, a listing that
// failed, or the socket overran), it waits the whole window and reports
// false: IPv4 then goes on as late as the wait allows, and the host takes the
// move as incomplete and settles it the old way.
func (a *ip6Announce) wait() bool {
	end := time.Now().Add(ip6NotifyWait)
	if a.err == nil {
		_, after, err := nlAllAddrs6(a.index)
		if err == nil {
			added := newAddrs(a.before, after)
			if len(added) == 0 || a.w.waitAnnounced(a.index, added, ip6NotifyWait) {
				return true
			}
		}
	}
	if d := time.Until(end); d > 0 {
		moveSleep(d)
	}
	return false
}

func (a *ip6Announce) close() {
	if a.w != nil {
		a.w.close()
	}
}

// moveSleep is time.Sleep; a test replaces it.
var moveSleep = time.Sleep
