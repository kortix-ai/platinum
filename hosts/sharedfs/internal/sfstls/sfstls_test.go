package sfstls

import (
	"bufio"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"io"
	"math/big"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func identity(t *testing.T) (dir string, srv *tls.Config, cert *x509.Certificate) {
	t.Helper()
	dir = t.TempDir()
	if _, err := MakeCert(dir, time.Now()); err != nil {
		t.Fatal(err)
	}
	srv, cert, err := LoadServer(dir)
	if err != nil {
		t.Fatal(err)
	}
	return dir, srv, cert
}

func TestMakeCertOnceAndPrivate(t *testing.T) {
	dir, _, cert := identity(t)
	st, err := os.Stat(filepath.Join(dir, KeyFile))
	if err != nil || st.Mode().Perm() != 0o600 {
		t.Fatalf("key mode %v %v", st.Mode(), err)
	}
	if _, err := MakeCert(dir, time.Now()); err == nil || !strings.Contains(err.Error(), "exists") {
		t.Fatalf("a second MakeCert: %v, want refused", err)
	}
	if cert.DNSNames[0] != ServerName || len(cert.DNSNames) != 1 || !cert.IsCA || cert.MaxPathLen != 0 || !cert.MaxPathLenZero {
		t.Fatalf("cert names %v ca %v pathlen %d", cert.DNSNames, cert.IsCA, cert.MaxPathLen)
	}
	if d := time.Until(cert.NotAfter); d < ValidFor-time.Hour {
		t.Fatalf("valid for %v", d)
	}
	os.Chmod(filepath.Join(dir, KeyFile), 0o644)
	if _, _, err := LoadServer(dir); err == nil || !strings.Contains(err.Error(), "readable by others") {
		t.Fatalf("a world-readable key: %v", err)
	}
}

func TestParsePinsRefusesWhatIsNotAPin(t *testing.T) {
	dir, _, _ := identity(t)
	certPEM, _ := os.ReadFile(filepath.Join(dir, CertFile))
	keyPEM, _ := os.ReadFile(filepath.Join(dir, KeyFile))
	if _, err := ParsePins(append(append([]byte{}, certPEM...), keyPEM...)); err == nil || !strings.Contains(err.Error(), "certificates only") {
		t.Fatalf("a bundle with a private key: %v", err)
	}
	if _, err := ParsePins(nil); err == nil {
		t.Fatal("an empty bundle parsed")
	}
	other, _, _ := selfSigned(t, "other.invalid")
	if _, err := ParsePins(other); err == nil {
		t.Fatal("a certificate for another name parsed")
	}
	two := append(append([]byte{}, certPEM...), mustRead(t, identityDir(t), CertFile)...)
	if cs, err := ParsePins(two); err != nil || len(cs) != 2 {
		t.Fatalf("two pins: %d %v", len(cs), err)
	}
}

func identityDir(t *testing.T) string { d, _, _ := identity(t); return d }

func mustRead(t *testing.T, dir, f string) []byte {
	b, err := os.ReadFile(filepath.Join(dir, f))
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// selfSigned: a CA:TRUE self-signed certificate for name, PEM, and its key.
func selfSigned(t *testing.T, name string) ([]byte, *x509.Certificate, *ecdsa.PrivateKey) {
	k, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	tmpl := &x509.Certificate{SerialNumber: big.NewInt(time.Now().UnixNano()), Subject: pkix.Name{CommonName: name}, DNSNames: []string{name},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour), KeyUsage: x509.KeyUsageDigitalSignature | x509.KeyUsageCertSign,
		ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}, BasicConstraintsValid: true, IsCA: true}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &k.PublicKey, k)
	if err != nil {
		t.Fatal(err)
	}
	c, _ := x509.ParseCertificate(der)
	return pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}), c, k
}

// handshake: a TLS server with srv on loopback; the client's handshake result.
func handshake(t *testing.T, srv, cli *tls.Config) error {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	go func() {
		c, err := ln.Accept()
		if err != nil {
			return
		}
		tc := tls.Server(c, srv)
		tc.Handshake()
		tc.Close()
	}()
	nc, err := net.Dial("tcp", ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	c, err := Client(nc, cli, 5*time.Second)
	if err == nil {
		c.Close()
	}
	return err
}

// The pin is exact: the metad's own certificate verifies; another metad's
// does not; and a certificate the pinned key signs (it is CA:TRUE, for
// OpenSSL's sake) for the same name chains to the pin but is refused.
func TestPinIsExact(t *testing.T) {
	_, srvA, certA := identity(t)
	_, srvB, _ := identity(t)
	if err := handshake(t, srvA, PinConfig(certA)); err != nil {
		t.Fatalf("pinned: %v", err)
	}
	if err := handshake(t, srvB, PinConfig(certA)); err == nil {
		t.Fatal("another metad's certificate verified")
	}
	// a leaf for ServerName issued by A's key
	keyA := srvA.Certificates[0].PrivateKey.(*ecdsa.PrivateKey)
	lk, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	leafT := &x509.Certificate{SerialNumber: big.NewInt(7), Subject: pkix.Name{CommonName: "forged"}, DNSNames: []string{ServerName},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour), KeyUsage: x509.KeyUsageDigitalSignature,
		ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}}
	der, err := x509.CreateCertificate(rand.Reader, leafT, certA, &lk.PublicKey, keyA)
	if err != nil {
		t.Fatal(err)
	}
	forged := &tls.Config{Certificates: []tls.Certificate{{Certificate: [][]byte{der, certA.Raw}, PrivateKey: lk}}}
	err = handshake(t, forged, PinConfig(certA))
	if err == nil || !strings.Contains(err.Error(), "not pinned") {
		t.Fatalf("a certificate signed by the pinned key: %v, want refused as not pinned", err)
	}
	// and the name is checked
	otherPEM, otherCert, otherKey := selfSigned(t, "other.invalid")
	_ = otherPEM
	wrongName := &tls.Config{Certificates: []tls.Certificate{{Certificate: [][]byte{otherCert.Raw}, PrivateKey: otherKey}}}
	cli := PinConfig(certA)
	cli.RootCAs.AddCert(otherCert)
	if err := handshake(t, wrongName, cli); err == nil {
		t.Fatal("a certificate for another name verified")
	}
}

func dialSend(t *testing.T, addr string, first []byte) net.Conn {
	t.Helper()
	c, err := net.Dial("tcp", addr)
	if err != nil {
		t.Fatal(err)
	}
	if first != nil {
		c.Write(first)
	}
	return c
}

// One port, both protocols (prefer); TLS only (require); untouched (off).
func TestListenModes(t *testing.T) {
	_, srv, cert := identity(t)
	serve := func(mode Mode, st *Stats) (net.Listener, net.Listener) {
		inner, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		ln := Listen(inner, Options{Mode: mode, Config: srv, Name: "test", Stats: st,
			Refuse: func(c net.Conn) { io.WriteString(c, "TLS REQUIRED\n") }})
		go func() {
			for {
				c, err := ln.Accept()
				if err != nil {
					return
				}
				go func() { // echo one line
					defer c.Close()
					l, err := bufio.NewReader(c).ReadString('\n')
					if err == nil {
						io.WriteString(c, "echo "+l)
					}
				}()
			}
		}()
		t.Cleanup(func() { ln.Close() })
		return inner, ln
	}
	echoTLS := func(addr string) (string, error) {
		nc, err := net.Dial("tcp", addr)
		if err != nil {
			return "", err
		}
		c, err := Client(nc, PinConfig(cert), 5*time.Second)
		if err != nil {
			return "", err
		}
		defer c.Close()
		io.WriteString(c, "hi\n")
		return bufio.NewReader(c).ReadString('\n')
	}
	echoPlain := func(addr string) string {
		c := dialSend(t, addr, []byte("hi\n"))
		defer c.Close()
		c.SetReadDeadline(time.Now().Add(5 * time.Second))
		l, _ := bufio.NewReader(c).ReadString('\n')
		return l
	}

	inner, ln := serve(Off, nil)
	if ln != inner {
		t.Fatal("off wrapped the listener")
	}

	var pst Stats
	_, pl := serve(Prefer, &pst)
	if got, err := echoTLS(pl.Addr().String()); err != nil || got != "echo hi\n" {
		t.Fatalf("prefer, TLS: %q %v", got, err)
	}
	if got := echoPlain(pl.Addr().String()); got != "echo hi\n" {
		t.Fatalf("prefer, plaintext: %q", got)
	}
	waitFor(t, func() bool {
		return pst.TLS.Load() == 1 && pst.Plain.Load() == 1 && pst.PlainLive.Load() == 0 && pst.TLSLive.Load() == 0
	})

	var rst Stats
	_, rl := serve(Require, &rst)
	if got, err := echoTLS(rl.Addr().String()); err != nil || got != "echo hi\n" {
		t.Fatalf("require, TLS: %q %v", got, err)
	}
	if got := echoPlain(rl.Addr().String()); got != "TLS REQUIRED\n" {
		t.Fatalf("require, plaintext: %q, want the refusal and nothing else", got)
	}
	waitFor(t, func() bool { return rst.TLS.Load() == 1 && rst.PlainRefused.Load() == 1 && rst.Plain.Load() == 0 })

	// a reachability probe (connect, hang up) is counted, not logged as a
	// failure; a client whose ClientHello is garbage fails the handshake
	dialSend(t, rl.Addr().String(), nil).Close()
	bad := dialSend(t, rl.Addr().String(), []byte{0x16, 0x03, 0x01, 0x00, 0x05, 'x', 'x', 'x', 'x', 'x'})
	defer bad.Close()
	waitFor(t, func() bool { return rst.Probes.Load() == 1 && rst.HandshakeFailed.Load() == 1 })
}

// A peer that connects and says nothing holds up nobody else's accept.
func TestListenSilentPeerBlocksNoOne(t *testing.T) {
	_, srv, cert := identity(t)
	inner, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	ln := Listen(inner, Options{Mode: Require, Config: srv, Name: "test"})
	defer ln.Close()
	silent := make([]net.Conn, 0, 8)
	for i := 0; i < 8; i++ {
		silent = append(silent, dialSend(t, ln.Addr().String(), nil))
	}
	defer func() {
		for _, c := range silent {
			c.Close()
		}
	}()
	done := make(chan error, 1)
	go func() {
		c, err := ln.Accept()
		if err == nil {
			c.Close()
		}
		done <- err
	}()
	nc, err := net.Dial("tcp", ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	go func() {
		if c, err := Client(nc, PinConfig(cert), 5*time.Second); err == nil {
			c.Close()
		}
	}()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("a TLS client behind 8 silent connections was not accepted")
	}
}

// Close of a TLS listener ends Accept with net.ErrClosed.
func TestListenClose(t *testing.T) {
	_, srv, _ := identity(t)
	inner, _ := net.Listen("tcp", "127.0.0.1:0")
	ln := Listen(inner, Options{Mode: Prefer, Config: srv})
	errc := make(chan error, 1)
	go func() { _, err := ln.Accept(); errc <- err }()
	ln.Close()
	select {
	case err := <-errc:
		if err == nil {
			t.Fatal("accepted after close")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("Accept did not return after Close")
	}
}

func TestHTTPBase(t *testing.T) {
	for _, c := range []struct {
		in   string
		tls  bool
		want string
	}{{"a:7601", false, "http://a:7601"}, {"a:7601", true, "https://a:7601"}, {"http://a:7601", true, "https://a:7601"},
		{"http://a:7601", false, "http://a:7601"}, {"https://a:7601", false, "https://a:7601"}, {"https://a:7601", true, "https://a:7601"}} {
		if got := HTTPBase(c.in, c.tls); got != c.want {
			t.Fatalf("HTTPBase(%q, %v) = %q, want %q", c.in, c.tls, got, c.want)
		}
	}
}

func TestParseMode(t *testing.T) {
	for in, want := range map[string]Mode{"": Off, "off": Off, "prefer": Prefer, "require": Require} {
		if m, err := ParseMode(in); err != nil || m != want || (in != "" && m.String() != in) {
			t.Fatalf("%q: %v %v", in, m, err)
		}
	}
	if _, err := ParseMode("on"); err == nil {
		t.Fatal("\"on\" parsed")
	}
}

func waitFor(t *testing.T, f func() bool) {
	t.Helper()
	for end := time.Now().Add(5 * time.Second); !f(); time.Sleep(10 * time.Millisecond) {
		if time.Now().After(end) {
			t.Fatal("condition not met in 5 s")
		}
	}
}

// A pins file is read again when it changes: a new metad's certificate is
// trusted without a restart, a broken or group-writable file keeps the last
// good set (never widens it), and a removed pin is refused from then on.
func TestPinsReload(t *testing.T) {
	old := PinsRecheck
	PinsRecheck = 0
	t.Cleanup(func() { PinsRecheck = old })
	dirA, srvA, _ := identity(t)
	dirB, srvB, _ := identity(t)
	certA, certB := mustRead(t, dirA, CertFile), mustRead(t, dirB, CertFile)
	file := filepath.Join(t.TempDir(), "pins.pem")
	write := func(b []byte, mode os.FileMode) {
		tmp := file + ".new"
		if err := os.WriteFile(tmp, b, mode); err != nil {
			t.Fatal(err)
		}
		os.Chmod(tmp, mode)
		if err := os.Rename(tmp, file); err != nil {
			t.Fatal(err)
		}
	}
	write(certA, 0o644)
	p, err := OpenPins(file)
	if err != nil {
		t.Fatal(err)
	}
	ok := func(srv *tls.Config) bool { return handshake(t, srv, p.Config()) == nil }
	if !ok(srvA) || ok(srvB) {
		t.Fatal("A only at first")
	}
	write(append(append([]byte{}, certA...), certB...), 0o644)
	if !ok(srvA) || !ok(srvB) {
		t.Fatal("B not trusted after it was added")
	}
	write([]byte("garbage"), 0o644)
	if !ok(srvA) || !ok(srvB) {
		t.Fatal("a broken file dropped the last good set")
	}
	// a file caught half written (A whole, B torn) is not "A only": refused
	write(append(append([]byte{}, certA...), certB[:len(certB)/2]...), 0o644)
	if !ok(srvB) {
		t.Fatal("a torn file narrowed the set")
	}
	write(certA, 0o666)
	if !ok(srvB) {
		t.Fatal("a group-writable file was read")
	}
	if _, err := OpenPins(file); err == nil || !strings.Contains(err.Error(), "writable") {
		t.Fatalf("OpenPins on a world-writable file: %v", err)
	}
	write(certA, 0o644)
	if !ok(srvA) || ok(srvB) {
		t.Fatal("B still trusted after it was removed")
	}
}

func TestParsePinsRefusesNonCA(t *testing.T) {
	k, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	tmpl := &x509.Certificate{SerialNumber: big.NewInt(3), Subject: pkix.Name{CommonName: "x"}, DNSNames: []string{ServerName},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour), KeyUsage: x509.KeyUsageDigitalSignature,
		ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}, BasicConstraintsValid: true}
	der, _ := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &k.PublicKey, k)
	if _, err := ParsePins(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})); err == nil || !strings.Contains(err.Error(), "CA:TRUE") {
		t.Fatalf("a CA:FALSE pin: %v", err)
	}
}
