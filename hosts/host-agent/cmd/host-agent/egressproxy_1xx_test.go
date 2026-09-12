package main

// Unit tests for pumpHTTP's handling of 1xx informational responses
// (egressproxy.go).
//
// ── The bug ──────────────────────────────────────────────────────────────
// pumpHTTP read the upstream response with a single http.ReadResponse call.
// That function returns whatever message is next on the wire, 1xx included —
// the loop that hides informational responses from ordinary Go clients lives
// in net/http.Transport, not in ReadResponse. So a `100 Continue` (answering
// a guest's Expect:) or a `103 Early Hints` (ordinary CDN traffic) was
// returned as THE response, forwarded to the guest as final, and the real
// response stayed queued on the upstream reader — leaving every later
// response on that kept-alive connection off by one. Request N was answered
// with the response to request N-1.
//
// The pairing test below is the one that pins the actual regression; the rest
// pin the pieces of the fix (forward-don't-swallow, the bound, and that 101 —
// 1xx by number only — is still terminal and still splices).
//
// ── Why these run off-network ────────────────────────────────────────────
// Same seam as egressproxy_transform_test.go: dialUpstreamFn is swapped for a
// dial to a local scripted origin, so no root, no bridge and no Internet.
// The origin here writes RAW bytes rather than being an httptest.Server —
// net/http's server will not put a bare 1xx on the wire on demand, and a
// malformed one (a 1xx carrying a Content-Length) is exactly what needs
// testing.

import (
	"bufio"
	"bytes"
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

// testGuestHost is the Host every request below carries. It matches no
// transform rule, so these connections take the plain proxy path on :80.
const testGuestHost = "cdn.invalid"

const finalBody = "hello-from-origin"

func finalResponse(answers string) string {
	return "HTTP/1.1 200 OK\r\n" +
		fmt.Sprintf("Content-Length: %d\r\n", len(finalBody)) +
		"X-Answers: " + answers + "\r\n" +
		"\r\n" + finalBody
}

// ── scripted origin ─────────────────────────────────────────────────────────

// scriptedOrigin is a fake upstream that speaks raw bytes. reply is called
// once per request it reads on a connection and returns false to stop reading
// further requests on that connection (the 101 case, which takes the socket
// over for something that is no longer HTTP).
type scriptedOrigin struct {
	addr  string
	mu    sync.Mutex
	seen  []string // request lines, in the order the origin read them
	conns int      // connections accepted, so keep-alive reuse can be asserted
}

func newScriptedOrigin(t *testing.T, reply func(n int, req *http.Request, br *bufio.Reader, c net.Conn) bool) *scriptedOrigin {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	t.Cleanup(func() { _ = ln.Close() })
	o := &scriptedOrigin{addr: ln.Addr().String()}
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			o.mu.Lock()
			o.conns++
			o.mu.Unlock()
			go func() {
				defer c.Close()
				_ = c.SetDeadline(time.Now().Add(30 * time.Second))
				br := bufio.NewReader(c)
				for n := 0; ; n++ {
					req, err := http.ReadRequest(br)
					if err != nil {
						return
					}
					// Drain so the next request starts at a message boundary.
					_, _ = io.Copy(io.Discard, req.Body)
					o.mu.Lock()
					o.seen = append(o.seen, req.Method+" "+req.URL.Path)
					o.mu.Unlock()
					if !reply(n, req, br, c) {
						return
					}
				}
			}()
		}
	}()
	return o
}

func (o *scriptedOrigin) requests() []string {
	o.mu.Lock()
	defer o.mu.Unlock()
	return append([]string(nil), o.seen...)
}

func (o *scriptedOrigin) connections() int {
	o.mu.Lock()
	defer o.mu.Unlock()
	return o.conns
}

// ── guest side ──────────────────────────────────────────────────────────────

// pumpRig is one guest connection with pumpHTTP running on the other end of a
// net.Pipe, exactly as handleHTTP would drive it for a redirected :80
// connection (pinnedHost "", no SNI headers).
type pumpRig struct {
	guest net.Conn
	br    *bufio.Reader
	done  chan struct{}
}

func startPump(t *testing.T, originAddr string) *pumpRig {
	t.Helper()
	prev := dialUpstreamFn
	dialUpstreamFn = func(egresspolicy.Verdict, string, netip.AddrPort, int) (net.Conn, error) {
		return net.Dial("tcp", originAddr)
	}
	t.Cleanup(func() { dialUpstreamFn = prev })

	// A policy that arms the proxy but carries a rule for a DIFFERENT host, so
	// every request below is allowed and untransformed — the ordinary :80
	// proxying path.
	ent := ruleEntry(t, "example.com", map[string]string{transformTestHeader: "sekrit-value"})

	guestSide, proxySide := net.Pipe()
	dst := netip.AddrPortFrom(netip.MustParseAddr("203.0.113.10"), 80) // TEST-NET-3: never dialled, dialUpstreamFn is faked
	rig := &pumpRig{guest: guestSide, br: bufio.NewReader(guestSide), done: make(chan struct{})}
	go func() {
		defer close(rig.done)
		pumpHTTP(proxySide, ent, egresspolicy.VerdictAllowByCIDR, "", dst, 80, nil)
	}()
	// A wedged proxy must fail the test, not hang it: net.Pipe honours
	// deadlines on both ends, so every guest read/write below is bounded.
	_ = guestSide.SetDeadline(time.Now().Add(20 * time.Second))
	t.Cleanup(func() {
		_ = guestSide.Close()
		select {
		case <-rig.done:
		case <-time.After(5 * time.Second):
			t.Errorf("pumpHTTP did not return after the guest connection closed")
		}
	})
	return rig
}

// send writes one origin-form request, the shape a redirected sandbox
// connection actually carries.
func (r *pumpRig) send(t *testing.T, path string) *http.Request {
	t.Helper()
	req, err := http.NewRequest(http.MethodGet, path, nil)
	if err != nil {
		t.Fatalf("build request %s: %v", path, err)
	}
	req.Host = testGuestHost
	if err := req.Write(r.guest); err != nil {
		t.Fatalf("write request %s: %v", path, err)
	}
	return req
}

// sendRaw writes a request byte for byte, for the shapes net/http will not
// produce (Request.Write always writes an HTTP/1.1 request line).
func (r *pumpRig) sendRaw(t *testing.T, raw string) {
	t.Helper()
	if _, err := io.WriteString(r.guest, raw); err != nil {
		t.Fatalf("write raw request: %v", err)
	}
}

// read returns every 1xx the proxy forwarded ahead of the final response,
// then the final response itself. Deliberately NOT http.Client: this test has
// to see the informational responses, which any real client hides.
func (r *pumpRig) read(t *testing.T, req *http.Request) (info []*http.Response, final *http.Response) {
	t.Helper()
	for i := 0; i < 1024; i++ {
		resp, err := http.ReadResponse(r.br, req)
		if err != nil {
			t.Fatalf("read response (after %d informational): %v", len(info), err)
		}
		if resp.StatusCode/100 == 1 && resp.StatusCode != http.StatusSwitchingProtocols {
			info = append(info, resp)
			continue
		}
		return info, resp
	}
	t.Fatalf("guest connection carried more than 1024 responses")
	return nil, nil
}

// readWithin is read() with a short deadline and no t.Fatalf: a guest left
// waiting for a response that was consumed as an informational one is a
// RESULT, not a reason to abandon the test — the next request is what shows
// the stream has shifted.
func (r *pumpRig) readWithin(t *testing.T, req *http.Request, d time.Duration) (*http.Response, bool) {
	t.Helper()
	_ = r.guest.SetReadDeadline(time.Now().Add(d))
	defer func() { _ = r.guest.SetReadDeadline(time.Now().Add(20 * time.Second)) }()
	for i := 0; i < 64; i++ {
		resp, err := http.ReadResponse(r.br, req)
		if err != nil {
			return nil, false
		}
		if resp.StatusCode/100 == 1 && resp.StatusCode != http.StatusSwitchingProtocols {
			continue
		}
		return resp, true
	}
	return nil, false
}

func statusCodes(resps []*http.Response) []int {
	out := make([]int, 0, len(resps))
	for _, r := range resps {
		out = append(out, r.StatusCode)
	}
	return out
}

func readBody(t *testing.T, resp *http.Response) string {
	t.Helper()
	defer resp.Body.Close()
	b, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read body: %v", err)
	}
	return string(b)
}

// ── tests ───────────────────────────────────────────────────────────────────

// TestPumpHTTPSkipsInformationalResponses proves the core of the fix: whatever
// 1xx an origin sends ahead of the real response, the guest's FINAL response
// is the real one, with its body and headers intact.
func TestPumpHTTPSkipsInformationalResponses(t *testing.T) {
	tests := []struct {
		name     string
		prelude  string // raw bytes the origin sends before the final response
		wantInfo []int  // 1xx codes the guest must be given, in order
	}{
		{
			name:     "no informational response",
			prelude:  "",
			wantInfo: nil,
		},
		{
			name:     "100 continue then the real response",
			prelude:  "HTTP/1.1 100 Continue\r\n\r\n",
			wantInfo: []int{100},
		},
		{
			name:     "103 early hints then the real response",
			prelude:  "HTTP/1.1 103 Early Hints\r\nLink: </style.css>; rel=preload; as=style\r\n\r\n",
			wantInfo: []int{103},
		},
		{
			name: "100 and 103 before the real response",
			prelude: "HTTP/1.1 100 Continue\r\n\r\n" +
				"HTTP/1.1 103 Early Hints\r\nLink: </app.js>; rel=preload; as=script\r\n\r\n",
			wantInfo: []int{100, 103},
		},
		{
			// A 1xx carries no body (RFC 9110 §15.2) and the proxy consumes
			// none, so a Content-Length on one is a lie. Relaying it would push
			// the very desync this fix removes onto the guest's parser instead.
			name:     "1xx carrying a bogus Content-Length",
			prelude:  "HTTP/1.1 103 Early Hints\r\nContent-Length: 7\r\nLink: </a.css>; rel=preload\r\n\r\n",
			wantInfo: []int{103},
		},
		{
			// No reason phrase. ReadResponse accepts it; relaying it verbatim
			// would put a status line with no SP after the code in front of a
			// guest that may be stricter than Go is.
			name:     "1xx with no reason phrase",
			prelude:  "HTTP/1.1 103\r\nLink: </b.css>; rel=preload\r\n\r\n",
			wantInfo: []int{103},
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			origin := newScriptedOrigin(t, func(n int, req *http.Request, br *bufio.Reader, c net.Conn) bool {
				_, _ = io.WriteString(c, tc.prelude+finalResponse(req.URL.Path))
				return true
			})
			rig := startPump(t, origin.addr)

			req := rig.send(t, "/one")
			info, final := rig.read(t, req)

			if got := statusCodes(info); !equalInts(got, tc.wantInfo) {
				t.Errorf("informational responses forwarded = %v, want %v", got, tc.wantInfo)
			}
			if final.StatusCode != http.StatusOK {
				t.Fatalf("final status = %d, want 200 — a 1xx must not be delivered as the response", final.StatusCode)
			}
			if got := final.Header.Get("X-Answers"); got != "/one" {
				t.Errorf("X-Answers = %q, want %q", got, "/one")
			}
			if got := readBody(t, final); got != finalBody {
				t.Errorf("body = %q, want %q", got, finalBody)
			}
			for _, r := range info {
				if got := r.Header.Get("Content-Length"); got != "" {
					t.Errorf("forwarded %d carries Content-Length: %s — a 1xx has no body", r.StatusCode, got)
				}
				if got := r.Header.Get("Transfer-Encoding"); got != "" {
					t.Errorf("forwarded %d carries Transfer-Encoding: %s — a 1xx has no body", r.StatusCode, got)
				}
			}
			// The Link header of a 103 is its whole point; a forwarded early
			// hint that lost it would be worse than not forwarding at all.
			for _, r := range info {
				if r.StatusCode == 103 && r.Header.Get("Link") == "" {
					t.Errorf("forwarded 103 lost its Link header")
				}
			}
		})
	}
}

// TestPumpHTTPKeepAliveResponsePairing is the regression test for the bug
// itself. Sequential requests on ONE guest connection, with a 1xx ahead of the
// FIRST origin response only: response N must answer request N.
//
// Pre-fix this reports exactly what went wrong, which is the point of writing
// it this way rather than as three independent assertions:
//
//	requests [/one /two /three] were answered with the responses to
//	[<no response> /one /two] — the upstream reader is off by one
func TestPumpHTTPKeepAliveResponsePairing(t *testing.T) {
	origin := newScriptedOrigin(t, func(n int, req *http.Request, br *bufio.Reader, c net.Conn) bool {
		if n == 0 {
			// Only the FIRST response is preceded by an informational one:
			// that is what puts the stream one message ahead of the guest.
			_, _ = io.WriteString(c, "HTTP/1.1 103 Early Hints\r\nLink: </one.css>; rel=preload\r\n\r\n")
		}
		_, _ = io.WriteString(c, finalResponse(req.URL.Path))
		return true
	})
	rig := startPump(t, origin.addr)

	// Every origin response echoes the path it answers, so the guest's view of
	// the exchange is directly comparable to the requests it made. A request
	// left unanswered is recorded rather than fatal: pre-fix the FIRST request
	// gets no final response at all (its 200 is still queued upstream) and the
	// shift only becomes visible on the next one.
	paths := []string{"/one", "/two", "/three"}
	var answered []string
	for _, path := range paths {
		req := rig.send(t, path)
		final, ok := rig.readWithin(t, req, 3*time.Second)
		if !ok {
			answered = append(answered, "<no response>")
			continue
		}
		if final.StatusCode != http.StatusOK {
			t.Fatalf("%s: status = %d, want 200", path, final.StatusCode)
		}
		answered = append(answered, final.Header.Get("X-Answers"))
		if got := readBody(t, final); got != finalBody {
			t.Fatalf("%s: body = %q, want %q", path, got, finalBody)
		}
	}
	if !equalStrings(answered, paths) {
		t.Fatalf("requests %v were answered with the responses to %v — the upstream reader is off by one", paths, answered)
	}

	want := []string{"GET /one", "GET /two", "GET /three"}
	if got := origin.requests(); !equalStrings(got, want) {
		t.Fatalf("origin saw %v, want %v", got, want)
	}
	// One upstream connection for all three. Without it the desync could not
	// happen in the first place, and this test would be proving nothing.
	if got := origin.connections(); got != 1 {
		t.Fatalf("origin accepted %d connections, want 1 — the requests must share one kept-alive upstream", got)
	}
}

// TestPumpHTTPWithholdsInformationalFromHTTP10Guest pins the one case where
// the 1xx is dropped rather than relayed. An HTTP/1.0 client has no way to
// parse a non-final response — RFC 9110 §15.2 says a server must not send one
// to it — so for that guest the skip is silent. The stream still has to stay
// in sync, which is what the final response proves.
func TestPumpHTTPWithholdsInformationalFromHTTP10Guest(t *testing.T) {
	origin := newScriptedOrigin(t, func(n int, req *http.Request, br *bufio.Reader, c net.Conn) bool {
		_, _ = io.WriteString(c, "HTTP/1.1 103 Early Hints\r\nLink: </legacy.css>; rel=preload\r\n\r\n"+
			finalResponse(req.URL.Path))
		return true
	})
	rig := startPump(t, origin.addr)

	rig.sendRaw(t, "GET /legacy HTTP/1.0\r\nHost: "+testGuestHost+"\r\n\r\n")

	// A plain read, NOT rig.read: the very next message on this connection must
	// be the final one.
	resp, err := http.ReadResponse(rig.br, nil)
	if err != nil {
		t.Fatalf("read response: %v", err)
	}
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200 — an HTTP/1.0 guest must not be sent a 1xx", resp.StatusCode)
	}
	if got := resp.Header.Get("X-Answers"); got != "/legacy" {
		t.Errorf("X-Answers = %q, want %q", got, "/legacy")
	}
	if got := readBody(t, resp); got != finalBody {
		t.Errorf("body = %q, want %q", got, finalBody)
	}
}

// TestPumpHTTPBoundsInformationalFlood proves a broken or hostile origin
// cannot hold the connection open by never sending a final response: the skip
// loop is bounded, and hitting the bound is a 502 like any other upstream
// failure, not an infinite loop.
func TestPumpHTTPBoundsInformationalFlood(t *testing.T) {
	var flood bytes.Buffer
	for i := 0; i < 200; i++ {
		flood.WriteString("HTTP/1.1 103 Early Hints\r\n\r\n")
	}
	flood.WriteString(finalResponse("/flood"))

	origin := newScriptedOrigin(t, func(n int, req *http.Request, br *bufio.Reader, c net.Conn) bool {
		_, _ = c.Write(flood.Bytes())
		return true
	})
	rig := startPump(t, origin.addr)

	req := rig.send(t, "/flood")
	info, final := rig.read(t, req)

	if len(info) != maxInformationalResponses {
		t.Errorf("forwarded %d informational responses, want the bound (%d)", len(info), maxInformationalResponses)
	}
	if final.StatusCode != http.StatusBadGateway {
		t.Fatalf("final status = %d, want 502 — the bound must end the exchange, not deliver the 200 behind the flood", final.StatusCode)
	}
	if got := final.Header.Get("X-Platinum-Egress"); got != "blocked" {
		t.Errorf("X-Platinum-Egress = %q, want %q", got, "blocked")
	}
	body := readBody(t, final)
	if !strings.Contains(body, "informational") {
		t.Errorf("502 body = %q, want it to name the reason", body)
	}
	// The connection is finished: pumpHTTP returns rather than spinning. The
	// cleanup startPump installed fails the test if it does not.
	select {
	case <-rig.done:
	case <-time.After(5 * time.Second):
		t.Fatalf("pumpHTTP is still running after the informational bound was hit")
	}
}

// TestPumpHTTPSwitchingProtocolsUnchanged pins the exception. 101 is 1xx by
// number only: it is terminal, it hands the connection to another protocol,
// and pumpHTTP splices from there. Skipping it would swallow the upgrade and
// then read a websocket frame as an HTTP response head.
func TestPumpHTTPSwitchingProtocolsUnchanged(t *testing.T) {
	const originPing = "PING-FROM-ORIGIN"
	const guestPong = "PONG-FROM-GUEST"

	afterSwitch := make(chan string, 1)
	origin := newScriptedOrigin(t, func(n int, req *http.Request, br *bufio.Reader, c net.Conn) bool {
		// The 101 head goes out ALONE, and the first post-upgrade byte only
		// after the guest's have arrived. Not decoration: pumpHTTP splices the
		// raw upstream conn, so anything the origin packs into the same write
		// as the 101 is read ahead into the proxy's bufio.Reader and dropped.
		// That is a pre-existing wart in the upgrade path, not the subject of
		// this test — which is only that a 101 stays terminal.
		_, _ = io.WriteString(c, "HTTP/1.1 101 Switching Protocols\r\n"+
			"Upgrade: websocket\r\nConnection: Upgrade\r\n\r\n")
		// Everything after the 101 is an opaque byte stream. Read from br, not
		// c: the guest's bytes may already have been buffered by ReadRequest.
		buf := make([]byte, len(guestPong))
		if _, err := io.ReadFull(br, buf); err != nil {
			afterSwitch <- "read failed: " + err.Error()
			return false
		}
		afterSwitch <- string(buf)
		_, _ = io.WriteString(c, originPing)
		return false
	})

	rig := startPump(t, origin.addr)
	req := rig.send(t, "/ws")

	resp, err := http.ReadResponse(rig.br, req)
	if err != nil {
		t.Fatalf("read response: %v", err)
	}
	if resp.StatusCode != http.StatusSwitchingProtocols {
		t.Fatalf("status = %d, want 101 — a protocol switch must never be skipped as an informational response", resp.StatusCode)
	}
	if got := resp.Header.Get("Upgrade"); got != "websocket" {
		t.Errorf("Upgrade = %q, want websocket", got)
	}
	// The splice is live in both directions: guest → origin first, then the
	// origin's answer back.
	if _, err := io.WriteString(rig.guest, guestPong); err != nil {
		t.Fatalf("write spliced bytes to the origin: %v", err)
	}
	select {
	case got := <-afterSwitch:
		if got != guestPong {
			t.Fatalf("origin read %q after the switch, want %q", got, guestPong)
		}
	case <-time.After(10 * time.Second):
		t.Fatalf("the origin never received the guest's bytes — the splice is not carrying guest → origin")
	}
	got := make([]byte, len(originPing))
	if _, err := io.ReadFull(rig.br, got); err != nil {
		t.Fatalf("read spliced bytes from the origin: %v", err)
	}
	if string(got) != originPing {
		t.Fatalf("spliced origin bytes = %q, want %q", got, originPing)
	}
}

func equalInts(a, b []int) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}
