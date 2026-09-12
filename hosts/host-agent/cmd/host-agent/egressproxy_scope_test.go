package main

// Tests for WHICH connections the proxy terminates when a sandbox holds an
// org-secret binding (handleTLS / pumpHTTP in egressproxy.go).
//
// ── What changed, and why these tests exist ─────────────────────────────────
// An earlier design terminated EVERY :443 connection a credential-holding
// sandbox opened, so that the response scrubber could see every byte coming
// back. Termination is now decided PER DESTINATION: only a host whose applied
// transform rule carries a credential placeholder (or that an armed binding
// names) is terminated.
//
// The reason is written up on credentialDest and in the file header of
// egressproxy.go: scrubbing cannot be a boundary against an origin that
// cooperates with the guest — the credential can come back re-encoded, split
// across two responses, or be read off-box entirely — so it is an accidental-echo
// tripwire. Paying for a tripwire with "every HTTPS connection this sandbox
// makes is MITM'd" broke certificate pinning, HTTP/2, gRPC, mTLS, WebSockets,
// ranged and conditional requests, and compression, for every host the sandbox
// talked to. The tests below pin both halves of the new line: what is still
// terminated and refused, and what is deliberately not.
//
// They run off-network on the same seams as the other proxy tests
// (dialUpstreamFn / reoriginateTLSFn / secretMemAllocFn) and reuse the fixtures
// in egresssecrets_test.go.

import (
	"bufio"
	"crypto/tls"
	"crypto/x509"
	"io"
	"net"
	"net/http"
	"net/netip"
	"strings"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/egresspolicy"
)

// spliceOriginCN is the common name on the certificate the REAL origin serves
// in the splice tests. It is deliberately not a host any of these sandboxes
// name, so "the guest saw this CN" is proof that the bytes came from the origin
// rather than from a leaf this proxy minted — which is the only reliable way to
// tell a splice from a termination from the guest's side.
const spliceOriginCN = "real-origin.invalid"

// tlsSpliceOrigin is a REAL TLS server standing in for the far end of a spliced
// connection. Plaintext scripted origins are enough for the terminated path
// (the proxy does the TLS there); proving a splice needs an origin the guest can
// complete a handshake with directly, because the handshake is the evidence.
//
// It offers h2 ahead of http/1.1 so a test can show ALPN survives end to end.
// Whatever the guest writes after the handshake is discarded; `body` comes back.
type tlsSpliceOrigin struct {
	addr string
	ln   net.Listener
}

func newTLSSpliceOrigin(t *testing.T, ca *sandboxCA, body string) *tlsSpliceOrigin {
	t.Helper()
	// Signed by the sandbox CA purely so the test does not have to mint its own
	// authority; the NAME is what the assertions key on, and no test below
	// verifies the chain.
	leaf, err := ca.leafFor(spliceOriginCN)
	if err != nil {
		t.Fatalf("origin leaf: %v", err)
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	o := &tlsSpliceOrigin{addr: ln.Addr().String(), ln: ln}
	t.Cleanup(func() { _ = ln.Close() })
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func() {
				defer c.Close()
				_ = c.SetDeadline(time.Now().Add(30 * time.Second))
				tc := tls.Server(c, &tls.Config{
					Certificates: []tls.Certificate{*leaf},
					MinVersion:   tls.VersionTLS12,
					NextProtos:   []string{"h2", "http/1.1"},
				})
				if err := tc.Handshake(); err != nil {
					return
				}
				buf := make([]byte, 64)
				_, _ = tc.Read(buf)
				_, _ = io.WriteString(tc, body)
				// Left open until the peer closes: the test asserts on the splice
				// while it is still live.
				_, _ = io.Copy(io.Discard, tc)
			}()
		}
	}()
	return o
}

// ── the predicate ───────────────────────────────────────────────────────────

// TestCredentialDestIsStaticAndPerDestination is the white-box half. The
// behaviour tests below can only observe the predicate through a connection, and
// the property that matters most — that the STATIC policy reading is what
// decides, with no lease in play — is exactly the one whose failure mode is
// invisible from outside during the window it applies to.
func TestCredentialDestIsStaticAndPerDestination(t *testing.T) {
	armed := &armedSet{byPlaceholder: map[string]*armedBinding{
		"ph": {allow: []string{secHostA}, headers: map[string]bool{"Authorization": true}},
	}}
	tests := []struct {
		name        string
		ruleCarries bool
		armed       *armedSet
		host        string
		port        int
		want        bool
	}{
		// The pre-arm window: nothing is armed, and the destination is still a
		// credential destination because the POLICY says so. This is the case a
		// live-lease gate misses on every boot and every rotation.
		{"policy carries it, nothing armed", true, nil, secHostA, 443, true},
		{"policy carries it and it is armed", true, armed, secHostA, 443, true},
		// Belt and braces: armed for this host even though the rule for it has
		// (somehow) lost the placeholder.
		{"armed for this host, rule does not carry it", false, armed, secHostA, 443, true},
		// The whole point of the change: another host on the same sandbox.
		{"another host on an armed sandbox", false, armed, secHostB, 443, false},
		{"no credential anywhere", false, nil, secHostB, 443, false},
		// :80 can never carry one — the transform is refused with a 426 and
		// substituteRequest refuses the port outright.
		{"plaintext", true, armed, secHostA, 80, false},
		// The unnamed destination, which handleTLS refuses before reaching here.
		{"no host", true, armed, "", 443, false},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if got := credentialDest(tc.ruleCarries, tc.armed, tc.host, tc.port); got != tc.want {
				t.Fatalf("credentialDest(%v, armed=%v, %q, %d) = %v, want %v",
					tc.ruleCarries, tc.armed != nil, tc.host, tc.port, got, tc.want)
			}
		})
	}
}

// TestArmedCoversHostUsesTheBindingsOwnAllowList: the sandbox's domain list says
// where the sandbox may talk; the binding's allow-list says where that
// credential may go. Only the second one may widen termination.
func TestArmedCoversHostUsesTheBindingsOwnAllowList(t *testing.T) {
	armed := &armedSet{byPlaceholder: map[string]*armedBinding{
		"ph": {allow: []string{secHostA}},
	}}
	if !armedCoversHost(armed, strings.ToUpper(secHostA)) {
		t.Errorf("a host differing only in case was not matched; the SNI is guest-supplied and is normalized elsewhere")
	}
	if armedCoversHost(armed, secHostB) {
		t.Errorf("a host the binding does not name was reported as covered")
	}
	if armedCoversHost(nil, secHostA) {
		t.Errorf("a nil armed set covered a host")
	}
	if armedCoversHost(armed, "") {
		t.Errorf("an empty host was reported as covered")
	}
}

// ── (a) a non-credential host on a bound sandbox ────────────────────────────

// TestNonCredentialHostIsSplicedIntact is the whole point of the change.
//
// The sandbox holds a credential for secHostA. secHostB is on its domain
// allow-list with no transform rule of its own, and must be handled exactly as
// it would be on a sandbox with no credentials at all: no MITM, the origin's own
// certificate, ALPN negotiated end to end (so HTTP/2, gRPC and anything else
// that needs it still work), and not one byte through the scrubber.
//
// The three assertions are chosen so no single implementation mistake passes
// all of them: the certificate proves who terminated, the ALPN proves the
// handshake was not re-offered by this proxy (it advertises only http/1.1), and
// the unscrubbed body proves no response filter ran.
func TestNonCredentialHostIsSplicedIntact(t *testing.T) {
	ph := secPlaceholder("splicealong")
	ent := secArmedSandbox(t, "sbx_splicealong", "10.42.9.1",
		[]SecretBindingView{secView(ph, []string{secHostA}, []string{"authorization"})},
		[]string{secCred}, []string{secHostB}, nil)
	if !secretsArmed("sbx_splicealong") {
		t.Fatalf("the fixture did not arm — this test would prove nothing")
	}

	origin := newTLSSpliceOrigin(t, ent.ca, "stored: "+secCred)
	prevDial := dialUpstreamFn
	dialUpstreamFn = func(_ egresspolicy.Verdict, host string, _ netip.AddrPort, _ int) (net.Conn, error) {
		if host != secHostB {
			t.Errorf("dialed %q, want %q", host, secHostB)
		}
		return net.Dial("tcp", origin.addr)
	}
	t.Cleanup(func() { dialUpstreamFn = prevDial })

	guestSide, proxySide := net.Pipe()
	dst := netip.AddrPortFrom(netip.MustParseAddr("203.0.113.10"), 443)
	done := make(chan struct{})
	go func() {
		defer close(done)
		handleTLS(proxySide, ent, dst)
	}()

	// InsecureSkipVerify because the origin's leaf is named for the origin, not
	// for secHostB — which is the assertion, not an oversight.
	tc := tls.Client(guestSide, &tls.Config{
		ServerName:         secHostB,
		InsecureSkipVerify: true,
		MinVersion:         tls.VersionTLS12,
		NextProtos:         []string{"h2", "http/1.1"},
	})
	if err := tc.Handshake(); err != nil {
		t.Fatalf("the guest could not reach the origin through a splice: %v", err)
	}
	state := tc.ConnectionState()
	if got := state.PeerCertificates[0].Subject.CommonName; got != spliceOriginCN {
		t.Fatalf("the guest was served CN %q, want %q — this connection was MITM'd, "+
			"but the sandbox's credential is for %s and this destination is %s",
			got, spliceOriginCN, secHostA, secHostB)
	}
	if got := state.NegotiatedProtocol; got != "h2" {
		t.Fatalf("negotiated protocol = %q, want h2 — a spliced connection must keep whatever the guest "+
			"and the origin agree on; the transform path advertises only http/1.1", got)
	}
	if n := ent.live.count(); n != 1 {
		t.Fatalf("live splices = %d, want 1 — an armed sandbox's splices must still be in the teardown set", n)
	}

	if _, err := io.WriteString(tc, "ping"); err != nil {
		t.Fatalf("write through the splice: %v", err)
	}
	buf := make([]byte, 128)
	n, err := tc.Read(buf)
	if err != nil && n == 0 {
		t.Fatalf("read through the splice: %v", err)
	}
	// Deliberate: the response is NOT scrubbed. See the note in handleTLS — an
	// echo from a host the credential never goes to is out of scope, and buying
	// it back would re-impose the MITM on every destination.
	if got := string(buf[:n]); !strings.Contains(got, secCred) {
		t.Fatalf("body = %q, want it delivered byte for byte", got)
	}

	_ = tc.Close()
	_ = guestSide.Close()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatalf("handleTLS did not return")
	}
}

// TestDefaultOpenNonCredentialHostIsSplicedIntact pins the other half of the
// open-egress contract. A rule-only secret overlay must not turn every other
// destination into a domain allow-list entry or a TLS MITM target.
func TestDefaultOpenNonCredentialHostIsSplicedIntact(t *testing.T) {
	ph := secPlaceholder("open-splice")
	ent := secOpenArmedSandbox(t, "sbx_open_splice", "10.42.9.11",
		[]SecretBindingView{secView(ph, []string{secHostA}, []string{"authorization"})},
		[]string{secCred})
	origin := newTLSSpliceOrigin(t, ent.ca, "ordinary-open-egress")

	sawVerdict := make(chan egresspolicy.Verdict, 1)
	prevDial := dialUpstreamFn
	dialUpstreamFn = func(v egresspolicy.Verdict, host string, _ netip.AddrPort, _ int) (net.Conn, error) {
		sawVerdict <- v
		if host != secHostB {
			t.Errorf("dialed %q, want unrelated host %q", host, secHostB)
		}
		return net.Dial("tcp", origin.addr)
	}
	t.Cleanup(func() { dialUpstreamFn = prevDial })

	guestSide, proxySide := net.Pipe()
	dst := netip.AddrPortFrom(netip.MustParseAddr("203.0.113.10"), 443)
	done := make(chan struct{})
	go func() {
		defer close(done)
		handleTLS(proxySide, ent, dst)
	}()
	tc := tls.Client(guestSide, &tls.Config{
		ServerName: secHostB, InsecureSkipVerify: true, MinVersion: tls.VersionTLS12,
		NextProtos: []string{"h2", "http/1.1"},
	})
	if err := tc.Handshake(); err != nil {
		t.Fatalf("unrelated destination was not passed through under default-open: %v", err)
	}
	state := tc.ConnectionState()
	if got := state.PeerCertificates[0].Subject.CommonName; got != spliceOriginCN {
		t.Fatalf("guest saw CN %q, want origin CN %q — unrelated open egress was MITM'd", got, spliceOriginCN)
	}
	if got := state.NegotiatedProtocol; got != "h2" {
		t.Fatalf("ALPN = %q, want origin-negotiated h2 passthrough", got)
	}
	if got := <-sawVerdict; got != egresspolicy.VerdictAllowByCIDR {
		t.Fatalf("dial verdict = %v, want ordinary default-open address allow", got)
	}
	_ = tc.Close()
	_ = guestSide.Close()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("open-egress splice did not close")
	}
}

func TestDomainDialChecksResolvedAddressAgainstExplicitDeny(t *testing.T) {
	pol, err := egresspolicy.Parse(egresspolicy.Wire{
		V: 2, Proxy: true,
		Deny:    []string{"198.51.100.0/24", egresspolicy.AllTraffic},
		Domains: []string{secHostA},
	})
	if err != nil {
		t.Fatalf("parse policy: %v", err)
	}
	decoy := netip.AddrPortFrom(netip.MustParseAddr("192.0.2.9"), 443)
	if got := pol.Decide(secHostA, decoy.Addr()); got != egresspolicy.VerdictAllowByDomain {
		t.Fatalf("fixture verdict = %v, want domain allow through catch-all deny", got)
	}

	prevLookup, prevDial := lookupUpstreamIPsFn, dialUpstreamFn
	t.Cleanup(func() { lookupUpstreamIPsFn, dialUpstreamFn = prevLookup, prevDial })
	lookupUpstreamIPsFn = func(string) ([]netip.Addr, error) {
		return []netip.Addr{netip.MustParseAddr("198.51.100.7")}, nil
	}
	dialed := false
	dialUpstreamFn = func(egresspolicy.Verdict, string, netip.AddrPort, int) (net.Conn, error) {
		dialed = true
		return nil, nil
	}
	if _, err := dialUpstreamForPolicy(pol, egresspolicy.VerdictAllowByDomain, secHostA, decoy, 443); err == nil {
		t.Fatal("domain dial reached an address the tenant explicitly denied")
	}
	if dialed {
		t.Fatal("dialer was called for an explicitly denied resolved address")
	}

	lookupUpstreamIPsFn = func(string) ([]netip.Addr, error) {
		return []netip.Addr{
			netip.MustParseAddr("198.51.100.8"),
			netip.MustParseAddr("203.0.113.8"),
		}, nil
	}
	var selected netip.AddrPort
	dialUpstreamFn = func(v egresspolicy.Verdict, host string, dst netip.AddrPort, _ int) (net.Conn, error) {
		if v != egresspolicy.VerdictAllowByCIDR || host != "" {
			t.Errorf("filtered domain dial = (%v, %q), want literal-address dial", v, host)
		}
		selected = dst
		left, right := net.Pipe()
		_ = right.Close()
		return left, nil
	}
	c, err := dialUpstreamForPolicy(pol, egresspolicy.VerdictAllowByDomain, secHostA, decoy, 443)
	if err != nil {
		t.Fatalf("domain dial with an allowed resolved address: %v", err)
	}
	_ = c.Close()
	if got := selected.Addr().String(); got != "203.0.113.8" {
		t.Fatalf("selected resolved address = %s, want explicit-deny candidate skipped", got)
	}
}

func TestResolvedPolicyDenyReturnsPlatform403(t *testing.T) {
	ph := secPlaceholder("resolved-403")
	const sandboxID = "sbx_resolved_403"
	secArena(t)
	secHealthy(t)
	pol := secOpenPolicy(t, []egresspolicy.Rule{{
		Host: secHostA, Headers: map[string]string{secAuthHeader: "Bearer " + ph},
	}}, []string{"198.51.100.0/24"})
	ent := secEntry(t, sandboxID, "10.42.9.12", pol)
	secArm(t, sandboxID,
		[]SecretBindingView{secView(ph, []string{secHostA}, []string{"authorization"})},
		[]string{secCred})

	prevLookup := lookupUpstreamIPsFn
	lookupUpstreamIPsFn = func(string) ([]netip.Addr, error) {
		return []netip.Addr{netip.MustParseAddr("198.51.100.22")}, nil
	}
	t.Cleanup(func() { lookupUpstreamIPsFn = prevLookup })
	origin := echoOrigin(t, nil, "must-not-arrive")
	rig := startArmedRig(t, ent, secHostA, origin, egresspolicy.VerdictAllowByCIDR)
	req := rig.send(t, http.MethodGet, "/denied", secHostA, nil)
	resp := rig.read(t, req)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("status = %d, want 403 for a policy-resolved deny", resp.StatusCode)
	}
	if got := resp.Header.Get("X-Platinum-Egress"); got != "blocked" {
		t.Fatalf("X-Platinum-Egress = %q, want blocked", got)
	}
	body := readBody(t, resp)
	if strings.Contains(body, secCred) || strings.Contains(body, ph) {
		t.Fatalf("403 body leaked credential material: %q", body)
	}
	if got := len(origin.requests()); got != 0 {
		t.Fatalf("denied resolved destination received %d request(s)", got)
	}
}

// TestTerminatedNonCredentialHostIsNotHygieneChecked is the same narrowing one
// layer in: secHostB has a transform rule (so it IS terminated, to inject that
// rule's header) but the rule carries no placeholder, so it is not a credential
// destination.
//
// It used to run under full armed hygiene, which meant an unrelated header
// transform on an armed sandbox also cost that host its WebSocket support, its
// ranged reads and its compression. Both sub-cases below assert the absence of
// a control on purpose; read them together with the file header before changing
// either.
func TestTerminatedNonCredentialHostIsNotHygieneChecked(t *testing.T) {
	// A policy where secHostA carries the credential and secHostB carries an
	// ordinary, credential-free transform rule.
	newEnt := func(t *testing.T, id, ip string) *proxyEntry {
		t.Helper()
		ph := secPlaceholder("hyg" + id)
		secArena(t)
		secHealthy(t)
		pol := secPolicy(t, []egresspolicy.Rule{
			{Host: secHostA, Headers: map[string]string{secAuthHeader: "Bearer " + ph}},
			{Host: secHostB, Headers: map[string]string{"X-Tenant": "acme"}},
		}, []string{secHostA, secHostB}, nil)
		ent := secEntry(t, id, ip, pol)
		secArm(t, id, []SecretBindingView{secView(ph, []string{secHostA}, []string{"authorization"})},
			[]string{secCred})
		if !secretsArmed(id) {
			t.Fatalf("the fixture did not arm")
		}
		return ent
	}

	t.Run("the response is delivered unscrubbed", func(t *testing.T) {
		ent := newEnt(t, "sbx_hyg_scrub", "10.42.9.2")
		origin := echoOrigin(t, nil, "stored: "+secCred)
		rig := startArmedRig(t, ent, secHostB, origin, egresspolicy.VerdictAllowByDomain)

		req := rig.send(t, http.MethodGet, "/what-was-stored", secHostB, http.Header{
			"Accept-Encoding": []string{"gzip"},
			"Range":           []string{"bytes=0-3"},
		})
		resp := rig.read(t, req)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("status = %d, want 200", resp.StatusCode)
		}
		if got := readBody(t, resp); got != "stored: "+secCred {
			t.Fatalf("body = %q, want it delivered byte for byte — scrubbing a host the credential "+
				"never goes to is not what the tripwire is for", got)
		}
		// The transform for this host still applies; only the credential-shaped
		// controls are gone.
		if got := origin.lastHeader("X-Tenant"); got != "acme" {
			t.Errorf("origin saw X-Tenant = %q, want acme — the ordinary transform must still be injected", got)
		}
		if got := origin.lastHeader("Accept-Encoding"); got != "gzip" {
			t.Errorf("origin saw Accept-Encoding = %q, want the guest's own value — forcing identity costs "+
				"every armed sandbox its compression on hosts that carry no credential", got)
		}
		if got := origin.lastHeader("Range"); got != "bytes=0-3" {
			t.Errorf("origin saw Range = %q, want it forwarded — stripping it breaks resumable downloads "+
				"and registry digest verification", got)
		}
		if got := origin.lastAuth(); strings.Contains(got, secCred) {
			t.Fatalf("the credential was written to a host the binding does not name: %q", got)
		}
	})

	t.Run("a protocol upgrade is allowed", func(t *testing.T) {
		ent := newEnt(t, "sbx_hyg_ws", "10.42.9.3")
		origin := newSecOrigin(t, func(_ int, _ *http.Request, _ *bufio.Reader, c net.Conn) bool {
			_, _ = io.WriteString(c, "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n")
			return false
		})
		rig := startArmedRig(t, ent, secHostB, origin, egresspolicy.VerdictAllowByDomain)

		req := rig.send(t, http.MethodGet, "/socket", secHostB, http.Header{
			"Upgrade":    []string{"websocket"},
			"Connection": []string{"Upgrade"},
		})
		resp := rig.read(t, req)
		if resp.StatusCode != http.StatusSwitchingProtocols {
			t.Fatalf("status = %d, want 101 — a WebSocket to a host that carries no credential must work "+
				"on a bound sandbox exactly as it does on an unbound one", resp.StatusCode)
		}
		if got := origin.lastHeader("Upgrade"); got != "websocket" {
			t.Fatalf("origin saw Upgrade = %q, want it forwarded", got)
		}
	})
}

// ── (b) a credential host is still terminated, checked and scrubbed ─────────

// TestCredentialHostIsTerminatedHygienicAndScrubbed walks the destination that
// DOES carry a credential through handleTLS end to end, and asserts every
// control the narrowing had to keep: the MITM leaf, http/1.1-only ALPN, the
// substitution at the origin, the stripped request headers, and the scrubbed
// response.
func TestCredentialHostIsTerminatedHygienicAndScrubbed(t *testing.T) {
	ph := secPlaceholder("credhost")
	ent := secArmedSandbox(t, "sbx_credhost", "10.42.9.4",
		[]SecretBindingView{secView(ph, []string{secHostA}, []string{"authorization"})},
		[]string{secCred}, []string{secHostB}, nil)

	origin := echoOrigin(t, nil, "stored: "+secCred)
	prevDial, prevReorig := dialUpstreamFn, reoriginateTLSFn
	dialUpstreamFn = func(egresspolicy.Verdict, string, netip.AddrPort, int) (net.Conn, error) {
		return net.Dial("tcp", origin.addr)
	}
	reoriginateTLSFn = func(nc net.Conn, _ string) (net.Conn, error) { return nc, nil }
	t.Cleanup(func() { dialUpstreamFn, reoriginateTLSFn = prevDial, prevReorig })

	guestSide, proxySide := net.Pipe()
	dst := netip.AddrPortFrom(netip.MustParseAddr("203.0.113.10"), 443)
	done := make(chan struct{})
	go func() {
		defer close(done)
		handleTLS(proxySide, ent, dst)
	}()

	pool := x509.NewCertPool()
	pool.AddCert(ent.ca.cert)
	tc := tls.Client(guestSide, &tls.Config{
		ServerName: secHostA, RootCAs: pool, MinVersion: tls.VersionTLS12,
		// h2 is offered and must NOT be selected: the transform is applied by
		// parsing HTTP/1.1 messages.
		NextProtos: []string{"h2", "http/1.1"},
	})
	if err := tc.Handshake(); err != nil {
		t.Fatalf("the proxy did not terminate TLS for a credential destination: %v", err)
	}
	state := tc.ConnectionState()
	if got := state.PeerCertificates[0].Subject.CommonName; got != secHostA {
		t.Fatalf("served leaf CN = %q, want %q — this destination carries the credential and must be terminated", got, secHostA)
	}
	if got := state.NegotiatedProtocol; got != "http/1.1" {
		t.Fatalf("negotiated protocol = %q, want http/1.1", got)
	}
	if n := ent.live.count(); n != 0 {
		t.Fatalf("live splices = %d, want 0 — a credential destination must never be spliced", n)
	}

	req, _ := http.NewRequest(http.MethodGet, "/what-was-stored", nil)
	req.Host = secHostA
	req.Header.Set("Range", "bytes=0-3")
	req.Header.Set("If-None-Match", "\"guessed\"")
	req.Header.Set("Accept-Encoding", "gzip")
	req.Header.Set("Upgrade", "websocket")
	if err := req.Write(tc); err != nil {
		t.Fatalf("write request: %v", err)
	}
	resp, err := http.ReadResponse(bufio.NewReader(tc), req)
	if err != nil {
		t.Fatalf("read response: %v", err)
	}
	if got := readBody(t, resp); got != "stored: "+scrubToken {
		t.Fatalf("body = %q, want the credential redacted", got)
	}
	if got := origin.lastAuth(); got != "Bearer "+secCred {
		t.Fatalf("origin saw Authorization = %q, want the substituted credential", got)
	}
	if got := origin.lastHeader("Accept-Encoding"); got != "identity" {
		t.Errorf("origin saw Accept-Encoding = %q, want identity — a coded body cannot be scrubbed", got)
	}
	for _, name := range []string{"Range", "If-None-Match", "Upgrade"} {
		if got := origin.lastHeader(name); got != "" {
			t.Errorf("origin saw %s = %q, want it stripped on a credential destination", name, got)
		}
	}

	_ = tc.Close()
	_ = guestSide.Close()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatalf("handleTLS did not return")
	}
}

// ── (c) the pre-arm window ──────────────────────────────────────────────────

// TestPreArmCredentialHostIsTerminatedAndRefused pins the property the whole
// design rests on: a destination is a credential destination because the APPLIED
// POLICY says so, not because a lease happens to be armed right now.
//
// Every sandbox is unarmed at boot and re-enters unarmed on any lease hiccup. If
// termination or hygiene went quiet in that window, a guest could connect early
// to the very host its credential is for, hold the socket — or upgrade it to a
// 101, which hands the socket to splice() for its whole lifetime — and read the
// credential back later over a connection nothing can refuse or scrub.
//
// Nothing is armed here. The connection must still be terminated, and the
// request must be refused before it reaches the origin at all.
func TestPreArmCredentialHostIsTerminatedAndRefused(t *testing.T) {
	ph := secPlaceholder("prearm")
	secArena(t)
	secHealthy(t)
	pol := secPolicy(t, []egresspolicy.Rule{
		{Host: secHostA, Headers: map[string]string{secAuthHeader: "Bearer " + ph}},
	}, []string{secHostA, secHostB}, nil)
	ent := secEntry(t, "sbx_prearm", "10.42.9.5", pol)
	if secretsArmed("sbx_prearm") {
		t.Fatalf("the fixture armed; this test is about the window before that")
	}
	// The static gate, stated directly: no lease, still a credential
	// destination.
	if !credentialDest(transformCarriesPlaceholder(pol.RuleFor(secHostA)), nil, secHostA, 443) {
		t.Fatalf("a placeholder-carrying destination stopped being a credential destination when nothing was armed")
	}

	// An origin that would hand out a 101 to anything that asks. It must never
	// be given the chance.
	origin := newSecOrigin(t, func(_ int, _ *http.Request, _ *bufio.Reader, c net.Conn) bool {
		_, _ = io.WriteString(c, "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n")
		return false
	})
	prevDial, prevReorig := dialUpstreamFn, reoriginateTLSFn
	dialUpstreamFn = func(egresspolicy.Verdict, string, netip.AddrPort, int) (net.Conn, error) {
		return net.Dial("tcp", origin.addr)
	}
	reoriginateTLSFn = func(nc net.Conn, _ string) (net.Conn, error) { return nc, nil }
	t.Cleanup(func() { dialUpstreamFn, reoriginateTLSFn = prevDial, prevReorig })

	guestSide, proxySide := net.Pipe()
	dst := netip.AddrPortFrom(netip.MustParseAddr("203.0.113.10"), 443)
	done := make(chan struct{})
	go func() {
		defer close(done)
		handleTLS(proxySide, ent, dst)
	}()

	pool := x509.NewCertPool()
	pool.AddCert(ent.ca.cert)
	tc := tls.Client(guestSide, &tls.Config{
		ServerName: secHostA, RootCAs: pool, MinVersion: tls.VersionTLS12,
		NextProtos: []string{"http/1.1"},
	})
	if err := tc.Handshake(); err != nil {
		t.Fatalf("an UNARMED sandbox whose policy carries a placeholder must still terminate that "+
			"destination — otherwise a connection opened now is opaque for the life of the sandbox: %v", err)
	}
	if got := tc.ConnectionState().PeerCertificates[0].Subject.CommonName; got != secHostA {
		t.Fatalf("served leaf CN = %q, want %q — the connection was spliced, not terminated", got, secHostA)
	}

	req, _ := http.NewRequest(http.MethodGet, "/socket", nil)
	req.Host = secHostA
	req.Header.Set("Upgrade", "websocket")
	req.Header.Set("Connection", "Upgrade")
	if err := req.Write(tc); err != nil {
		t.Fatalf("write request: %v", err)
	}
	resp, err := http.ReadResponse(bufio.NewReader(tc), req)
	if err != nil {
		t.Fatalf("read response: %v", err)
	}
	_ = readBody(t, resp)
	if resp.StatusCode == http.StatusSwitchingProtocols {
		t.Fatalf("a 101 was taken on a credential destination before the lease armed; that socket outlives the arming")
	}
	if resp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("status = %d, want 503 — a placeholder with nothing armed must fail closed", resp.StatusCode)
	}
	if got := resp.Header.Get("X-Platinum-Egress"); got != "blocked" {
		t.Errorf("X-Platinum-Egress = %q, want blocked", got)
	}
	if n := len(origin.requests()); n != 0 {
		t.Fatalf("the origin saw %d request(s), want 0 — nothing may go out while the placeholder is unresolvable", n)
	}

	_ = tc.Close()
	_ = guestSide.Close()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatalf("handleTLS did not return")
	}
}

// ── (d) splice teardown, on the connections the change created ──────────────

// TestArmedSandboxSplicesAreStillSwept covers the case the change introduces.
//
// A credential-holding sandbox used to hold no splices at all, so proxyRegister
// sweeping them on a re-apply was a no-op in practice. It now holds one per
// non-credential destination, and each is still opaque: nothing about a splice
// is parsed, so nothing about it can be re-decided, and a re-apply that grows a
// transform rule for the host it was opened to would otherwise leave a
// credential destination running over an unscrubbable socket.
func TestArmedSandboxSplicesAreStillSwept(t *testing.T) {
	const sbx, ip = "sbx_sweeparmed", "10.42.9.6"
	ph := secPlaceholder("sweeparmed")
	ent := secArmedSandbox(t, sbx, ip,
		[]SecretBindingView{secView(ph, []string{secHostA}, []string{"authorization"})},
		[]string{secCred}, []string{secHostB}, nil)

	// An origin that accepts and says nothing, so the splice stays up until
	// something tears it down rather than ending on its own.
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	accepted := make(chan net.Conn, 8)
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			accepted <- c
		}
	}()
	t.Cleanup(func() {
		_ = ln.Close()
		for {
			select {
			case c := <-accepted:
				_ = c.Close()
			default:
				return
			}
		}
	})

	prevDial := dialUpstreamFn
	dialUpstreamFn = func(egresspolicy.Verdict, string, netip.AddrPort, int) (net.Conn, error) {
		return net.Dial("tcp", ln.Addr().String())
	}
	t.Cleanup(func() { dialUpstreamFn = prevDial })

	guestSide, proxySide := net.Pipe()
	dst := netip.AddrPortFrom(netip.MustParseAddr("203.0.113.10"), 443)
	done := make(chan struct{})
	go func() {
		defer close(done)
		handleTLS(proxySide, ent, dst)
	}()
	// A real ClientHello so peekClientHello sees the SNI. The handshake never
	// completes — the far end is not a TLS server — but the hello is all it takes
	// to put the connection into the splice.
	tc := tls.Client(guestSide, &tls.Config{ServerName: secHostB, InsecureSkipVerify: true, MinVersion: tls.VersionTLS12})
	hs := make(chan error, 1)
	go func() { hs <- tc.Handshake() }()

	deadline := time.Now().Add(5 * time.Second)
	for ent.live.count() == 0 {
		if time.Now().After(deadline) {
			t.Fatalf("an armed sandbox's non-credential destination was never spliced — this test would prove nothing")
		}
		time.Sleep(10 * time.Millisecond)
	}
	select {
	case <-done:
		t.Fatalf("handleTLS returned before the re-apply; the fixture never held a live splice")
	case <-time.After(100 * time.Millisecond):
	}

	// The re-apply: the same sandbox, a policy that now carries a transform rule
	// for the host this connection was opened to.
	widened := secPolicy(t, []egresspolicy.Rule{
		{Host: secHostA, Headers: map[string]string{secAuthHeader: "Bearer " + ph}},
		{Host: secHostB, Headers: map[string]string{secAuthHeader: "Bearer " + ph}},
	}, []string{secHostA, secHostB}, nil)
	proxyRegister(ip, "pt-test-"+sbx, sbx, widened, ent.ca, true)

	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatalf("a spliced connection outlived a policy re-apply on a sandbox that carries a credential")
	}
	select {
	case <-hs:
	case <-time.After(5 * time.Second):
		t.Fatalf("the guest's handshake neither completed nor failed after the splice was closed")
	}
}

func TestProxyRegisterPublishesCAAsPendingUntilGuestTrustIsReady(t *testing.T) {
	const (
		ip  = "10.42.254.17"
		tap = "pt-test-ca-pending"
		sbx = "sbx_ca_pending"
	)
	ca := &sandboxCA{sandboxID: sbx}
	proxyRegister(ip, tap, sbx, &egresspolicy.Policy{}, ca, false)
	t.Cleanup(func() { proxyUnregister(ip) })

	proxyReg.RLock()
	ent := proxyReg.byIP[ip]
	proxyReg.RUnlock()
	if ent == nil || ent.ca != ca {
		t.Fatalf("registered entry = %#v, want the sandbox CA", ent)
	}
	if !ent.caPending {
		t.Fatal("CA-backed policy was visible as ready before guest trust was installed")
	}
}

// TestSpliceRefusedWhenTheSweepLandsMidDial pins the generation check on
// liveSplices. The dial is DNS plus connect(2) to a destination the guest chose,
// so it is long and attacker-influenceable; a sweep landing inside it would find
// an empty set, and the handler would go on to splice a connection nothing holds
// a handle to. Far more connections take this path now that a credential-holding
// sandbox splices its other destinations.
func TestSpliceRefusedWhenTheSweepLandsMidDial(t *testing.T) {
	ph := secPlaceholder("middial")
	ent := secArmedSandbox(t, "sbx_middial", "10.42.9.7",
		[]SecretBindingView{secView(ph, []string{secHostA}, []string{"authorization"})},
		[]string{secCred}, []string{secHostB}, nil)

	upstream, proxyUp := net.Pipe()
	t.Cleanup(func() { _ = upstream.Close() })
	prevDial := dialUpstreamFn
	dialUpstreamFn = func(egresspolicy.Verdict, string, netip.AddrPort, int) (net.Conn, error) {
		// The sweep runs INSIDE the dial, which is the window the generation
		// exists for.
		ent.live.closeAll()
		return proxyUp, nil
	}
	t.Cleanup(func() { dialUpstreamFn = prevDial })

	guestSide, proxySide := net.Pipe()
	dst := netip.AddrPortFrom(netip.MustParseAddr("203.0.113.10"), 443)
	done := make(chan struct{})
	go func() {
		defer close(done)
		handleTLS(proxySide, ent, dst)
	}()
	tc := tls.Client(guestSide, &tls.Config{ServerName: secHostB, InsecureSkipVerify: true, MinVersion: tls.VersionTLS12})
	go func() { _ = tc.Handshake() }()
	// The proxy replays the hello upstream before registering, so drain it.
	go func() { _, _ = io.Copy(io.Discard, upstream) }()

	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatalf("the handler spliced a connection whose teardown set had been swept during the dial")
	}
	if n := ent.live.count(); n != 0 {
		t.Fatalf("live splices = %d, want 0 — the refused connection must not be registered", n)
	}
	_ = guestSide.Close()
}

func TestPreArmSweepPublishesFreshSpliceGeneration(t *testing.T) {
	const (
		ip  = "10.42.254.18"
		tap = "pt-test-pre-arm-generation"
		sbx = "sbx_pre_arm_generation"
	)
	proxyRegister(ip, tap, sbx, &egresspolicy.Policy{Proxy: true}, nil, true)
	t.Cleanup(func() { proxyUnregister(ip) })

	proxyReg.RLock()
	ent := proxyReg.byIP[ip]
	proxyReg.RUnlock()
	if ent == nil {
		t.Fatal("proxy entry was not registered")
	}
	before := ent.spliceGen.Load()
	id, ok := ent.live.add(func() {}, before)
	if !ok {
		t.Fatal("pre-arm splice fixture was unexpectedly stale")
	}
	defer ent.live.remove(id)

	if n := closeSplicesFor(sbx); n != 1 {
		t.Fatalf("closed splices = %d, want 1", n)
	}
	after := ent.spliceGen.Load()
	if after == before || after != ent.live.gen0() {
		t.Fatalf("published generation = %d, tracker = %d, previous = %d", after, ent.live.gen0(), before)
	}
	if id, ok := ent.live.add(func() {}, after); !ok {
		t.Fatal("a new unrelated splice remained permanently stale after arming")
	} else {
		ent.live.remove(id)
	}
}
