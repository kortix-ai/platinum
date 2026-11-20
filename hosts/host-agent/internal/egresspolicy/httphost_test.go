package egresspolicy

import (
	"bufio"
	"net/http"
	"strings"
	"testing"
)

// parseReq builds a request from a raw HTTP/1.1 message, so the tests exercise
// the same net/http parsing the proxy does rather than a hand-built struct.
func parseReq(t *testing.T, raw string) *http.Request {
	t.Helper()
	req, err := http.ReadRequest(bufio.NewReader(strings.NewReader(raw)))
	if err != nil {
		t.Fatalf("ReadRequest(%q): %v", raw, err)
	}
	return req
}

func TestRequestHostOriginForm(t *testing.T) {
	for raw, want := range map[string]string{
		"GET / HTTP/1.1\r\nHost: api.example.com\r\n\r\n":      "api.example.com",
		"GET / HTTP/1.1\r\nHost: API.Example.COM\r\n\r\n":      "api.example.com",
		"GET / HTTP/1.1\r\nHost: api.example.com:8080\r\n\r\n": "api.example.com",
		"GET /p?q=1 HTTP/1.1\r\nHost: a.b.example.com\r\n\r\n": "a.b.example.com",
		"POST / HTTP/1.1\r\nHost: api.example.com.\r\n\r\n":    "api.example.com",
	} {
		if got := RequestHost(parseReq(t, raw)); got != want {
			t.Fatalf("%q → %q, want %q", raw, got, want)
		}
	}
}

// TestAbsoluteFormDecidedHostIsTheHostSentUpstream pins the property that
// actually closes proxy request smuggling.
//
// An absolute request line carries a second authority alongside the Host
// header, and the attack is to have the proxy FILTER on one while the origin
// ACTS on the other. net/http forecloses the divergence rather than reporting
// it: for an absolute-form line it sets req.Host from the URL and deletes the
// Host header outright, so by the time the proxy sees the request there is only
// one value left. The Host header is not recoverable, which is why the proxy
// cannot (and need not) compare them.
//
// The invariant that matters is therefore not "detect the disagreement" but
// "the host we decided on is the host we send". That is what this asserts, on a
// real serialized request, so a future refactor that reintroduced a second
// source of truth would fail here.
func TestAbsoluteFormDecidedHostIsTheHostSentUpstream(t *testing.T) {
	for _, raw := range []string{
		"GET http://api.example.com/p HTTP/1.1\r\nHost: api.example.com\r\n\r\n",
		"GET http://evil.com/p HTTP/1.1\r\nHost: api.example.com\r\n\r\n",
		"GET http://api.example.com/p HTTP/1.1\r\nHost: evil.com\r\n\r\n",
		"GET http://api.example.com:8080/p HTTP/1.1\r\nHost: api.example.com\r\n\r\n",
		"GET /p HTTP/1.1\r\nHost: api.example.com\r\n\r\n",
	} {
		req := parseReq(t, raw)
		decided := RequestHost(req)
		if decided == "" {
			t.Fatalf("%q: no host resolved", raw)
		}
		// Serialize exactly as the proxy does before forwarding.
		var sb strings.Builder
		req.RequestURI = ""
		if err := req.Write(&sb); err != nil {
			t.Fatalf("%q: write: %v", raw, err)
		}
		sent := parseReq(t, strings.Replace(sb.String(), "HTTP/1.1\r\n", "HTTP/1.1\r\n", 1))
		if got := RequestHost(sent); got != decided {
			t.Fatalf("%q: decided on %q but sent Host %q — filter/act divergence", raw, decided, got)
		}
	}
}

func TestRequestHostRefusesNonHostnames(t *testing.T) {
	for _, raw := range []string{
		"GET / HTTP/1.1\r\nHost: \r\n\r\n",
		"GET / HTTP/1.1\r\nHost: evil.com@api.example.com\r\n\r\n", // userinfo smuggling
		"GET / HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n",                // an address is not a domain match
		"GET / HTTP/1.1\r\nHost: -bad.example.com\r\n\r\n",
		"GET / HTTP/1.1\r\nHost: exämple.com\r\n\r\n",
	} {
		if got := RequestHost(parseReq(t, raw)); got != "" {
			t.Fatalf("%q resolved to %q — must refuse", raw, got)
		}
	}
}

func TestStripPort(t *testing.T) {
	for in, want := range map[string]string{
		"example.com":     "example.com",
		"example.com:443": "example.com",
		"example.com:":    "example.com",
		"[::1]:8080":      "[::1]",
		"  example.com  ": "example.com",
	} {
		if got := StripPort(in); got != want {
			t.Fatalf("StripPort(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestApplyTransformSetsNotAdds(t *testing.T) {
	req := parseReq(t, "GET / HTTP/1.1\r\nHost: a.com\r\nX-H: original\r\n\r\n")
	req.Header.Add("X-H", "second")
	ApplyTransform(req.Header, map[string]string{"X-H": "injected", "X-New": "v"})
	if got := req.Header.Values("X-H"); len(got) != 1 || got[0] != "injected" {
		t.Fatalf("X-H = %v, want exactly [injected] — Add would leave a second value", got)
	}
	if req.Header.Get("X-New") != "v" {
		t.Fatal("new header not set")
	}
	// A transform must not disturb anything it does not name.
	if req.Header.Get("Host") != "" && req.Host != "a.com" {
		t.Fatal("Host disturbed")
	}
}

// TestTransformCannotForgeHeadersThroughPolicy is the end-to-end statement of
// the smuggling guard: a value that would break framing never reaches
// ApplyTransform, because Parse refuses to build a policy containing it.
func TestTransformCannotForgeHeadersThroughPolicy(t *testing.T) {
	_, err := Parse(Wire{V: 2, Proxy: true, Rules: []Rule{{
		Host:    "a.com",
		Headers: map[string]string{"X-H": "v\r\nX-Admin: 1"},
	}}})
	if err == nil {
		t.Fatal("a CRLF header value must be rejected at policy-parse time")
	}
}

// TestRequestAddressRecognizesOnlyAnIPLiteral pins the half of the :80 decision
// a request made by IP takes. RequestHost refuses such a request (an address is
// not a domain), and before RequestAddress the proxy answered it 400 "missing
// Host header" whatever the policy said, so `curl http://<allowed address>/`
// failed on every sandbox whose policy arms the proxy.
func TestRequestAddressRecognizesOnlyAnIPLiteral(t *testing.T) {
	for raw, want := range map[string]string{
		"GET / HTTP/1.1\r\nHost: 8.8.8.8\r\n\r\n":                        "8.8.8.8",
		"GET / HTTP/1.1\r\nHost: 203.0.113.7:8080\r\n\r\n":               "203.0.113.7",
		"GET http://203.0.113.7/p HTTP/1.1\r\nHost: 203.0.113.7\r\n\r\n": "203.0.113.7",
		"GET http://203.0.113.7/p HTTP/1.1\r\n\r\n":                      "203.0.113.7",
		"GET / HTTP/1.1\r\nHost: [2001:db8::1]:80\r\n\r\n":               "2001:db8::1",
		"GET / HTTP/1.1\r\nHost: [::ffff:8.8.8.8]\r\n\r\n":               "8.8.8.8",
		// Absolute form: net/http keeps only the URL's authority and sends that
		// as Host (see TestAbsoluteFormDecidedHostIsTheHostSentUpstream).
		"GET http://8.8.8.8/ HTTP/1.1\r\nHost: 9.9.9.9\r\n\r\n": "8.8.8.8",
	} {
		req := parseReq(t, raw)
		got, ok := RequestAddress(req)
		if !ok || got.String() != want {
			t.Errorf("%q → %v %v, want %s", raw, got, ok, want)
		}
		if h := RequestHost(req); h != "" {
			t.Errorf("%q: RequestHost = %q; an address must never reach the domain matcher", raw, h)
		}
	}
	for _, raw := range []string{
		"GET / HTTP/1.1\r\nHost: api.example.com\r\n\r\n",
		"GET / HTTP/1.1\r\nHost: \r\n\r\n",
		"GET / HTTP/1.1\r\nHost: evil.com@8.8.8.8\r\n\r\n",
		"GET / HTTP/1.1\r\nHost: 8.8.8.8@evil.com\r\n\r\n",
		"GET / HTTP/1.1\r\nHost: 0x7f.1\r\n\r\n",
		"GET / HTTP/1.1\r\nHost: 010.0.0.1\r\n\r\n",
		"GET / HTTP/1.1\r\nHost: [fe80::1%25eth0]\r\n\r\n",
	} {
		req, err := http.ReadRequest(bufio.NewReader(strings.NewReader(raw)))
		if err != nil {
			continue // net/http refused it outright, which is also a refusal
		}
		if got, ok := RequestAddress(req); ok {
			t.Errorf("%q → %v, want no address", raw, got)
		}
	}
}
