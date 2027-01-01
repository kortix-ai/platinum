package main

import (
	"bytes"
	"log"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
	"testing"
	"time"
)

// captureProxyLog sends the log to a buffer and puts proxyLogNow on a clock the
// test moves; it returns both.
func captureProxyLog(t *testing.T, ids ...string) (*bytes.Buffer, *time.Time) {
	t.Helper()
	var buf bytes.Buffer
	oldOut, oldFlags := log.Writer(), log.Flags()
	log.SetOutput(&buf)
	log.SetFlags(0)
	now := time.Unix(1_700_000_000, 0)
	oldNow := proxyLogNow
	proxyLogNow = func() time.Time { return now }
	t.Cleanup(func() {
		log.SetOutput(oldOut)
		log.SetFlags(oldFlags)
		proxyLogNow = oldNow
		proxyNoisyLog.Lock()
		for _, id := range ids {
			delete(proxyNoisyLog.b, id)
		}
		proxyNoisyLog.Unlock()
	})
	return &buf, &now
}

func proxyLogLines(buf *bytes.Buffer) []string {
	s := strings.TrimRight(buf.String(), "\n")
	buf.Reset()
	if s == "" {
		return nil
	}
	return strings.Split(s, "\n")
}

// A denied request keeps its connection open for the next one, so a guest can
// send denied requests as fast as it likes, each with a 64 KiB path and Host.
// Every one used to log a line quoting both in full.
func TestProxyDenyLogIsBoundedAndRateLimited(t *testing.T) {
	const id = "sbx_denylog"
	buf, now := captureProxyLog(t, id)
	ent := &proxyEntry{sandboxID: id}
	dst := netip.MustParseAddrPort("203.0.113.7:80")
	host := strings.Repeat("h", 60<<10) + ".example"
	req := &http.Request{Method: http.MethodGet, URL: &url.URL{Path: "/" + strings.Repeat("p", 60<<10)}}

	const flood = 1000
	for i := 0; i < flood; i++ {
		proxyLog(ent, "deny", host, dst, proxyLogRequest(req))
	}
	lines := proxyLogLines(buf)
	if len(lines) != proxyNoisyLogBurst {
		t.Fatalf("%d deny lines for %d denials at one instant, want the burst of %d", len(lines), flood, proxyNoisyLogBurst)
	}
	for _, l := range lines {
		if len(l) > 2*proxyLogFieldMax+proxyLogDetailMax {
			t.Fatalf("a deny line is %d bytes: %.200s", len(l), l)
		}
		if !strings.Contains(l, "...(+") {
			t.Fatalf("the clipped host/path are not marked: %.300s", l)
		}
	}

	// A dial failure draws on the same bucket; a second later there is one
	// token, and the line it buys reports what was dropped.
	proxyLog(ent, "dial-fail", "example.com", dst, "connect: connection refused")
	// The refusals that keep the connection open are the guest's to repeat too.
	for _, ev := range []string{"transform-refused-plaintext", "secret-unavailable", "secret-unsubstituted"} {
		proxyLog(ent, ev, "example.com", dst, proxyLogRequest(req))
	}
	if l := proxyLogLines(buf); len(l) != 0 {
		t.Fatalf("an empty bucket still logged: %q", l)
	}
	*now = now.Add(proxyNoisyLogEvery)
	proxyLog(ent, "dial-fail", "example.com", dst, "connect: connection refused")
	lines = proxyLogLines(buf)
	want := " (984 deny/dial-fail lines suppressed before this one)"
	if len(lines) != 1 || !strings.HasSuffix(lines[0], want) {
		t.Fatalf("after a refill got %q, want one line ending %q", lines, want)
	}

	// Another sandbox has its own bucket, and the other events are not limited.
	other := &proxyEntry{sandboxID: id + "_other"}
	t.Cleanup(func() { proxyNoisyLogForget(other.sandboxID) })
	proxyLog(other, "deny", "example.com", dst, "GET /")
	proxyLog(ent, "host-sni-mismatch", "a.example", dst, "sni=b.example")
	if lines = proxyLogLines(buf); len(lines) != 2 {
		t.Fatalf("got %q, want the other sandbox's deny and the unlimited event", lines)
	}

	// The bucket goes with the proxy entry, and says what it still held.
	for i := 0; i < 5; i++ {
		proxyLog(ent, "deny", "example.com", dst, "GET /")
	}
	proxyNoisyLogForget(id)
	lines = proxyLogLines(buf)
	if len(lines) != 1 || !strings.Contains(lines[0], "5 deny/dial-fail lines suppressed before the proxy entry was removed") {
		t.Fatalf("on forget got %q", lines)
	}
	proxyNoisyLog.Lock()
	_, kept := proxyNoisyLog.b[id]
	proxyNoisyLog.Unlock()
	if kept {
		t.Fatal("the bucket outlived its sandbox's proxy entry")
	}
}

// Short fields are logged as they are.
func TestProxyLogClipLeavesShortFieldsAlone(t *testing.T) {
	if got := proxyLogClip("api.example.com", proxyLogFieldMax); got != "api.example.com" {
		t.Fatalf("got %q", got)
	}
	long := strings.Repeat("x", proxyLogFieldMax+10)
	if got := proxyLogClip(long, proxyLogFieldMax); got != long[:proxyLogFieldMax]+"...(+10 bytes)" {
		t.Fatalf("got %q", got)
	}
	req := &http.Request{Method: http.MethodPost, URL: &url.URL{Path: "/v1/items"}}
	if got := proxyLogRequest(req); got != "POST /v1/items" {
		t.Fatalf("got %q", got)
	}
}
