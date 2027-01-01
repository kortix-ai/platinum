package metad

import (
	"fmt"
	"log"
	"net"
	"net/netip"
	"strings"
)

// DefaultAllow: loopback and private networks only (RFC 1918, CGNAT /
// tailnet, IPv6 ULA). Hosts reach metad over the private network; it is
// never exposed publicly.
//
// The source list is defence in depth. Access to a volume is the control
// plane's credential (access.go): with the shared secret set, a presented
// credential is always checked, and the entry "cred" in the list (e.g.
// "cred,10.0.0.0/8") also refuses a hello that carries none, and a file API
// call with only the bearer token.
const DefaultAllow = "127.0.0.1/32,::1/128,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,100.64.0.0/10,fc00::/7"

// allowCred is the -allow entry that requires a credential.
const allowCred = "cred"

// allowChunkCred is the -allow entry that requires one on the chunk HTTP
// port too (access.go chunkAccess): added once every client sends it.
const allowChunkCred = "chunkcred"

// AllowRequiresCred: the allow list carries "cred".
func AllowRequiresCred(s string) bool { return allowHas(s, allowCred) }

// AllowRequiresChunkCred: the allow list carries "chunkcred".
func AllowRequiresChunkCred(s string) bool { return allowHas(s, allowChunkCred) }

func allowHas(s, entry string) bool {
	for _, f := range strings.Split(s, ",") {
		if strings.TrimSpace(f) == entry {
			return true
		}
	}
	return false
}

// ParseAllow parses a comma-separated CIDR (or bare IP) list. "" or "any" =
// allow all sources ("cred" and "chunkcred" are not sources and are skipped).
func ParseAllow(s string) ([]netip.Prefix, error) {
	s = strings.TrimSpace(s)
	if s == "" || s == "any" {
		return nil, nil
	}
	var out []netip.Prefix
	for _, f := range strings.Split(s, ",") {
		f = strings.TrimSpace(f)
		if f == "" || f == allowCred || f == allowChunkCred || f == "any" {
			continue
		}
		if !strings.Contains(f, "/") {
			a, err := netip.ParseAddr(f)
			if err != nil {
				return nil, fmt.Errorf("allow %q: %w", f, err)
			}
			out = append(out, netip.PrefixFrom(a, a.BitLen()))
			continue
		}
		p, err := netip.ParsePrefix(f)
		if err != nil {
			return nil, fmt.Errorf("allow %q: %w", f, err)
		}
		out = append(out, p.Masked())
	}
	return out, nil
}

// allowListener closes (and logs) accepted connections whose source is not allowed.
type allowListener struct {
	net.Listener
	allow []netip.Prefix
	name  string
}

func allowed(allow []netip.Prefix, addr net.Addr) bool {
	if len(allow) == 0 {
		return true
	}
	ap, err := netip.ParseAddrPort(addr.String())
	if err != nil {
		return false
	}
	a := ap.Addr().Unmap()
	for _, p := range allow {
		if p.Contains(a) {
			return true
		}
	}
	return false
}

func (l *allowListener) Accept() (net.Conn, error) {
	for {
		c, err := l.Listener.Accept()
		if err != nil {
			return nil, err
		}
		if allowed(l.allow, c.RemoteAddr()) {
			return c, nil
		}
		log.Printf("metad %s rejected_source remote=%s", l.name, c.RemoteAddr())
		c.Close()
	}
}

// WrapAllow filters a listener by source address (nil allow = no filtering).
func WrapAllow(ln net.Listener, allow []netip.Prefix, name string) net.Listener {
	if len(allow) == 0 {
		return ln
	}
	return &allowListener{Listener: ln, allow: allow, name: name}
}
