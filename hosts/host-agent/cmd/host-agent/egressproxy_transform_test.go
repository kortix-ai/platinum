package main

// Unit tests for the :80/:443 transform guard inside pumpHTTP
// (egressproxy.go).
//
// ── What the guard is for ────────────────────────────────────────────────
// pumpHTTP used to call egresspolicy.ApplyTransform unconditionally, before
// ever looking at `port`, so a rule's header value was written onto the
// plaintext :80 connection to the origin exactly the way it is written onto
// the TLS-terminated :443 one. Once a rule's value can be an ORG SECRET
// placeholder, that is a credential heading for a cleartext wire.
//
// ── What the guard is NOT for ────────────────────────────────────────────
// The first cut of it refused EVERY transform on :80, on the reasoning that
// nothing in the data model marks a value as a credential. Something does: a
// placeholder in the rule is the control plane saying so. Refusing every rule
// instead broke a feature tenants already had — a transform of ordinary
// static header values on :80 — for sandboxes that hold no secret at all.
//
// These tests pin both halves, and the pair is the point. A placeholder rule
// on :80 is refused; an ordinary rule on :80 is APPLIED, exactly as it was
// before org secrets existed; on :443 both proceed past the guard; and a host
// with NO rule is untouched.
//
// ── Why these run off-network ────────────────────────────────────────────
// dialUpstreamFn and reoriginateTLSFn (egressproxy.go) exist for exactly this:
// they default to the real dialUpstream/reoriginateTLS, and only a test may
// reassign them. Swapped here for fakes that talk to a local httptest server,
// these tests need no root, no bridge, and no Internet — unlike
// egressproxy_datapath_test.go (build-tagged hostint), which puts real
// packets through real nftables and is skipped by ordinary `go test ./...`.
//
// Each test reads (or fails to read) the header at the fake origin itself,
// rather than only asserting on the guard's boolean — that is what proves the
// header never reached a socket, not just that a branch was taken.

import (
	"bufio"
	"crypto/tls"
	"crypto/x509"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/egresspolicy"
)

const transformTestHeader = "X-Injected-Secret"

// transformTestPlaceholder is one well-formed placeholder: the literal prefix
// plus 26 Crockford base32 characters (no I, L, O or U). Written out rather
// than generated so these tests state the exact bytes they expect never to
// reach a plaintext origin, and asserted below against isPlaceholder so a
// change to the token shape fails here loudly instead of quietly turning the
// refusal tests into no-ops.
const transformTestPlaceholder = "pt_secret_0123456789ABCDEFGHJKMNPQRS"

func TestTransformTestPlaceholderIsWellFormed(t *testing.T) {
	if !isPlaceholder(transformTestPlaceholder) {
		t.Fatalf("transformTestPlaceholder %q is not a placeholder — the refusal tests below would be testing nothing",
			transformTestPlaceholder)
	}
}

// recordingOrigin is a fake upstream that remembers whether it was ever
// dialed at all, and the value of transformTestHeader on the last request it
// saw. Guarded by a mutex so `go test -race` (the CI configuration) is clean
// across the origin's own goroutine and the test goroutine that reads it
// after the HTTP round trip completes.
type recordingOrigin struct {
	*httptest.Server
	mu    sync.Mutex
	hit   bool
	value string
}

func newRecordingOrigin(t *testing.T, useTLS bool) *recordingOrigin {
	t.Helper()
	o := &recordingOrigin{}
	h := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		o.mu.Lock()
		o.hit = true
		o.value = r.Header.Get(transformTestHeader)
		o.mu.Unlock()
		w.WriteHeader(http.StatusOK)
	})
	if useTLS {
		o.Server = httptest.NewTLSServer(h)
	} else {
		o.Server = httptest.NewServer(h)
	}
	t.Cleanup(o.Close)
	return o
}

func (o *recordingOrigin) snapshot() (hit bool, value string) {
	o.mu.Lock()
	defer o.mu.Unlock()
	return o.hit, o.value
}

// fakeDial points dialUpstreamFn at a plain TCP dial to the origin's address,
// ignoring the verdict/host/dst/port pumpHTTP passed. That is the seam that
// lets a test stand in for the real dialUpstream (DNS resolution +
// CheckDialable) without a loopback test server tripping the SSRF guard that
// deliberately refuses 127.0.0.0/8 as a proxy destination (safeaddr.go) —
// correct for production traffic, an obstacle for a hermetic test.
func fakeDial(t *testing.T, addr string) {
	t.Helper()
	prev := dialUpstreamFn
	dialUpstreamFn = func(egresspolicy.Verdict, string, netip.AddrPort, int) (net.Conn, error) {
		return net.Dial("tcp", addr)
	}
	t.Cleanup(func() { dialUpstreamFn = prev })
}

// fakeReorigination points reoriginateTLSFn at the exact handshake production
// performs — real certificate verification, no InsecureSkipVerify — except
// against a root pool that trusts the test server's self-signed leaf instead
// of the host's system roots.
func fakeReorigination(t *testing.T, cert *x509.Certificate) {
	t.Helper()
	pool := x509.NewCertPool()
	pool.AddCert(cert)
	prev := reoriginateTLSFn
	reoriginateTLSFn = func(nc net.Conn, host string) (net.Conn, error) {
		tc := tls.Client(nc, &tls.Config{ServerName: host, RootCAs: pool, MinVersion: tls.VersionTLS12})
		if err := tc.Handshake(); err != nil {
			return nil, err
		}
		return tc, nil
	}
	t.Cleanup(func() { reoriginateTLSFn = prev })
}

// ruleEntry builds the *proxyEntry pumpHTTP needs, carrying a single
// transform rule for ruleHost. ca is deliberately nil: pumpHTTP is exercised
// directly here (the way handleHTTP/handleTLS would call it), so nothing in
// these tests touches the MITM certificate machinery.
func ruleEntry(t *testing.T, ruleHost string, headers map[string]string) *proxyEntry {
	t.Helper()
	pol, err := egresspolicy.Parse(egresspolicy.Wire{
		V: 2, Proxy: true,
		Rules: []egresspolicy.Rule{{Host: ruleHost, Headers: headers}},
	})
	if err != nil {
		t.Fatalf("parse policy: %v", err)
	}
	return &proxyEntry{sandboxID: "sbx_transform_test", policy: pol}
}

// runPumpHTTP drives one request through pumpHTTP over a net.Pipe, mimicking
// how a redirected sandbox connection arrives (origin-form request line, Host
// header identifies the target — never an explicit CONNECT/absolute-URI
// proxy). Returns the response read back on the guest side, and its body: a
// refusal's body is written by the proxy itself and so is one of the few
// places a value could be echoed back into the sandbox, which makes it worth
// asserting on rather than discarding.
func runPumpHTTP(t *testing.T, ent *proxyEntry, pinnedHost string, port int, sniHeaders map[string]string, reqHost string) (*http.Response, string) {
	t.Helper()
	guestSide, proxySide := net.Pipe()
	dst := netip.AddrPortFrom(netip.MustParseAddr("203.0.113.10"), uint16(port)) // TEST-NET-3: never actually dialed, dialUpstreamFn is faked

	done := make(chan struct{})
	go func() {
		defer close(done)
		pumpHTTP(proxySide, ent, egresspolicy.VerdictAllowByCIDR, pinnedHost, dst, port, sniHeaders)
	}()

	req, err := http.NewRequest(http.MethodGet, "/", nil)
	if err != nil {
		t.Fatalf("build request: %v", err)
	}
	req.Host = reqHost
	writeErr := make(chan error, 1)
	go func() { writeErr <- req.Write(guestSide) }()

	br := bufio.NewReader(guestSide)
	resp, err := http.ReadResponse(br, req)
	if err != nil {
		t.Fatalf("read response: %v", err)
	}
	if err := <-writeErr; err != nil {
		t.Fatalf("write request: %v", err)
	}
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read response body: %v", err)
	}
	resp.Body.Close()

	_ = guestSide.Close()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatalf("pumpHTTP did not return after the guest connection closed")
	}
	return resp, string(body)
}

// TestPlainTransformAppliedOnPlaintext is the REGRESSION FENCE for existing
// tenants. A rule whose values carry no placeholder is an ordinary tenant
// transform — a `X-Env: staging`, an API version pin — and applying it on :80
// is behaviour this proxy has always had. The org-secrets work must not take
// it away: the sandbox holds no credential, the value is one the tenant chose
// and can read back from GET /v1/sandboxes/$ID/network, and there is nothing
// here for a 426 to protect.
//
// Fails against the blanket guard this replaces (`len(headers) > 0 && port !=
// 443`), which answers 426 and never dials.
func TestPlainTransformAppliedOnPlaintext(t *testing.T) {
	origin := newRecordingOrigin(t, false)
	fakeDial(t, origin.Listener.Addr().String())

	ent := ruleEntry(t, "example.com", map[string]string{transformTestHeader: "ordinary-static-value"})

	resp, _ := runPumpHTTP(t, ent, "" /* pinnedHost, as handleHTTP always passes */, 80, nil, "example.com")

	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200 — an ordinary transform on :80 is a pre-existing feature and must still apply", resp.StatusCode)
	}
	hit, value := origin.snapshot()
	if !hit {
		t.Fatalf("origin was never dialed — the request carried no credential and must not have been refused")
	}
	if value != "ordinary-static-value" {
		t.Fatalf("origin saw %s=%q, want the transformed value", transformTestHeader, value)
	}
}

// TestSecretTransformRefusedOnPlaintext is the other half. The same rule
// shape, but the value carries a placeholder — the control plane's own marker
// that this header resolves to a credential — and :80 is a cleartext wire, so
// it is refused before the origin is dialed at all.
//
// The refusal is deliberately redundant: substituteRequest independently
// returns (0,0) on port != 443, so even reaching the origin would send the
// bare placeholder rather than the credential. This asserts neither leaves —
// not to the origin, and not back into the sandbox through the error body.
//
// Fails against the naive over-correction for the regression above (dropping
// the guard entirely, or gating it on `len(headers) > 0 && port != 443 &&
// false`), which dials the plaintext origin with pt_secret_… on the wire.
func TestSecretTransformRefusedOnPlaintext(t *testing.T) {
	origin := newRecordingOrigin(t, false)
	fakeDial(t, origin.Listener.Addr().String())

	ent := ruleEntry(t, "example.com", map[string]string{
		transformTestHeader: "Bearer " + transformTestPlaceholder,
	})

	resp, body := runPumpHTTP(t, ent, "", 80, nil, "example.com")

	if resp.StatusCode != http.StatusUpgradeRequired {
		t.Fatalf("status = %d, want %d (Upgrade Required)", resp.StatusCode, http.StatusUpgradeRequired)
	}
	if got := resp.Header.Get("X-Platinum-Egress"); got != "blocked" {
		t.Fatalf("X-Platinum-Egress = %q, want %q", got, "blocked")
	}
	if hit, value := origin.snapshot(); hit {
		t.Fatalf("origin was dialed at all (value=%q) — a credential-carrying transform must be refused BEFORE the upstream connection, not stripped after", value)
	}
	if strings.Contains(body, transformTestPlaceholder) {
		t.Fatalf("the refusal body echoed the placeholder back to the guest: %q", body)
	}
}

// TestTransformAppliedOnTLS proves the guard is port-scoped, not a blanket
// removal of the feature: the identical rule, on port 443 (handleTLS's
// transform branch — pinnedHost is always the SNI there, matching
// production), still reaches the origin.
func TestTransformAppliedOnTLS(t *testing.T) {
	origin := newRecordingOrigin(t, true)
	fakeDial(t, origin.Listener.Addr().String())
	fakeReorigination(t, origin.Certificate())

	headers := map[string]string{transformTestHeader: "sekrit-value"}
	ent := ruleEntry(t, "example.com", headers)

	// handleTLS resolves the rule once (via RuleFor) and passes it in as
	// sniHeaders; pumpHTTP does not re-look-up when pinnedHost != "".
	resp, _ := runPumpHTTP(t, ent, "example.com" /* pinnedHost = SNI */, 443, headers, "example.com")

	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200", resp.StatusCode)
	}
	hit, value := origin.snapshot()
	if !hit {
		t.Fatalf("origin was never dialed")
	}
	if value != "sekrit-value" {
		t.Fatalf("origin saw %s=%q, want the injected value", transformTestHeader, value)
	}
}

// TestSecretTransformOnTLSIsNotRefusedByThePortGuard pins the :443 side of the
// placeholder case. The port guard must not fire here — a credential on a
// TLS-terminated connection is the whole feature — so this request goes on to
// the secrets path instead, where an UNARMED sandbox fails closed with a 503
// and the bare placeholder still never reaches the origin. (The armed end of
// that path, where the credential is substituted and delivered, is
// TestArmedSubstitutionReachesTheOrigin in egresssecrets_test.go.)
//
// A 426 here would mean the guard had been written port-blind; a 200 with the
// placeholder at the origin would mean the fail-closed gate behind it had gone.
func TestSecretTransformOnTLSIsNotRefusedByThePortGuard(t *testing.T) {
	origin := newRecordingOrigin(t, true)
	fakeDial(t, origin.Listener.Addr().String())
	fakeReorigination(t, origin.Certificate())

	headers := map[string]string{transformTestHeader: "Bearer " + transformTestPlaceholder}
	ent := ruleEntry(t, "example.com", headers)

	resp, body := runPumpHTTP(t, ent, "example.com", 443, headers, "example.com")

	if resp.StatusCode == http.StatusUpgradeRequired {
		t.Fatalf("status = 426 — the plaintext guard fired on :443, where a credential in a header is exactly what is allowed")
	}
	if resp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("status = %d, want 503 — nothing is armed, so the secrets gate must fail closed", resp.StatusCode)
	}
	if hit, value := origin.snapshot(); hit {
		t.Fatalf("origin was dialed with %s=%q — an unresolved placeholder must never reach the wire", transformTestHeader, value)
	}
	if strings.Contains(body, transformTestPlaceholder) {
		t.Fatalf("the refusal body echoed the placeholder back to the guest: %q", body)
	}
}

// TestNoRuleOnPlaintextUnaffected proves a host with NO matching transform
// rule on port 80 is not touched by the guard — domain filtering / plain
// proxying on :80 must keep working exactly as before.
func TestNoRuleOnPlaintextUnaffected(t *testing.T) {
	origin := newRecordingOrigin(t, false)
	fakeDial(t, origin.Listener.Addr().String())

	// The policy carries a rule, but for a DIFFERENT host than the request
	// below targets — RuleFor(host) must come back empty for this request.
	ent := ruleEntry(t, "example.com", map[string]string{transformTestHeader: "sekrit-value"})

	resp, _ := runPumpHTTP(t, ent, "", 80, nil, "no-rule.invalid")

	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200 — a host with no transform rule must pass straight through", resp.StatusCode)
	}
	hit, value := origin.snapshot()
	if !hit {
		t.Fatalf("origin was never dialed — an unrelated host's traffic must not be blocked by another host's rule")
	}
	if value != "" {
		t.Fatalf("origin saw %s=%q, want no header — this host has no rule", transformTestHeader, value)
	}
}
