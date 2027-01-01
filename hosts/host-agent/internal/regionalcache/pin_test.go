package regionalcache

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"fmt"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

func serverPin(t *testing.T, srv *httptest.Server) SPKIPin {
	t.Helper()
	cert := srv.Certificate()
	if cert == nil {
		t.Fatal("test server has no TLS certificate")
	}
	return sha256.Sum256(cert.RawSubjectPublicKeyInfo)
}

// newDistinctTLSServer starts an httptest server with its OWN freshly
// generated self-signed cert, instead of the single hardcoded cert
// httptest.NewTLSServer reuses across every caller by default. Two calls to
// this function are guaranteed to produce two different SPKI values, which
// TestClientPinnedEndpointDoesNotShareTransportAcrossEndpoints depends on.
func newDistinctTLSServer(t *testing.T, handler http.Handler) *httptest.Server {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(1),
		Subject:      pkix.Name{CommonName: "regionalcache-test"},
		NotBefore:    time.Now().Add(-time.Hour),
		NotAfter:     time.Now().Add(time.Hour),
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		IPAddresses:  []net.IP{net.ParseIP("127.0.0.1")},
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewUnstartedServer(handler)
	srv.TLS = &tls.Config{Certificates: []tls.Certificate{{Certificate: [][]byte{der}, PrivateKey: key}}}
	srv.StartTLS()
	return srv
}

func TestParseSPKIPinRejectsWrongLengthAndNonHex(t *testing.T) {
	valid := strings.Repeat("ab", 32) // 64 hex chars
	if _, err := ParseSPKIPin(valid); err != nil {
		t.Fatalf("valid pin rejected: %v", err)
	}
	for _, tt := range []struct {
		name string
		pin  string
	}{
		{"empty", ""},
		{"too short", strings.Repeat("a", 63)},
		{"too long", strings.Repeat("a", 65)},
		{"non-hex", strings.Repeat("z", 64)},
		{"uppercase non-hex-adjacent", "G" + strings.Repeat("a", 63)},
		{"internal whitespace", strings.Repeat("a", 32) + " " + strings.Repeat("a", 31)},
	} {
		t.Run(tt.name, func(t *testing.T) {
			if _, err := ParseSPKIPin(tt.pin); err == nil {
				t.Fatalf("ParseSPKIPin(%q) accepted a malformed pin", tt.pin)
			}
		})
	}
}

func TestParseSPKIPinTrimsSurroundingWhitespaceOnly(t *testing.T) {
	valid := strings.Repeat("ab", 32)
	pin, err := ParseSPKIPin("\t" + valid + "\n")
	if err != nil {
		t.Fatalf("trimmable whitespace rejected: %v", err)
	}
	want, _ := ParseSPKIPin(valid)
	if pin != want {
		t.Fatal("trimmed pin does not match the untrimmed decode")
	}
}

// TestClientPinnedEndpointRejectsMismatchedCert is the core negative case:
// an endpoint presenting a certificate whose SPKI does not match any pin in
// the accepted set must fail the dial outright, not fail open to whatever
// the system trust store thinks of a self-signed cert (which would reject it
// anyway, but for the wrong reason — this proves OUR verifier is what's
// rejecting it, by using a pin that is well-formed but simply wrong).
func TestClientPinnedEndpointRejectsMismatchedCert(t *testing.T) {
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte("should never be reached"))
	}))
	defer srv.Close()

	wrongPin, err := ParseSPKIPin(strings.Repeat("11", 32))
	if err != nil {
		t.Fatal(err)
	}
	c := newTestClient(t, Config{
		Endpoints:   []Endpoint{{URL: srv.URL, Pins: []SPKIPin{wrongPin}}},
		BearerToken: "secret",
	})
	if _, err := c.Get(context.Background(), testSHA); err == nil {
		t.Fatal("Get succeeded against a cert that does not match the pinned SPKI")
	}
}

// TestClientPinnedEndpointAcceptsMatchingCert is the positive twin: the
// correct pin must still let the dial through despite InsecureSkipVerify —
// proving the custom verifier is actually doing the checking, not silently
// accepting everything.
func TestClientPinnedEndpointAcceptsMatchingCert(t *testing.T) {
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte("pinned-ok"))
	}))
	defer srv.Close()

	c := newTestClient(t, Config{
		Endpoints:   []Endpoint{{URL: srv.URL, Pins: []SPKIPin{serverPin(t, srv)}}},
		BearerToken: "secret",
	})
	got, err := c.Get(context.Background(), testSHA)
	if err != nil || string(got) != "pinned-ok" {
		t.Fatalf("got=%q err=%v", got, err)
	}
}

// TestClientPinnedEndpointAcceptsRotationSet proves a two-member pin set
// (old + new) verifies against a cert matching either member, which is what
// lets a key rotation ship before every host's 5s topology cache has picked
// up the new pin.
func TestClientPinnedEndpointAcceptsRotationSet(t *testing.T) {
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte("rotated-ok"))
	}))
	defer srv.Close()

	oldPin, err := ParseSPKIPin(strings.Repeat("22", 32))
	if err != nil {
		t.Fatal(err)
	}
	c := newTestClient(t, Config{
		Endpoints:   []Endpoint{{URL: srv.URL, Pins: []SPKIPin{oldPin, serverPin(t, srv)}}},
		BearerToken: "secret",
	})
	got, err := c.Get(context.Background(), testSHA)
	if err != nil || string(got) != "rotated-ok" {
		t.Fatalf("got=%q err=%v", got, err)
	}
}

// TestClientPinnedEndpointDoesNotShareTransportAcrossEndpoints is a direct
// check on the "one Transport per endpoint" requirement: two endpoints with
// different pin sets must not somehow end up sharing verification state.
func TestClientPinnedEndpointDoesNotShareTransportAcrossEndpoints(t *testing.T) {
	good := newDistinctTLSServer(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte("good"))
	}))
	defer good.Close()
	other := newDistinctTLSServer(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte("other"))
	}))
	defer other.Close()

	c := newTestClient(t, Config{
		Endpoints: []Endpoint{
			{URL: good.URL, Pins: []SPKIPin{serverPin(t, good)}},
			// other's endpoint is pinned to good's key on purpose: if the two
			// endpoints shared a tls.Config/Transport keyed by address (the
			// shape this design explicitly rejects), this would wrongly
			// verify against whichever pin happened to be installed last
			// instead of failing this endpoint's own dial.
			{URL: other.URL, Pins: []SPKIPin{serverPin(t, good)}},
		},
		BearerToken:  "secret",
		MaxReadNodes: 2,
	})
	if len(c.endpoints) != 2 {
		t.Fatalf("endpoints = %d, want 2", len(c.endpoints))
	}
	goodEP, otherEP := c.endpoints[0], c.endpoints[1]
	if goodEP.base.Host != good.Listener.Addr().String() {
		goodEP, otherEP = otherEP, goodEP
	}
	if blob, status, err := c.getOne(context.Background(), goodEP, testSHA); err != nil || status != http.StatusOK || string(blob) != "good" {
		t.Fatalf("good endpoint (own pin): blob=%q status=%d err=%v", blob, status, err)
	}
	if _, _, err := c.getOne(context.Background(), otherEP, testSHA); err == nil {
		t.Fatal("endpoint pinned to a foreign key should have failed its own TLS dial")
	}
}

// A restore's chunk GETs to one cache node must spread over several HTTP/1.1
// connections, never multiplex onto one HTTP/2 connection (http1Only): on
// prod that one connection capped every restore at ~256 MB/s per node. The
// server here offers h2, as cache-agent's ServeTLS does, and holds each GET
// until eight are in flight at once.
func TestPinnedEndpointSpreadsConcurrentGetsOverHTTP1Connections(t *testing.T) {
	const parallel = 8
	var mu sync.Mutex
	protos := map[string]int{}
	conns := 0
	arrived := make(chan struct{}, parallel)
	release := make(chan struct{})
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		protos[r.Proto]++
		mu.Unlock()
		arrived <- struct{}{}
		select {
		case <-release:
		case <-time.After(5 * time.Second):
		}
		_, _ = w.Write([]byte("chunk"))
	}))
	srv.EnableHTTP2 = true
	srv.Config.ConnState = func(_ net.Conn, s http.ConnState) {
		if s == http.StateNew {
			mu.Lock()
			conns++
			mu.Unlock()
		}
	}
	srv.StartTLS()
	defer srv.Close()

	c := newTestClient(t, Config{
		Endpoints:   []Endpoint{{URL: srv.URL, Pins: []SPKIPin{serverPin(t, srv)}}},
		BearerToken: "secret",
	})
	var wg sync.WaitGroup
	errs := make(chan error, parallel)
	for i := 0; i < parallel; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if got, err := c.Get(context.Background(), testSHA); err != nil || string(got) != "chunk" {
				errs <- fmt.Errorf("got=%q err=%v", got, err)
			}
		}()
	}
	for i := 0; i < parallel; i++ {
		select {
		case <-arrived:
		case <-time.After(5 * time.Second):
			close(release)
			t.Fatalf("only %d of %d GETs reached the server at once: they are serialized", i, parallel)
		}
	}
	close(release)
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatal(err)
	}
	mu.Lock()
	defer mu.Unlock()
	if protos["HTTP/1.1"] != parallel || len(protos) != 1 {
		t.Fatalf("every GET must arrive as HTTP/1.1, got %v", protos)
	}
	if conns < parallel {
		t.Fatalf("%d concurrent GETs used %d connections; they must not share one", parallel, conns)
	}
}
