package wire

import (
	"crypto/tls"
	"hash/fnv"
	"net"
	"strings"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/sfstls"
)

// Addrs splits a comma list of metad addresses ("a:7600,b:7600").
func Addrs(s string) []string {
	var out []string
	for _, a := range strings.Split(s, ",") {
		if a = strings.TrimSpace(a); a != "" {
			out = append(out, a)
		}
	}
	return out
}

// StartIndex spreads clients over the address list by a stable hash of their id.
func StartIndex(id string, n int) int {
	if n <= 1 {
		return 0
	}
	h := fnv.New32a()
	h.Write([]byte(id))
	return int(h.Sum32() % uint32(n))
}

// DialTuned dials addr and makes a dead peer (machine gone, no RST) visible
// within a few seconds: keepalive probes when idle, TCP_USER_TIMEOUT when
// data is unacknowledged (Linux; no-op elsewhere).
func DialTuned(addr string, timeout time.Duration) (net.Conn, error) {
	nc, err := net.DialTimeout("tcp", addr, timeout)
	if err != nil {
		return nil, err
	}
	if tc, ok := nc.(*net.TCPConn); ok {
		tc.SetNoDelay(true)
		tc.SetKeepAlive(true)
		tc.SetKeepAlivePeriod(2 * time.Second)
		setUserTimeout(tc, 6*time.Second)
	}
	return nc, nil
}

// Dial is DialTuned, then with tc (a pinned client config, sfstls) a TLS
// handshake within timeout before anything else is written: a metad that
// does not prove a pinned certificate gets no byte in clear. nil tc dials
// plaintext, as DialTuned.
func Dial(addr string, timeout time.Duration, tc *tls.Config) (net.Conn, error) {
	nc, err := DialTuned(addr, timeout)
	if err != nil || tc == nil {
		return nc, err
	}
	return sfstls.Client(nc, tc, timeout)
}
