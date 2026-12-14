// Package sfstls encrypts the network legs of shared volumes: a client's
// ops and chunk connections to metad, a metad's chunk copies to its peer,
// the control plane's file API calls and the operator tools.
//
// Trust: every metad has its own P-256 key, made on its box and never sent
// anywhere (`pt-sharedfs tls-cert`), and a self-signed certificate for the
// one name ServerName. ServerName is under .invalid (RFC 6761), which no
// public CA issues, and it is the SNI and the name every client checks. A
// client trusts a metad only when that metad's certificate is in its pins
// file, a bundle of the lane's metad certificates (PEM): the bundle is the
// set of trust anchors, and the leaf the server presents must also be
// exactly one of them (VerifyConnection), so no key in the bundle can vouch
// for another certificate it signs. The certificate is CA:TRUE only
// because OpenSSL (the control plane's Bun) accepts a depth-0 self-signed
// anchor only then.
//
// Switch: a server (metad's ops, chunk and file API ports) runs Off (plain,
// as before: no wrapping at all), Prefer (TLS and plaintext on the same
// port, told apart by the first byte: 0x16 starts a TLS handshake record
// and no plaintext protocol here starts with it) or Require (plaintext
// connections are refused). A client with pins speaks only verified TLS
// and never falls back to plaintext; a client without pins speaks plaintext.
// Rolling out is servers to Prefer, then clients to pins, then servers to
// Require once no plaintext connection is left (Stats.PlainLive).
package sfstls

import (
	"bufio"
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/hex"
	"encoding/pem"
	"errors"
	"fmt"
	"math/big"
	"net"
	"os"
	"path/filepath"
	"time"
)

// ServerName is the name in every metad certificate. The pin, not the
// name, says which metad it is.
const ServerName = "metad.sharedfs.pt.invalid"

// CertFile and KeyFile are a metad's identity in its -tls-dir.
const (
	CertFile = "metad.crt"
	KeyFile  = "metad.key"
)

// ValidFor is a new certificate's lifetime. A pin is replaced by adding the
// new certificate to every pins file before the metad uses it, so a long
// one saves a fleet-wide redistribution; metad's /stats carries its expiry.
const ValidFor = 5 * 365 * 24 * time.Hour

// HandshakeTimeout bounds a TLS handshake on either side.
var HandshakeTimeout = 10 * time.Second

// Mode is a server's TLS switch.
type Mode uint8

const (
	Off Mode = iota
	Prefer
	Require
)

func (m Mode) String() string {
	switch m {
	case Prefer:
		return "prefer"
	case Require:
		return "require"
	}
	return "off"
}

// ParseMode reads "off" (or ""), "prefer" or "require".
func ParseMode(s string) (Mode, error) {
	switch s {
	case "", "off":
		return Off, nil
	case "prefer":
		return Prefer, nil
	case "require":
		return Require, nil
	}
	return Off, fmt.Errorf("tls mode %q: want off, prefer or require", s)
}

// MakeCert makes a new key and self-signed certificate in dir and returns
// the certificate (PEM), the line to add to the pins file. It never
// replaces an existing key or certificate.
func MakeCert(dir string, now time.Time) ([]byte, error) {
	keyPath, certPath := filepath.Join(dir, KeyFile), filepath.Join(dir, CertFile)
	for _, p := range []string{keyPath, certPath} {
		if _, err := os.Lstat(p); err == nil {
			return nil, fmt.Errorf("%s exists: a metad's key is made once (remove both files to make a new identity, then replace its pin everywhere)", p)
		}
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, err
	}
	serial, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 127))
	if err != nil {
		return nil, err
	}
	// a random id tells the pins of a bundle apart (`openssl x509 -subject`);
	// no hostname: anyone who can reach the port reads the certificate
	tmpl := &x509.Certificate{
		SerialNumber: serial,
		Subject:      pkix.Name{CommonName: "sharedfs metad " + serial.Text(16)[:8]},
		DNSNames:     []string{ServerName},
		NotBefore:    now.Add(-5 * time.Minute),
		NotAfter:     now.Add(ValidFor),
		KeyUsage:     x509.KeyUsageDigitalSignature | x509.KeyUsageCertSign,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		// CA:TRUE for OpenSSL's depth-0 anchor rule (package comment);
		// path length 0, and clients pin the leaf exactly
		BasicConstraintsValid: true, IsCA: true, MaxPathLen: 0, MaxPathLenZero: true,
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		return nil, err
	}
	kder, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		return nil, err
	}
	certPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
	if err := writeNew(keyPath, pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: kder}), 0o600); err != nil {
		return nil, err
	}
	if err := writeNew(certPath, certPEM, 0o644); err != nil {
		os.Remove(keyPath)
		return nil, err
	}
	return certPEM, nil
}

// writeNew writes a file that must not exist yet, through a temporary
// name, so a crash leaves no half-written key under the real one.
func writeNew(path string, b []byte, mode os.FileMode) error {
	tmp := path + ".tmp"
	f, err := os.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, mode)
	if err != nil {
		return err
	}
	_, err = f.Write(b)
	if err == nil {
		err = f.Sync()
	}
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err == nil {
		err = os.Link(tmp, path) // fails when path appeared meanwhile
	}
	os.Remove(tmp)
	return err
}

// Fingerprint is the SHA-256 of a certificate's DER, hex (the pin).
func Fingerprint(c *x509.Certificate) string {
	s := sha256.Sum256(c.Raw)
	return hex.EncodeToString(s[:])
}

// LoadServer reads dir's key and certificate as a server config (TLS 1.3,
// HTTP/1.1 only: no ALPN, so a chunk connection stays one request at a
// time as in plaintext). It refuses a certificate that is not for
// ServerName or not valid now, and a key that does not match it.
func LoadServer(dir string) (*tls.Config, *x509.Certificate, error) {
	pair, err := tls.LoadX509KeyPair(filepath.Join(dir, CertFile), filepath.Join(dir, KeyFile))
	if err != nil {
		return nil, nil, fmt.Errorf("tls identity in %s (make it with `pt-sharedfs tls-cert -dir %s`): %w", dir, dir, err)
	}
	if st, err := os.Stat(filepath.Join(dir, KeyFile)); err == nil && st.Mode().Perm()&0o077 != 0 {
		return nil, nil, fmt.Errorf("%s is readable by others (%v): chmod 600", filepath.Join(dir, KeyFile), st.Mode().Perm())
	}
	leaf, err := x509.ParseCertificate(pair.Certificate[0])
	if err != nil {
		return nil, nil, err
	}
	if err := leaf.VerifyHostname(ServerName); err != nil {
		return nil, nil, fmt.Errorf("%s: %w", filepath.Join(dir, CertFile), err)
	}
	if now := time.Now(); now.Before(leaf.NotBefore) || now.After(leaf.NotAfter) {
		return nil, nil, fmt.Errorf("%s is valid %s..%s, not now", filepath.Join(dir, CertFile), leaf.NotBefore.UTC().Format(time.RFC3339), leaf.NotAfter.UTC().Format(time.RFC3339))
	}
	pair.Leaf = leaf
	return &tls.Config{Certificates: []tls.Certificate{pair}, MinVersion: tls.VersionTLS13}, leaf, nil
}

// ParsePins parses a pins bundle: one or more CERTIFICATE blocks, each for
// ServerName and CA:TRUE (as the control plane's parser requires: OpenSSL
// anchors on nothing else, so a bundle both sides take is the same). Any
// other block (a private key pasted by mistake into a file every host
// reads) is refused.
func ParsePins(b []byte) ([]*x509.Certificate, error) {
	var out []*x509.Certificate
	for {
		var blk *pem.Block
		blk, b = pem.Decode(b)
		if blk == nil {
			break
		}
		if blk.Type != "CERTIFICATE" {
			return nil, fmt.Errorf("a %s block: a pins file holds certificates only", blk.Type)
		}
		c, err := x509.ParseCertificate(blk.Bytes)
		if err != nil {
			return nil, err
		}
		if err := c.VerifyHostname(ServerName); err != nil {
			return nil, fmt.Errorf("certificate %.16s: %w", Fingerprint(c), err)
		}
		if !c.IsCA {
			return nil, fmt.Errorf("certificate %.16s is not CA:TRUE (the control plane's OpenSSL cannot anchor on it; make it with pt-sharedfs tls-cert)", Fingerprint(c))
		}
		out = append(out, c)
	}
	if len(out) == 0 {
		return nil, errors.New("no certificate")
	}
	if len(bytes.TrimSpace(b)) > 0 { // a half-written file (a torn last block) is not a smaller set
		return nil, errors.New("text after the last certificate (a partly written file?)")
	}
	return out, nil
}

// PinConfig: a client config that accepts exactly these certificates:
// standard verification against them as the only anchors (name, validity,
// key usage), then the presented leaf must be one of them byte for byte.
func PinConfig(certs ...*x509.Certificate) *tls.Config {
	pool := x509.NewCertPool()
	pins := map[[32]byte]bool{}
	for _, c := range certs {
		pool.AddCert(c)
		pins[sha256.Sum256(c.Raw)] = true
	}
	return &tls.Config{
		RootCAs:    pool,
		ServerName: ServerName,
		MinVersion: tls.VersionTLS13,
		VerifyConnection: func(cs tls.ConnectionState) error {
			if len(cs.PeerCertificates) == 0 {
				return errors.New("sfstls: metad presented no certificate")
			}
			if !pins[sha256.Sum256(cs.PeerCertificates[0].Raw)] {
				return fmt.Errorf("sfstls: metad certificate %.16s is not pinned", Fingerprint(cs.PeerCertificates[0]))
			}
			return nil
		},
	}
}

// Client runs a TLS handshake over nc within HandshakeTimeout (or timeout
// when shorter and positive). On failure nc is closed: nothing was or will
// be written to it in clear.
func Client(nc net.Conn, cfg *tls.Config, timeout time.Duration) (net.Conn, error) {
	if timeout <= 0 || timeout > HandshakeTimeout {
		timeout = HandshakeTimeout
	}
	tc := tls.Client(nc, cfg)
	tc.SetDeadline(time.Now().Add(timeout))
	if err := tc.Handshake(); err != nil {
		nc.Close()
		return nil, fmt.Errorf("tls to %s: %w", nc.RemoteAddr(), err)
	}
	tc.SetDeadline(time.Time{})
	return &rawTLS{Conn: tc, raw: nc}, nil
}

// rawTLS is a client's TLS connection whose Close drops the TCP connection
// at once, as a plaintext one's did: tls.Conn.Close first writes a
// close_notify alert and can wait up to 5 s for a peer that stopped
// reading, which would stretch the client's failover from a dead metad.
// Both protocols carried here frame every message (wire2 lengths, HTTP
// lengths), so a missing close_notify truncates nothing unnoticed.
type rawTLS struct {
	*tls.Conn
	raw net.Conn
}

func (c *rawTLS) Close() error { return c.raw.Close() }

// HTTPBase is a chunk or file API address as a base URL: https:// when tls
// is on (whatever scheme it was given), else as it was or http://.
func HTTPBase(addr string, tls bool) string {
	for _, p := range []string{"http://", "https://"} {
		if len(addr) >= len(p) && addr[:len(p)] == p {
			if !tls {
				return addr
			}
			addr = addr[len(p):]
		}
	}
	if tls {
		return "https://" + addr
	}
	return "http://" + addr
}

// firstByte peeks a connection's first byte without consuming it.
type firstByte struct {
	net.Conn
	br *bufio.Reader
}

func (c *firstByte) Read(b []byte) (int, error) {
	if c.br != nil {
		if c.br.Buffered() > 0 {
			return c.br.Read(b)
		}
		c.br = nil // drained: read the socket directly from now on
	}
	return c.Conn.Read(b)
}
