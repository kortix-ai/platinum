package egresspolicy

import (
	"crypto/tls"
	"errors"
	"net"
	"strings"
	"testing"
	"time"
)

// realClientHello captures the exact first flight a real crypto/tls client
// sends for serverName. Hand-written fixtures drift from reality; this cannot.
func realClientHello(t *testing.T, serverName string) []byte {
	t.Helper()
	c, s := net.Pipe()
	done := make(chan []byte, 1)
	go func() {
		buf := make([]byte, 0, 4096)
		tmp := make([]byte, 2048)
		_ = s.SetReadDeadline(time.Now().Add(3 * time.Second))
		for {
			n, err := s.Read(tmp)
			buf = append(buf, tmp[:n]...)
			// One read is enough for a ClientHello in practice, but keep going
			// until the record is complete so the test is not timing-dependent.
			if len(buf) >= 5 && len(buf) >= 5+int(buf[3])<<8+int(buf[4]) {
				break
			}
			if err != nil {
				break
			}
		}
		done <- buf
		s.Close()
	}()
	tlsConn := tls.Client(c, &tls.Config{ServerName: serverName, MinVersion: tls.VersionTLS12})
	_ = tlsConn.SetDeadline(time.Now().Add(3 * time.Second))
	_ = tlsConn.Handshake() // always fails: the peer is a pipe, not a server
	c.Close()
	select {
	case b := <-done:
		if len(b) == 0 {
			t.Fatal("captured no ClientHello")
		}
		return b
	case <-time.After(5 * time.Second):
		t.Fatal("timed out capturing ClientHello")
		return nil
	}
}

func TestParseSNIOnRealClientHello(t *testing.T) {
	for _, name := range []string{"example.com", "a.very.deep.sub.domain.example.co.uk", "xn--80ak6aa92e.com"} {
		got, err := ParseSNI(realClientHello(t, name))
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		if got != name {
			t.Fatalf("got %q, want %q", got, name)
		}
	}
}

func TestParseSNIIncrementalReads(t *testing.T) {
	// The proxy reads off a socket, so it sees prefixes. Every prefix short of
	// the full record must say ErrNeedMore — never a wrong answer, never a panic.
	full := realClientHello(t, "example.com")
	for n := 0; n < len(full); n++ {
		got, err := ParseSNI(full[:n])
		if !errors.Is(err, ErrNeedMore) {
			t.Fatalf("prefix of %d bytes: got (%q, %v), want ErrNeedMore", n, got, err)
		}
	}
	if got, err := ParseSNI(full); err != nil || got != "example.com" {
		t.Fatalf("full buffer: (%q, %v)", got, err)
	}
}

func TestParseSNINoExtension(t *testing.T) {
	// A client dialing a bare IP sends no SNI. That parses cleanly to "" — a
	// distinct outcome from a parse failure, because the caller falls back to an
	// address-only decision for the former and refuses the connection for the
	// latter.
	c, s := net.Pipe()
	done := make(chan []byte, 1)
	go func() {
		b := make([]byte, 4096)
		_ = s.SetReadDeadline(time.Now().Add(3 * time.Second))
		n, _ := s.Read(b)
		done <- append([]byte(nil), b[:n]...)
		s.Close()
	}()
	// An empty ServerName with InsecureSkipVerify omits the extension entirely.
	tlsConn := tls.Client(c, &tls.Config{InsecureSkipVerify: true, MinVersion: tls.VersionTLS12})
	_ = tlsConn.SetDeadline(time.Now().Add(3 * time.Second))
	_ = tlsConn.Handshake()
	c.Close()
	hello := <-done

	got, err := ParseSNI(hello)
	if err != nil || got != "" {
		t.Fatalf("no-SNI hello: got (%q, %v), want (\"\", nil)", got, err)
	}
}

func TestParseSNIRejectsNonHandshake(t *testing.T) {
	for _, b := range [][]byte{
		{0x17, 0x03, 0x03, 0x00, 0x05, 1, 2, 3, 4, 5}, // application_data
		{0x15, 0x03, 0x03, 0x00, 0x02, 2, 40},         // alert
		[]byte("GET / HTTP/1.1\r\nHost: x\r\n\r\n"),   // plain HTTP on :443
		{0x16, 0x03, 0x01, 0x00, 0x00},                // zero-length record
	} {
		if _, err := ParseSNI(b); !errors.Is(err, ErrNotClientHello) {
			t.Fatalf("%x: want ErrNotClientHello, got %v", b[:min(len(b), 8)], err)
		}
	}
}

// TestParseSNIHostileInput is the point of a hand-rolled parser: every mutation
// of a real hello must yield an error or an empty name, never a panic and never
// a hostname that was not in the input.
func TestParseSNIHostileInput(t *testing.T) {
	full := realClientHello(t, "example.com")

	// Single-byte corruption at every offset.
	for i := 0; i < len(full); i++ {
		for _, mask := range []byte{0xff, 0x01, 0x80} {
			b := append([]byte(nil), full...)
			b[i] ^= mask
			got, err := ParseSNI(b)
			if err == nil && got != "" && got != "example.com" {
				// A mutated length field can legitimately re-frame the buffer, but
				// it must never produce a name that is not a valid hostname.
				if _, e := NormalizeDomain(got); e != nil {
					t.Fatalf("offset %d mask %#x produced non-hostname %q", i, mask, got)
				}
			}
		}
	}

	// Truncation at every offset (covered above) plus oversized length fields.
	for _, b := range [][]byte{
		{0x16, 0x03, 0x01, 0xff, 0xff}, // record longer than MaxClientHello
		{0x16, 0x03, 0x01, 0x40, 0x01}, // 16385 = one over the TLS record cap
	} {
		if _, err := ParseSNI(b); err == nil {
			t.Fatalf("%x: oversized record accepted", b)
		}
	}
}

func TestParseSNIRejectsHostileHostnames(t *testing.T) {
	// The SNI is fully attacker-controlled and becomes a lookup key, a dial
	// target and a TLS ServerName. Anything that is not a plain hostname must be
	// refused before it gets that far.
	for _, name := range []string{
		"exa mple.com", "example.com/../x", "example.com\x00.evil.io",
		"ex;ample.com", "127.0.0.1:8080", "-lol.com", strings.Repeat("a", 300),
	} {
		hello := forgeHelloWithSNI(name)
		got, err := ParseSNI(hello)
		if err == nil && got != "" {
			t.Fatalf("hostile SNI %q accepted as %q", name, got)
		}
	}
}

// forgeHelloWithSNI builds a minimal but structurally valid ClientHello whose
// server_name is exactly the given bytes. crypto/tls refuses to emit these, so
// the wire has to be written by hand.
func forgeHelloWithSNI(name string) []byte {
	sni := []byte(name)
	var ext []byte
	ext = append(ext, 0x00, 0x00) // extension_type = server_name
	body := []byte{0x00}          // name_type = host_name
	body = append(body, byte(len(sni)>>8), byte(len(sni)))
	body = append(body, sni...)
	list := append([]byte{byte(len(body) >> 8), byte(len(body))}, body...)
	ext = append(ext, byte(len(list)>>8), byte(len(list)))
	ext = append(ext, list...)

	var hs []byte
	hs = append(hs, 0x03, 0x03)             // client_version
	hs = append(hs, make([]byte, 32)...)    // random
	hs = append(hs, 0x00)                   // session_id (empty)
	hs = append(hs, 0x00, 0x02, 0x13, 0x01) // cipher_suites
	hs = append(hs, 0x01, 0x00)             // compression_methods
	hs = append(hs, byte(len(ext)>>8), byte(len(ext)))
	hs = append(hs, ext...)

	msg := []byte{0x01, byte(len(hs) >> 16), byte(len(hs) >> 8), byte(len(hs))}
	msg = append(msg, hs...)

	rec := []byte{0x16, 0x03, 0x01, byte(len(msg) >> 8), byte(len(msg))}
	return append(rec, msg...)
}

func TestForgedHelloRoundTrips(t *testing.T) {
	// Proves the forger above builds something the parser genuinely accepts, so
	// the hostile-hostname test is exercising the sanitizer and not a broken
	// fixture.
	got, err := ParseSNI(forgeHelloWithSNI("ok.example.com"))
	if err != nil || got != "ok.example.com" {
		t.Fatalf("forged hello round-trip: (%q, %v)", got, err)
	}
}
