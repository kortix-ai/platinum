package main

import (
	"bytes"
	"compress/gzip"
	"crypto/rand"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
)

// guestReadReply is what invm-agent handleReadFile writes: a framed JSON ack, then the payload.
func guestReadReply(t *testing.T, ack map[string]any, payload []byte) []byte {
	t.Helper()
	js, err := json.Marshal(ack)
	if err != nil {
		t.Fatal(err)
	}
	out := make([]byte, 4, 4+len(js)+len(payload))
	binary.BigEndian.PutUint32(out, uint32(len(js)))
	out = append(out, js...)
	return append(out, payload...)
}

// splitFrame returns the framed ack and what follows it in a relayed body.
func splitFrame(t *testing.T, body []byte) ([]byte, []byte) {
	t.Helper()
	if len(body) < 4 {
		t.Fatalf("short body %d", len(body))
	}
	n := int(binary.BigEndian.Uint32(body[:4]))
	return body[:4+n], body[4+n:]
}

func gunzipAll(t *testing.T, b []byte) []byte {
	t.Helper()
	r, err := gzip.NewReader(bytes.NewReader(b))
	if err != nil {
		t.Fatalf("gzip header: %v", err)
	}
	r.Multistream(false)
	out, err := io.ReadAll(r)
	if err != nil {
		t.Fatalf("gzip body: %v", err)
	}
	return out
}

func base64Payload(t *testing.T, n int) []byte {
	t.Helper()
	raw := make([]byte, n)
	if _, err := rand.Read(raw); err != nil {
		t.Fatal(err)
	}
	return []byte(base64.StdEncoding.EncodeToString(raw))[:n]
}

func TestWantsPayloadGzip(t *testing.T) {
	for _, tc := range []struct {
		v    string
		want bool
	}{{"gzip", true}, {" GZIP ", true}, {"", false}, {"identity", false}, {"br", false}, {"gzip, br", false}} {
		h := http.Header{}
		if tc.v != "" {
			h.Set(payloadEncodingHeader, tc.v)
		}
		if got := wantsPayloadGzip(h); got != tc.want {
			t.Errorf("wantsPayloadGzip(%q) = %v, want %v", tc.v, got, tc.want)
		}
	}
}

func TestRelayReadFileGzipEncodesExactPayload(t *testing.T) {
	text := base64Payload(t, 3<<20+17)
	random := make([]byte, 1<<20+3)
	_, _ = rand.Read(random)
	for _, tc := range []struct {
		name    string
		ack     map[string]any
		payload []byte
	}{
		{"ranged window", map[string]any{"ok": true, "size": 9 << 20, "mode": 420, "returned": len(text), "eof": false}, text},
		{"whole file (no returned, no eof)", map[string]any{"ok": true, "size": len(text), "mode": 420}, text},
		{"incompressible bytes", map[string]any{"ok": true, "size": len(random), "mode": 420, "returned": len(random), "eof": true}, random},
		{"one byte", map[string]any{"ok": true, "size": 1, "mode": 420}, []byte("x")},
	} {
		t.Run(tc.name, func(t *testing.T) {
			guest := guestReadReply(t, tc.ack, tc.payload)
			rec := httptest.NewRecorder()
			if err := relayReadFileGzip(rec, bytes.NewReader(guest), "sbx_test", 256<<20); err != nil {
				t.Fatalf("relay: %v", err)
			}
			if rec.Code != http.StatusOK || rec.Header().Get(payloadEncodingHeader) != "gzip" {
				t.Fatalf("status %d, encoding %q", rec.Code, rec.Header().Get(payloadEncodingHeader))
			}
			frame, rest := splitFrame(t, rec.Body.Bytes())
			if !bytes.Equal(frame, guest[:len(frame)]) {
				t.Fatal("ack frame changed on the way through")
			}
			if got := gunzipAll(t, rest); !bytes.Equal(got, tc.payload) {
				t.Fatalf("decoded %d bytes, want %d (equal=%v)", len(got), len(tc.payload), bytes.Equal(got, tc.payload))
			}
		})
	}
	// Text is what the encoding is for: the base64 window must cross the wire smaller.
	guest := guestReadReply(t, map[string]any{"ok": true, "size": len(text)}, text)
	rec := httptest.NewRecorder()
	if err := relayReadFileGzip(rec, bytes.NewReader(guest), "sbx_test", 256<<20); err != nil {
		t.Fatal(err)
	}
	_, rest := splitFrame(t, rec.Body.Bytes())
	if ratio := float64(len(rest)) / float64(len(text)); ratio > 0.78 {
		t.Fatalf("base64 payload encoded to %.3f of its size, want <= 0.78", ratio)
	}
}

func TestRelayReadFileGzipPlainWhenNothingToEncode(t *testing.T) {
	for _, tc := range []struct {
		name string
		ack  map[string]any
		tail []byte
	}{
		{"failed ack", map[string]any{"ok": false, "error": "open /nope: no such file or directory"}, nil},
		{"empty window at eof (returned omitted)", map[string]any{"ok": true, "size": 10, "mode": 420, "eof": true}, nil},
		{"empty file", map[string]any{"ok": true, "mode": 420}, nil},
		{"payload over the cap", map[string]any{"ok": true, "size": 300 << 20, "mode": 420}, []byte("raw tail")},
	} {
		t.Run(tc.name, func(t *testing.T) {
			guest := guestReadReply(t, tc.ack, tc.tail)
			rec := httptest.NewRecorder()
			if err := relayReadFileGzip(rec, bytes.NewReader(guest), "sbx_test", 256<<20); err != nil {
				t.Fatalf("relay: %v", err)
			}
			if rec.Header().Get(payloadEncodingHeader) != "" {
				t.Fatalf("encoded a reply with nothing to encode")
			}
			if !bytes.Equal(rec.Body.Bytes(), guest) {
				t.Fatalf("plain wire changed: %d bytes, want %d", rec.Body.Len(), len(guest))
			}
		})
	}
}

// An ack the host cannot read is not encoded: the guest's bytes go on the plain
// wire, so the control plane meets the reply it meets when it does not ask.
func TestRelayReadFileGzipBadAckGoesPlain(t *testing.T) {
	for name, guest := range map[string][]byte{
		"no ack":          nil,
		"short length":    {0, 0},
		"zero length":     {0, 0, 0, 0},
		"oversized ack":   {0, 2, 0, 0, 'x', 'y'},
		"truncated ack":   {0, 0, 0, 10, '{'},
		"not json":        append([]byte{0, 0, 0, 3}, "abc"...),
		"negative window": guestReadReply(t, map[string]any{"ok": true, "size": 5, "returned": -1}, []byte("tail")),
	} {
		t.Run(name, func(t *testing.T) {
			rec := httptest.NewRecorder()
			if err := relayReadFileGzip(rec, bytes.NewReader(guest), "sbx_test", 256<<20); err != nil {
				t.Fatalf("relay: %v", err)
			}
			if rec.Code != http.StatusOK || rec.Header().Get(payloadEncodingHeader) != "" {
				t.Fatalf("status %d, encoding %q: want the plain wire", rec.Code, rec.Header().Get(payloadEncodingHeader))
			}
			if !bytes.Equal(rec.Body.Bytes(), guest) {
				t.Fatalf("relayed %q, want the guest's bytes %q", rec.Body.Bytes(), guest)
			}
		})
	}
}

// A guest that sends fewer bytes than its ack declared (the file shrank under
// the read) must never yield a complete gzip member: the client would decode
// a short file as a whole one.
func TestRelayReadFileGzipShortPayloadIsACut(t *testing.T) {
	payload := base64Payload(t, 1<<20)
	guest := guestReadReply(t, map[string]any{"ok": true, "size": 2 << 20, "returned": 2 << 20}, payload)
	rec := httptest.NewRecorder()
	if err := relayReadFileGzip(rec, bytes.NewReader(guest), "sbx_test", 256<<20); err == nil {
		t.Fatal("a short payload relayed without an error")
	}

	// Over HTTP, the handler's abort reaches the client as a failed body, never a clean end.
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if err := relayReadFileGzip(w, bytes.NewReader(guest), "sbx_test", 256<<20); err != nil {
			panic(http.ErrAbortHandler)
		}
	}))
	defer srv.Close()
	resp, err := http.Get(srv.URL)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.Header.Get(payloadEncodingHeader) != "gzip" {
		t.Fatalf("encoding %q", resp.Header.Get(payloadEncodingHeader))
	}
	if _, err := io.ReadAll(resp.Body); err == nil {
		t.Fatal("the client read a cut body to a clean end")
	}
}
