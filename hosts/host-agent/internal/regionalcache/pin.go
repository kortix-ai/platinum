package regionalcache

import (
	"crypto/sha256"
	"crypto/subtle"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
	"strings"
)

// SPKIPin is the SHA-256 digest of a certificate's DER-encoded
// SubjectPublicKeyInfo. Pinning the key rather than the certificate means a
// cache node can reissue its self-signed leaf (new serial, new notAfter,
// same key pair) without a control-plane round trip to re-pin every host.
type SPKIPin = [32]byte

// ParseSPKIPin decodes a hex-encoded sha256 SPKI pin. Anything other than
// exactly 64 hex characters is rejected outright, and so is any character
// that isn't hex. A pin that fails to parse must reject the endpoint at
// topology-parse time — never fall back to accepting the endpoint unpinned,
// and never truncate/pad into a shorter-but-still-comparable value, because
// a pin that silently becomes wrong just makes every dial fail closed to S3
// with no signal pointing back at the bad string.
func ParseSPKIPin(raw string) (SPKIPin, error) {
	var pin SPKIPin
	raw = strings.TrimSpace(raw)
	if len(raw) != hex.EncodedLen(len(pin)) {
		return pin, fmt.Errorf("spki pin must be %d hex characters (sha256 of SubjectPublicKeyInfo), got %d", hex.EncodedLen(len(pin)), len(raw))
	}
	decoded, err := hex.DecodeString(raw)
	if err != nil {
		return pin, fmt.Errorf("spki pin must be hex-encoded: %w", err)
	}
	copy(pin[:], decoded)
	return pin, nil
}

// pinnedTLSConfig trusts nothing but the given SPKI set. InsecureSkipVerify
// and VerifyPeerCertificate are set together, in this one composite literal,
// on purpose: Go only invokes VerifyPeerCertificate when InsecureSkipVerify
// is true (or when VerifyConnection replaces both), so setting them in two
// separate statements would leave a window where a later edit could drop one
// line and silently hand verification back to the system trust store — the
// exact "no pin -> default verification" fail-open this design exists to
// close off.
func pinnedTLSConfig(pins []SPKIPin) *tls.Config {
	return &tls.Config{
		MinVersion:         tls.VersionTLS12,
		InsecureSkipVerify: true, //nolint:gosec // verified below by pin, not by chain
		VerifyPeerCertificate: func(rawCerts [][]byte, _ [][]*x509.Certificate) error {
			if len(rawCerts) == 0 {
				return errors.New("regional cache: peer presented no certificate")
			}
			// Only the leaf. This is a pinned point-to-point link to a
			// disposable cache worker, not a PKI chain — there is nothing an
			// intermediate or root cert could tell us that the leaf's own key
			// doesn't already answer.
			cert, err := x509.ParseCertificate(rawCerts[0])
			if err != nil {
				return fmt.Errorf("regional cache: peer certificate did not parse: %w", err)
			}
			sum := sha256.Sum256(cert.RawSubjectPublicKeyInfo)
			for _, pin := range pins {
				if subtle.ConstantTimeCompare(sum[:], pin[:]) == 1 {
					return nil
				}
			}
			return errors.New("regional cache: peer SPKI does not match any pinned key")
		},
	}
}

// pinnedHTTPClient gives one endpoint its own *http.Transport carrying its
// own pinned tls.Config. This is deliberately NOT a single shared tls.Config
// (or Transport) keyed by endpoint address: a lookup miss on that shape —
// a typo'd host, a redirect, an endpoint dropped mid-swap — fails open to
// whatever the zero-value map entry verifies with, which is the system trust
// store. One Transport per endpoint means there is no map, so there is
// nothing to miss.
func pinnedHTTPClient(base *http.Client, pins []SPKIPin) *http.Client {
	var transport *http.Transport
	if base != nil {
		if t, ok := base.Transport.(*http.Transport); ok && t != nil {
			transport = t.Clone()
		}
	}
	if transport == nil {
		transport = http.DefaultTransport.(*http.Transport).Clone()
	}
	transport.TLSClientConfig = pinnedTLSConfig(pins)
	// The base may be a bare client (DefaultTransport, HTTP/2 on): see http1Only.
	http1Only(transport)
	client := &http.Client{Transport: transport, CheckRedirect: rejectRedirect}
	if base != nil {
		client.Timeout = base.Timeout
	}
	return client
}
