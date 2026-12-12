package main

// The hostname allow-list through the real proxy entry points (handleTLS,
// pumpHTTP), for every connection the prod docs verification of 2026-11-16
// made. That verification reported three policies refusing names they allow:
//
//  1. allow_out ["s3.amazonaws.com"]: https://s3.amazonaws.com/ failed 3 of 3.
//  2. allow_out ["*.githubusercontent.com"]: raw. and avatars. refused,
//     objects. worked.
//  3. allow_out ["8.8.8.8"] next to hostname rules: refused 2 of 5.
//
// The probes followed redirects. 1 and 2 are the redirect hop, not the named
// host: s3.amazonaws.com/ answers 307 to aws.amazon.com, raw. and avatars.
// answer 301/302 to github.com, and neither target is on the list (objects.
// answers 404 without a redirect). A live re-run on one sandbox showed the first
// hop admitted every time and the redirect target refused every time. The
// first two tests below pin that, off-network: the allowed name is spliced and
// dialed BY NAME whatever CDN address the guest picked, and a different name on
// the same address is refused.
//
// 3 is the redirect too (https://8.8.8.8/ answers 302 to dns.google), and the
// coin flip is dns.google's two A records, 8.8.8.8 and 8.8.4.4, in rotating
// order: the guest dialed whichever its resolver put first, and only 8.8.8.8 is
// allowed. That one the proxy now fixes (decideConn), and the rest of the tests
// fail without it. Plain HTTP to an allowed address BY IP was a separate refusal
// found on the way: a 400 "missing Host header" whatever the policy said.

import (
	"bufio"
	"crypto/tls"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/egresspolicy"
)

// allowlistPolicy is the shape the control plane sends for the evidence
// policies combined: one address allow, the hostname rules, the documented
// catch-all deny and the two resolvers.
func allowlistPolicy(t *testing.T) *egresspolicy.Policy {
	t.Helper()
	pol, err := egresspolicy.Parse(egresspolicy.Wire{
		V: 2, Proxy: true,
		Allow:    []string{"8.8.8.8/32"},
		Deny:     []string{egresspolicy.AllTraffic},
		Domains:  []string{"s3.amazonaws.com", "*.githubusercontent.com"},
		AllowDNS: []string{"1.1.1.1/32", "8.8.8.8/32"},
	})
	if err != nil {
		t.Fatalf("parse policy: %v", err)
	}
	return pol
}

// dialRecord is one call the proxy made to its upstream dialer.
type dialRecord struct {
	v    egresspolicy.Verdict
	host string
	dst  netip.AddrPort
}

// stubUpstream points every proxy dial at addr and records what was asked for.
// The resolver is stubbed too: answers maps a name to what the HOST's resolver
// returns, and lookups counts every lookup the proxy made.
type stubUpstream struct {
	mu      sync.Mutex
	dials   []dialRecord
	lookups []string
}

func (s *stubUpstream) recorded() ([]dialRecord, []string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]dialRecord(nil), s.dials...), append([]string(nil), s.lookups...)
}

func installStubUpstream(t *testing.T, addr string, answers map[string][]netip.Addr) *stubUpstream {
	t.Helper()
	s := &stubUpstream{}
	prevDial, prevLookup, prevReorig := dialUpstreamFn, lookupUpstreamIPsFn, reoriginateTLSFn
	dialUpstreamFn = func(v egresspolicy.Verdict, host string, dst netip.AddrPort, _ int) (net.Conn, error) {
		s.mu.Lock()
		s.dials = append(s.dials, dialRecord{v, host, dst})
		s.mu.Unlock()
		return net.Dial("tcp", addr)
	}
	lookupUpstreamIPsFn = func(host string) ([]netip.Addr, error) {
		s.mu.Lock()
		s.lookups = append(s.lookups, host)
		s.mu.Unlock()
		if a, ok := answers[host]; ok {
			return a, nil
		}
		return nil, fmt.Errorf("no such host %s", host)
	}
	reoriginateTLSFn = func(nc net.Conn, _ string) (net.Conn, error) { return nc, nil }
	t.Cleanup(func() { dialUpstreamFn, lookupUpstreamIPsFn, reoriginateTLSFn = prevDial, prevLookup, prevReorig })
	return s
}

// guestTLS runs handleTLS for one guest connection to dst claiming sni, and
// reports whether the guest completed a handshake with the ORIGIN (a spliced
// connection), plus the origin's reply to one write.
func guestTLS(t *testing.T, ent *proxyEntry, sni string, dst netip.AddrPort) (spliced bool, reply string) {
	t.Helper()
	guestSide, proxySide := net.Pipe()
	done := make(chan struct{})
	go func() {
		defer close(done)
		handleTLS(proxySide, ent, dst)
		// handleProxyConn owns the close in production.
		_ = proxySide.Close()
	}()
	tc := tls.Client(guestSide, &tls.Config{ServerName: sni, InsecureSkipVerify: true, MinVersion: tls.VersionTLS12})
	_ = tc.SetDeadline(time.Now().Add(10 * time.Second))
	if err := tc.Handshake(); err == nil {
		if got := tc.ConnectionState().PeerCertificates[0].Subject.CommonName; got != spliceOriginCN {
			t.Fatalf("%s: guest was served CN %q, want the origin's %q", sni, got, spliceOriginCN)
		}
		spliced = true
		if _, err := io.WriteString(tc, "ping"); err == nil {
			buf := make([]byte, 64)
			n, _ := tc.Read(buf)
			reply = string(buf[:n])
		}
	}
	_ = tc.Close()
	_ = guestSide.Close()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatalf("%s: handleTLS did not return", sni)
	}
	return spliced, reply
}

// TestEvidenceAllowedNameIsDialedByNameWhateverAddressTheGuestPicked is items
// 1 and 2: the named host is admitted from its server name and dialed by NAME,
// so neither a CDN address shared with other names, a CNAME chain behind the
// name, nor a rotating A record the guest cached can turn it away.
func TestEvidenceAllowedNameIsDialedByNameWhateverAddressTheGuestPicked(t *testing.T) {
	ent := secEntry(t, "sbx_allowlist_names", "10.42.9.201", allowlistPolicy(t))
	origin := newTLSSpliceOrigin(t, ent.ca, "origin")
	up := installStubUpstream(t, origin.addr, nil)

	for _, tc := range []struct{ sni, dst string }{
		{"s3.amazonaws.com", "16.182.73.0"},
		{"s3.amazonaws.com", "52.216.8.1"}, // a stale answer from a 2 s TTL
		{"raw.githubusercontent.com", "185.199.108.133"},
		{"avatars.githubusercontent.com", "185.199.109.133"},
		{"objects.githubusercontent.com", "185.199.108.133"},
	} {
		dst := netip.AddrPortFrom(netip.MustParseAddr(tc.dst), 443)
		spliced, reply := guestTLS(t, ent, tc.sni, dst)
		if !spliced || reply != "origin" {
			t.Fatalf("%s at %s: spliced=%v reply=%q, want the origin", tc.sni, tc.dst, spliced, reply)
		}
		dials, _ := up.recorded()
		last := dials[len(dials)-1]
		if last.v != egresspolicy.VerdictAllowByDomain || last.host != tc.sni {
			t.Fatalf("%s at %s: dialed (%v, %q), want by name (%v, %q): the guest's address must not be trusted",
				tc.sni, tc.dst, last.v, last.host, egresspolicy.VerdictAllowByDomain, tc.sni)
		}
	}
	if _, lookups := up.recorded(); len(lookups) != 0 {
		t.Fatalf("admitted names cost %d decide-time lookups (%v), want 0", len(lookups), lookups)
	}
}

// TestEvidenceRedirectTargetsAreRefused is why items 1 and 2 failed: the
// redirect sends the client to a name the policy does not list. github.com
// shares no rule with *.githubusercontent.com even on the same CDN address.
func TestEvidenceRedirectTargetsAreRefused(t *testing.T) {
	ent := secEntry(t, "sbx_allowlist_redirects", "10.42.9.202", allowlistPolicy(t))
	origin := newTLSSpliceOrigin(t, ent.ca, "must-not-arrive")
	// The resolver knows these names but none resolves to 8.8.8.8, so the
	// address allow cannot rescue them either.
	up := installStubUpstream(t, origin.addr, map[string][]netip.Addr{
		"github.com":     {netip.MustParseAddr("140.82.121.4")},
		"aws.amazon.com": {netip.MustParseAddr("18.239.36.84")},
	})
	for _, tc := range []struct{ sni, dst string }{
		{"aws.amazon.com", "18.239.36.84"},  // s3.amazonaws.com/ → 307
		{"github.com", "140.82.121.4"},      // raw./avatars. → 301/302
		{"github.com", "185.199.108.133"},   // the allowed names' own CDN address
		{"evil.example", "185.199.108.133"}, // unknown to the resolver
	} {
		dst := netip.AddrPortFrom(netip.MustParseAddr(tc.dst), 443)
		if spliced, _ := guestTLS(t, ent, tc.sni, dst); spliced {
			t.Fatalf("%s at %s was spliced; the policy lists no rule for it", tc.sni, tc.dst)
		}
	}
	if dials, _ := up.recorded(); len(dials) != 0 {
		t.Fatalf("refused names reached the dialer: %+v", dials)
	}
}

// rescuePolicy is default-open with an address allow next to a narrower
// explicit deny, and a transform rule so the proxy is armed. Under
// default-deny the rescue below does not run at all: the guest's DNS answers
// only allow-listed names, so a host lookup of a refused name would be a DNS
// channel (TestDefaultDenyNeverResolvesARefusedName).
func rescuePolicy(t *testing.T) *egresspolicy.Policy {
	t.Helper()
	pol, err := egresspolicy.Parse(egresspolicy.Wire{V: 2, Proxy: true,
		Allow: []string{"8.8.8.8/32"}, Deny: []string{"8.8.4.4/32"},
		Rules: []egresspolicy.Rule{{Host: "api.example.com", Headers: map[string]string{"X-Tenant": "acme"}}}})
	if err != nil {
		t.Fatal(err)
	}
	return pol
}

// TestDefaultDenyNeverResolvesARefusedName: under default-deny, a refused
// server name is not looked up on the host, even when the policy has an
// address allow its name might resolve to. The guest reaches 8.8.8.8 by
// address; claiming a name buys it no lookup it could encode data in.
func TestDefaultDenyNeverResolvesARefusedName(t *testing.T) {
	ent := secEntry(t, "sbx_allowlist_norescue", "10.42.9.212", allowlistPolicy(t))
	origin := newTLSSpliceOrigin(t, ent.ca, "must-not-arrive")
	up := installStubUpstream(t, origin.addr, map[string][]netip.Addr{"dns.google": {netip.MustParseAddr("8.8.8.8")}})
	if spliced, _ := guestTLS(t, ent, "dns.google", netip.MustParseAddrPort("8.8.4.4:443")); spliced {
		t.Fatal("a refused name was admitted through a host-side lookup under default-deny")
	}
	if dials, lookups := up.recorded(); len(dials)+len(lookups) != 0 {
		t.Fatalf("default-deny resolved or dialed a refused name: dials=%v lookups=%v", dials, lookups)
	}
}

// TestNamedTLSIsDialedAtAnAllowedAddressItsNameResolvesTo is item 3. Without
// decideConn, a guest whose resolver ranked 8.8.4.4 first was refused for a
// name whose other address is allowed.
func TestNamedTLSIsDialedAtAnAllowedAddressItsNameResolvesTo(t *testing.T) {
	ent := secEntry(t, "sbx_allowlist_rescue", "10.42.9.203", rescuePolicy(t))
	origin := newTLSSpliceOrigin(t, ent.ca, "dns.google")
	for _, answer := range [][]netip.Addr{
		{netip.MustParseAddr("8.8.4.4"), netip.MustParseAddr("8.8.8.8")},
		{netip.MustParseAddr("8.8.8.8"), netip.MustParseAddr("8.8.4.4")},
	} {
		up := installStubUpstream(t, origin.addr, map[string][]netip.Addr{"dns.google": answer})
		guestPick := netip.AddrPortFrom(netip.MustParseAddr("8.8.4.4"), 443)
		spliced, reply := guestTLS(t, ent, "dns.google", guestPick)
		if !spliced || reply != "dns.google" {
			t.Fatalf("answer %v: dns.google dialed at 8.8.4.4 was refused (spliced=%v reply=%q), "+
				"but the name also resolves to the allowed 8.8.8.8", answer, spliced, reply)
		}
		dials, lookups := up.recorded()
		want := dialRecord{egresspolicy.VerdictAllowByCIDR, "dns.google", netip.MustParseAddrPort("8.8.8.8:443")}
		if len(dials) != 1 || dials[0] != want {
			t.Fatalf("answer %v: dials = %+v, want exactly %+v", answer, dials, want)
		}
		if len(lookups) != 1 || lookups[0] != "dns.google" {
			t.Fatalf("answer %v: lookups = %v, want one for dns.google", answer, lookups)
		}
	}
}

// TestRescueNeverReachesAnAddressThePolicyDoesNotAllow is the boundary of the
// fix: only an address an explicit allow covers is ever dialed, and a policy
// without one never pays for the lookup.
func TestRescueNeverReachesAnAddressThePolicyDoesNotAllow(t *testing.T) {
	ent := secEntry(t, "sbx_allowlist_bound", "10.42.9.204", allowlistPolicy(t))
	origin := newTLSSpliceOrigin(t, ent.ca, "must-not-arrive")
	up := installStubUpstream(t, origin.addr, map[string][]netip.Addr{
		// Resolves only to unlisted addresses.
		"one.one.one.one": {netip.MustParseAddr("1.1.1.1"), netip.MustParseAddr("1.0.0.1")},
		// A guest-chosen name pointed at host-only space: FilterDialable drops
		// both before the allow is consulted, so nothing is dialed.
		"rebind.example": {netip.MustParseAddr("127.0.0.1"), netip.MustParseAddr("169.254.169.254")},
	})
	for _, sni := range []string{"one.one.one.one", "rebind.example"} {
		dst := netip.AddrPortFrom(netip.MustParseAddr("1.1.1.1"), 443)
		if spliced, _ := guestTLS(t, ent, sni, dst); spliced {
			t.Fatalf("%s was spliced; it resolves to no allowed address", sni)
		}
	}
	if dials, _ := up.recorded(); len(dials) != 0 {
		t.Fatalf("dialer reached for unlisted addresses: %+v", dials)
	}

	names, err := egresspolicy.Parse(egresspolicy.Wire{V: 2, Proxy: true,
		Deny: []string{egresspolicy.AllTraffic}, Domains: []string{"s3.amazonaws.com"}})
	if err != nil {
		t.Fatal(err)
	}
	ent2 := secEntry(t, "sbx_allowlist_noaddr", "10.42.9.205", names)
	up2 := installStubUpstream(t, origin.addr, map[string][]netip.Addr{"dns.google": {netip.MustParseAddr("8.8.8.8")}})
	if spliced, _ := guestTLS(t, ent2, "dns.google", netip.MustParseAddrPort("8.8.4.4:443")); spliced {
		t.Fatal("hostname-only policy admitted an unlisted name")
	}
	if _, lookups := up2.recorded(); len(lookups) != 0 {
		t.Fatalf("a policy with no address allow resolved %v on a refusal", lookups)
	}

	// Default-deny with an address allow and a header rule, no hostname rule:
	// the guest has no DNS, so the proxy must not resolve its server names
	// either, or every refused connection becomes a DNS query it chose.
	noDNS, err := egresspolicy.Parse(egresspolicy.Wire{V: 2, Proxy: true,
		Allow: []string{"8.8.8.8/32"}, Deny: []string{egresspolicy.AllTraffic},
		Rules: []egresspolicy.Rule{{Host: "api.example.com", Headers: map[string]string{"X-Tenant": "acme"}}}})
	if err != nil {
		t.Fatal(err)
	}
	ent3 := secEntry(t, "sbx_allowlist_nodns", "10.42.9.211", noDNS)
	up3 := installStubUpstream(t, origin.addr, map[string][]netip.Addr{"exfil.attacker.example": {netip.MustParseAddr("8.8.8.8")}})
	if spliced, _ := guestTLS(t, ent3, "exfil.attacker.example", netip.MustParseAddrPort("8.8.4.4:443")); spliced {
		t.Fatal("a policy that grants no DNS admitted a name through a host-side lookup")
	}
	if _, lookups := up3.recorded(); len(lookups) != 0 {
		t.Fatalf("the host resolved guest-chosen names %v for a sandbox with no DNS", lookups)
	}
}

// plainRig drives pumpHTTP the way handleHTTP does for a :80 connection.
type plainRig struct {
	guest net.Conn
	br    *bufio.Reader
}

func startPlainRig(t *testing.T, ent *proxyEntry, dst netip.AddrPort) *plainRig {
	t.Helper()
	guestSide, proxySide := net.Pipe()
	done := make(chan struct{})
	go func() {
		defer close(done)
		pumpHTTP(proxySide, ent, egresspolicy.VerdictDeny, "", dst, 80, nil)
		_ = proxySide.Close()
	}()
	_ = guestSide.SetDeadline(time.Now().Add(10 * time.Second))
	t.Cleanup(func() {
		_ = guestSide.Close()
		select {
		case <-done:
		case <-time.After(5 * time.Second):
			t.Errorf("pumpHTTP did not return")
		}
	})
	return &plainRig{guest: guestSide, br: bufio.NewReader(guestSide)}
}

func (r *plainRig) get(t *testing.T, host string) *http.Response {
	t.Helper()
	if _, err := io.WriteString(r.guest, "GET /probe HTTP/1.1\r\nHost: "+host+"\r\n\r\n"); err != nil {
		t.Fatalf("write: %v", err)
	}
	resp, err := http.ReadResponse(r.br, &http.Request{Method: http.MethodGet})
	if err != nil {
		t.Fatalf("read response for Host %s: %v", host, err)
	}
	_, _ = io.Copy(io.Discard, resp.Body)
	_ = resp.Body.Close()
	return resp
}

// TestPlainHTTPIsDialedAtAnAllowedAddressItsHostResolvesTo is item 3 on :80.
// Each request on a parsed connection is decided on its own; the rescued
// address must not carry over to the next request.
func TestPlainHTTPIsDialedAtAnAllowedAddressItsHostResolvesTo(t *testing.T) {
	ent := secEntry(t, "sbx_allowlist_http_rescue", "10.42.9.206", rescuePolicy(t))
	origin := echoOrigin(t, nil, "ok")
	up := installStubUpstream(t, origin.addr, map[string][]netip.Addr{
		"dns.google": {netip.MustParseAddr("8.8.4.4"), netip.MustParseAddr("8.8.8.8")},
	})
	rig := startPlainRig(t, ent, netip.MustParseAddrPort("8.8.4.4:80"))
	if resp := rig.get(t, "dns.google"); resp.StatusCode != http.StatusOK {
		t.Fatalf("Host dns.google at 8.8.4.4 → %d (X-Platinum-Egress=%q), want 200 via the allowed 8.8.8.8",
			resp.StatusCode, resp.Header.Get("X-Platinum-Egress"))
	}
	if resp := rig.get(t, "github.com"); resp.StatusCode != http.StatusForbidden || resp.Header.Get("X-Platinum-Egress") != "blocked" {
		t.Fatalf("Host github.com on the same connection → %d, want the platform 403", resp.StatusCode)
	}
	dials, _ := up.recorded()
	want := dialRecord{egresspolicy.VerdictAllowByCIDR, "dns.google", netip.MustParseAddrPort("8.8.8.8:80")}
	if len(dials) != 1 || dials[0] != want {
		t.Fatalf("dials = %+v, want exactly %+v", dials, want)
	}
}

// TestPlainHTTPByAddressIsDecidedByAddress: a request made by IP names no host,
// so it gets the address verdict, as TLS without a server name does. It used to
// be a 400 "missing Host header" for every policy that arms the proxy.
func TestPlainHTTPByAddressIsDecidedByAddress(t *testing.T) {
	origin := echoOrigin(t, nil, "ok")

	t.Run("allowed address next to hostname rules", func(t *testing.T) {
		ent := secEntry(t, "sbx_allowlist_http_ip", "10.42.9.207", allowlistPolicy(t))
		up := installStubUpstream(t, origin.addr, nil)
		rig := startPlainRig(t, ent, netip.MustParseAddrPort("8.8.8.8:80"))
		resp := rig.get(t, "8.8.8.8")
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("http://8.8.8.8/ under allow 8.8.8.8 → %d (X-Platinum-Egress=%q), want 200 from the origin",
				resp.StatusCode, resp.Header.Get("X-Platinum-Egress"))
		}
		dials, lookups := up.recorded()
		want := dialRecord{egresspolicy.VerdictAllowByCIDR, "", netip.MustParseAddrPort("8.8.8.8:80")}
		if len(dials) != 1 || dials[0] != want || len(lookups) != 0 {
			t.Fatalf("dials = %+v lookups = %v, want exactly %+v and no lookup", dials, lookups, want)
		}
	})

	t.Run("unlisted address is the platform 403", func(t *testing.T) {
		ent := secEntry(t, "sbx_allowlist_http_ip_deny", "10.42.9.208", allowlistPolicy(t))
		up := installStubUpstream(t, origin.addr, nil)
		rig := startPlainRig(t, ent, netip.MustParseAddrPort("9.9.9.9:80"))
		resp := rig.get(t, "9.9.9.9:80")
		if resp.StatusCode != http.StatusForbidden || resp.Header.Get("X-Platinum-Egress") != "blocked" {
			t.Fatalf("http://9.9.9.9/ → %d X-Platinum-Egress=%q, want 403 blocked", resp.StatusCode, resp.Header.Get("X-Platinum-Egress"))
		}
		if dials, _ := up.recorded(); len(dials) != 0 {
			t.Fatalf("denied address dialed: %+v", dials)
		}
	})

	t.Run("default-open sandbox with a header rule", func(t *testing.T) {
		pol := secOpenPolicy(t, []egresspolicy.Rule{{Host: "api.example.com", Headers: map[string]string{"X-Tenant": "acme"}}}, nil)
		ent := secEntry(t, "sbx_allowlist_http_ip_open", "10.42.9.209", pol)
		installStubUpstream(t, origin.addr, nil)
		rig := startPlainRig(t, ent, netip.MustParseAddrPort("198.51.100.1:80"))
		if resp := rig.get(t, "198.51.100.1"); resp.StatusCode != http.StatusOK {
			t.Fatalf("http://198.51.100.1/ on an open sandbox → %d, want 200: a header rule must not cost the sandbox plain HTTP by IP", resp.StatusCode)
		}
		if got := origin.lastHeader("X-Tenant"); got != "" {
			t.Fatalf("api.example.com's rule was applied to a request made by IP: X-Tenant=%q", got)
		}
	})

	t.Run("no Host at all is still refused", func(t *testing.T) {
		ent := secEntry(t, "sbx_allowlist_http_nohost", "10.42.9.210", allowlistPolicy(t))
		installStubUpstream(t, origin.addr, nil)
		rig := startPlainRig(t, ent, netip.MustParseAddrPort("8.8.8.8:80"))
		if _, err := io.WriteString(rig.guest, "GET / HTTP/1.0\r\n\r\n"); err != nil {
			t.Fatal(err)
		}
		resp, err := http.ReadResponse(rig.br, &http.Request{Method: http.MethodGet})
		if err != nil {
			t.Fatal(err)
		}
		if resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("request with no Host → %d, want 400", resp.StatusCode)
		}
		if body, _ := io.ReadAll(resp.Body); !strings.Contains(string(body), "missing Host") {
			t.Fatalf("body = %q", body)
		}
	})
}
