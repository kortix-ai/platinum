package main

import (
	"context"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"testing"
)

// PT_CP_DIAL_ADDR sends the control plane's own connections to its origin and
// leaves every other destination, and a dead origin, to normal resolution.
// See cp_direct.go.

func namedServer(t *testing.T, name string) *httptest.Server {
	t.Helper()
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { io.WriteString(w, name) }))
	t.Cleanup(s.Close)
	return s
}

// withControlPlane points cpURL and cpDialAddr at test values for one test.
func withControlPlane(t *testing.T, url, dial string) {
	t.Helper()
	prevURL, prevDial := cpURL, cpDialAddr
	t.Cleanup(func() { cpURL, cpDialAddr = prevURL, prevDial })
	cpURL, cpDialAddr = url, dial
}

// edgeTransport resolves the control plane's name to edge, as DNS does for the
// proxied name, and dials everything else as given.
func edgeTransport(edge string) *http.Transport {
	t := http.DefaultTransport.(*http.Transport).Clone()
	d := &net.Dialer{}
	t.DialContext = func(ctx context.Context, network, addr string) (net.Conn, error) {
		if addr == "cp.invalid:8080" {
			addr = edge
		}
		return d.DialContext(ctx, network, addr)
	}
	return t
}

func get(t *testing.T, tr *http.Transport, url string) string {
	t.Helper()
	resp, err := (&http.Client{Transport: tr}).Get(url)
	if err != nil {
		t.Fatalf("GET %s: %v", url, err)
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	return string(b)
}

func TestCPDialTarget(t *testing.T) {
	for in, want := range map[string]string{
		"https://api.platinum.dev":      "api.platinum.dev:443",
		"https://api.platinum.dev/":     "api.platinum.dev:443",
		"http://127.0.0.1:3000":         "127.0.0.1:3000",
		"http://cp.internal":            "cp.internal:80",
		"https://cp.example:8443/v1/x":  "cp.example:8443",
		"not a url with no host at all": "",
	} {
		if got := cpDialTarget(in); got != want {
			t.Errorf("cpDialTarget(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestCPDirectDialSendsOnlyTheControlPlaneToTheOrigin(t *testing.T) {
	origin, edge, other := namedServer(t, "origin"), namedServer(t, "edge"), namedServer(t, "other")
	withControlPlane(t, "http://cp.invalid:8080", origin.Listener.Addr().String())
	tr := withCPDirectDial(edgeTransport(edge.Listener.Addr().String()))
	if got := get(t, tr, "http://cp.invalid:8080/health"); got != "origin" {
		t.Fatalf("control plane request answered by %q, want the origin", got)
	}
	if got := get(t, tr, other.URL); got != "other" {
		t.Fatalf("another destination answered by %q: only the control plane's host:port may be redirected", got)
	}
}

func TestCPDirectDialFallsBackToTheResolvedNameWhenTheOriginIsDown(t *testing.T) {
	edge := namedServer(t, "edge")
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	dead := ln.Addr().String()
	ln.Close() // nothing listens there any more: a moved or stopped origin
	withControlPlane(t, "http://cp.invalid:8080", dead)
	tr := withCPDirectDial(edgeTransport(edge.Listener.Addr().String()))
	if got := get(t, tr, "http://cp.invalid:8080/health"); got != "edge" {
		t.Fatalf("with the origin down the request was answered by %q, want the edge", got)
	}
}

func TestCPDirectDialIsOffWithoutTheSetting(t *testing.T) {
	edge := namedServer(t, "edge")
	withControlPlane(t, "http://cp.invalid:8080", "")
	tr := withCPDirectDial(edgeTransport(edge.Listener.Addr().String()))
	if got := get(t, tr, "http://cp.invalid:8080/health"); got != "edge" {
		t.Fatalf("unset PT_CP_DIAL_ADDR still redirected the control plane (answered by %q)", got)
	}
}
