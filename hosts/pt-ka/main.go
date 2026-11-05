// pt-ka — in-guest virtio-net RX keepalive.
//
// Static Go port of the python raw-ICMP pinger that startGuestNetKeepalive
// (host-agent snapshot.go) injects after every memory restore. CH v52's
// virtio-net intermittently misses the RX interrupt after a snapshot restore;
// inbound transfers freeze until some RX event forces a NAPI poll. ~50 echo
// requests/s to the gateway makes the REPLIES that RX event. See the long
// comment on startGuestNetKeepalive for the full investigation.
//
// Why a binary when the python one is proven: python3 isn't in most slim
// images (debian:12-slim, alpine, distroless+shell), and capture=stateful is
// default-on for arbitrary user templates — their warm forks ran UNPROTECTED.
// This is baked into every template by template-from-docker.sh next to
// invm-agent; the host prefers it and falls back to python3 for templates
// built before it shipped.
//
// Build: CGO_ENABLED=0 go build -ldflags='-s -w' (must be static — the guest
// may have no libc).
package main

import (
	"encoding/binary"
	"os"
	"syscall"
	"time"
)

func checksum(b []byte) uint16 {
	var s uint32
	for i := 0; i+1 < len(b); i += 2 {
		s += uint32(b[i])<<8 | uint32(b[i+1])
	}
	if len(b)%2 == 1 {
		s += uint32(b[len(b)-1]) << 8
	}
	s = (s >> 16) + (s & 0xffff)
	s += s >> 16
	return ^uint16(s)
}

func main() {
	gw := "10.42.0.1"
	if len(os.Args) > 1 {
		gw = os.Args[1]
	}
	var addr [4]byte
	copy(addr[:], parseIPv4(gw))
	lockMemory()

	fd, err := syscall.Socket(syscall.AF_INET, syscall.SOCK_RAW, syscall.IPPROTO_ICMP)
	if err != nil {
		os.Exit(1) // no raw-socket privilege — nothing we can do, exit quietly
	}
	// Tiny recv timeout: we only drain replies to keep the socket buffer
	// empty; the RX interrupt they caused is the actual point.
	tv := syscall.Timeval{Sec: 0, Usec: 10000}
	_ = syscall.SetsockoptTimeval(fd, syscall.SOL_SOCKET, syscall.SO_RCVTIMEO, &tv)

	sa := &syscall.SockaddrInet4{Addr: addr}
	pid := uint16(os.Getpid() & 0xffff)
	buf := make([]byte, 256)
	pkt := make([]byte, 12)
	var seq uint16
	for {
		seq++
		pkt[0] = 8 // echo request
		pkt[1] = 0
		pkt[2], pkt[3] = 0, 0
		binary.BigEndian.PutUint16(pkt[4:], pid)
		binary.BigEndian.PutUint16(pkt[6:], seq)
		copy(pkt[8:], "pt")
		c := checksum(pkt)
		binary.BigEndian.PutUint16(pkt[2:], c)
		_ = syscall.Sendto(fd, pkt, 0, sa)
		_, _, _ = syscall.Recvfrom(fd, buf, 0)
		time.Sleep(20 * time.Millisecond)
	}
}

func parseIPv4(s string) []byte {
	out := make([]byte, 0, 4)
	n := 0
	for i := 0; i <= len(s); i++ {
		if i == len(s) || s[i] == '.' {
			out = append(out, byte(n))
			n = 0
			continue
		}
		if s[i] >= '0' && s[i] <= '9' {
			n = n*10 + int(s[i]-'0')
		}
	}
	if len(out) != 4 {
		return []byte{10, 42, 0, 1}
	}
	return out
}
