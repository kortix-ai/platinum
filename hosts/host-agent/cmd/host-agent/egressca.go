package main

// Per-sandbox certificate authority for HTTPS request transforms.
//
// ── Why this exists at all ──────────────────────────────────────────────────
// Injecting a header into an HTTPS request means being inside the TLS session,
// which means the guest has to trust a certificate we mint. There is no other
// construction: a header is not visible, let alone writable, from outside.
//
// ── How the blast radius is kept small ──────────────────────────────────────
//   - One CA per SANDBOX, not per host or per fleet. The authority a guest is
//     asked to trust can sign for that guest's connections and nothing else.
//   - Created ONLY when the sandbox's policy actually carries a transform rule.
//     Domain filtering reads SNI in the clear and never needs one, so the
//     overwhelmingly common case installs no CA anywhere.
//   - The private key is written to the sandbox's jail directory, 0600, root
//     only. It never crosses the vsock — only the certificate does — and it dies
//     with the jail dir when the sandbox is deleted.
//   - It lives on disk rather than in memory on purpose: a host-agent restart
//     must not leave a guest trusting an authority whose key we have forgotten,
//     because every subsequent leaf would fail verification inside the guest and
//     the sandbox's HTTPS would break with no obvious cause.
//
// ── What it does NOT do ─────────────────────────────────────────────────────
// Terminating the guest's TLS does not mean skipping the origin's. The upstream
// leg is a normal verified TLS client connection against the host's system
// roots (see dialUpstream in egressproxy.go). A transform must never be a way
// to downgrade the connection the guest thinks it has.

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/pem"
	"fmt"
	"log"
	"math/big"
	"os"
	"path/filepath"
	"sync"
	"time"
)

const (
	caCertFile = "egress-ca.crt"
	caKeyFile  = "egress-ca.key"
	// guestCAPath is where the certificate lands inside the guest. Also the
	// value of NODE_EXTRA_CA_CERTS, so it must stay stable.
	guestCAPath = "/usr/local/share/ca-certificates/pt-egress.crt"
	// caMarker identifies our block when appending to a distro CA bundle, so a
	// re-apply is idempotent instead of appending a duplicate every time.
	caMarker = "# platinum-egress-ca"
)

// sandboxCA is a loaded authority plus its per-hostname leaf cache.
type sandboxCA struct {
	sandboxID string
	cert      *x509.Certificate
	key       *ecdsa.PrivateKey
	// pemCert is the certificate the guest is asked to trust.
	pemCert []byte

	mu     sync.Mutex
	leaves map[string]*tls.Certificate
}

var (
	caMu    sync.Mutex
	caCache = map[string]*sandboxCA{} // sandboxID → CA
)

// loadOrCreateSandboxCA returns the sandbox's authority, generating it on first
// use. Idempotent and safe under concurrent calls.
func loadOrCreateSandboxCA(sandboxID, jailDir string) (*sandboxCA, error) {
	caMu.Lock()
	defer caMu.Unlock()
	if ca, ok := caCache[sandboxID]; ok {
		return ca, nil
	}
	certPath := filepath.Join(jailDir, caCertFile)
	keyPath := filepath.Join(jailDir, caKeyFile)

	if certPEM, err := os.ReadFile(certPath); err == nil {
		if keyPEM, err := os.ReadFile(keyPath); err == nil {
			if ca, err := parseCA(sandboxID, certPEM, keyPEM); err == nil {
				caCache[sandboxID] = ca
				return ca, nil
			}
			// A corrupt pair is regenerated below rather than fataled: the guest
			// re-imports the certificate on every apply, so recovery is automatic.
			log.Printf("[egress-ca] %s: stored CA unusable, regenerating", sandboxID)
		}
	}

	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, fmt.Errorf("generate CA key: %w", err)
	}
	serial, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 128))
	if err != nil {
		return nil, fmt.Errorf("serial: %w", err)
	}
	now := time.Now()
	tmpl := &x509.Certificate{
		SerialNumber: serial,
		Subject: pkix.Name{
			Organization: []string{"Platinum"},
			CommonName:   "Platinum egress proxy (sandbox " + sandboxID + ")",
		},
		// Backdated an hour: a restored clone's clock can lag real time until
		// guestSyncClock runs, and a certificate that is not yet valid inside the
		// guest fails in a way that looks like an unrelated TLS bug.
		NotBefore:             now.Add(-1 * time.Hour),
		NotAfter:              now.AddDate(1, 0, 0),
		IsCA:                  true,
		BasicConstraintsValid: true,
		MaxPathLen:            0,
		MaxPathLenZero:        true,
		KeyUsage:              x509.KeyUsageCertSign | x509.KeyUsageDigitalSignature,
		// Constrain what this authority may vouch for. A guest that trusts it is
		// not thereby trusting it for code signing, e-mail, or anything else.
		ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		return nil, fmt.Errorf("self-sign CA: %w", err)
	}
	certPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
	keyDER, err := x509.MarshalECPrivateKey(key)
	if err != nil {
		return nil, fmt.Errorf("marshal CA key: %w", err)
	}
	keyPEM := pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: keyDER})

	if err := os.MkdirAll(jailDir, 0o700); err != nil {
		return nil, err
	}
	// 0600 before any content is written: the key must never exist, even for an
	// instant, at a mode another user could read.
	if err := os.WriteFile(keyPath, keyPEM, 0o600); err != nil {
		return nil, fmt.Errorf("write CA key: %w", err)
	}
	if err := os.WriteFile(certPath, certPEM, 0o644); err != nil {
		return nil, fmt.Errorf("write CA cert: %w", err)
	}
	ca, err := parseCA(sandboxID, certPEM, keyPEM)
	if err != nil {
		return nil, err
	}
	caCache[sandboxID] = ca
	log.Printf("[egress-ca] %s: generated per-sandbox MITM authority", sandboxID)
	return ca, nil
}

func parseCA(sandboxID string, certPEM, keyPEM []byte) (*sandboxCA, error) {
	cb, _ := pem.Decode(certPEM)
	kb, _ := pem.Decode(keyPEM)
	if cb == nil || kb == nil {
		return nil, fmt.Errorf("malformed CA PEM")
	}
	cert, err := x509.ParseCertificate(cb.Bytes)
	if err != nil {
		return nil, err
	}
	key, err := x509.ParseECPrivateKey(kb.Bytes)
	if err != nil {
		return nil, err
	}
	return &sandboxCA{
		sandboxID: sandboxID, cert: cert, key: key, pemCert: certPEM,
		leaves: map[string]*tls.Certificate{},
	}, nil
}

// forgetSandboxCA drops the in-memory handle at teardown. The on-disk pair goes
// with the jail directory.
func forgetSandboxCA(sandboxID string) {
	caMu.Lock()
	delete(caCache, sandboxID)
	caMu.Unlock()
}

// leafFor mints (and caches) a server certificate for one hostname.
func (ca *sandboxCA) leafFor(host string) (*tls.Certificate, error) {
	ca.mu.Lock()
	defer ca.mu.Unlock()
	if c, ok := ca.leaves[host]; ok {
		return c, nil
	}
	// The cache is per sandbox and hostnames come from a validated allow-list of
	// at most 32 entries, so it cannot be grown without bound by guest traffic.
	// Guard anyway — the SNI reaching here is attacker-chosen in principle.
	if len(ca.leaves) > 256 {
		ca.leaves = map[string]*tls.Certificate{}
	}
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, err
	}
	serial, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 128))
	if err != nil {
		return nil, err
	}
	now := time.Now()
	tmpl := &x509.Certificate{
		SerialNumber:          serial,
		Subject:               pkix.Name{CommonName: host},
		DNSNames:              []string{host},
		NotBefore:             now.Add(-1 * time.Hour),
		NotAfter:              now.AddDate(0, 3, 0),
		KeyUsage:              x509.KeyUsageDigitalSignature | x509.KeyUsageKeyEncipherment,
		ExtKeyUsage:           []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		BasicConstraintsValid: true,
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, ca.cert, &key.PublicKey, ca.key)
	if err != nil {
		return nil, err
	}
	leaf := &tls.Certificate{
		Certificate: [][]byte{der, ca.cert.Raw},
		PrivateKey:  key,
	}
	ca.leaves[host] = leaf
	return leaf, nil
}

// installCAInGuest imports the authority into the running guest's trust store.
//
// Runs over the existing vsock exec channel, so it works identically for a cold
// boot and for a restored clone, and needs no change to pt-init or to any
// template. Only the CERTIFICATE crosses the boundary.
//
// Best-effort by design across distro layouts: Debian/Ubuntu
// (update-ca-certificates), RHEL/Fedora (update-ca-trust), and a direct append
// to whichever bundle exists for images that ship neither. The env vars cover
// the runtimes that carry their own bundle and ignore the system store
// entirely — Node and Python/requests being the two that matter in practice.
func installCAInGuest(sandboxID string, ca *sandboxCA) error {
	b64 := base64.StdEncoding.EncodeToString(ca.pemCert)
	script := `set -e
mkdir -p /usr/local/share/ca-certificates /etc/ssl/certs
printf '%s' '` + b64 + `' | base64 -d > ` + guestCAPath + `
chmod 0644 ` + guestCAPath + `
if command -v update-ca-certificates >/dev/null 2>&1; then
  update-ca-certificates >/dev/null 2>&1 || true
elif command -v update-ca-trust >/dev/null 2>&1; then
  mkdir -p /etc/pki/ca-trust/source/anchors
  cp ` + guestCAPath + ` /etc/pki/ca-trust/source/anchors/pt-egress.crt
  update-ca-trust extract >/dev/null 2>&1 || true
fi
BUNDLE=""
for b in /etc/ssl/certs/ca-certificates.crt /etc/pki/tls/certs/ca-bundle.crt /etc/ssl/cert.pem; do
  if [ -f "$b" ]; then BUNDLE="$b"; break; fi
done
if [ -z "$BUNDLE" ]; then
  BUNDLE=/etc/ssl/certs/ca-certificates.crt
  : > "$BUNDLE"
fi
if ! grep -qF '` + caMarker + `' "$BUNDLE" 2>/dev/null; then
  { printf '\n%s\n' '` + caMarker + `'; cat ` + guestCAPath + `; } >> "$BUNDLE"
fi
# Runtimes that ship their own trust store and ignore the system one.
for f in /etc/pt-env /etc/environment; do
  [ -f "$f" ] || : > "$f"
  sed -i '/^NODE_EXTRA_CA_CERTS=/d;/^REQUESTS_CA_BUNDLE=/d;/^SSL_CERT_FILE=/d;/^CURL_CA_BUNDLE=/d' "$f" 2>/dev/null || true
  printf 'NODE_EXTRA_CA_CERTS=%s\nREQUESTS_CA_BUNDLE=%s\nSSL_CERT_FILE=%s\nCURL_CA_BUNDLE=%s\n' \
    '` + guestCAPath + `' "$BUNDLE" "$BUNDLE" "$BUNDLE" >> "$f"
done
mkdir -p /etc/profile.d
printf 'export NODE_EXTRA_CA_CERTS=%s\nexport REQUESTS_CA_BUNDLE=%s\nexport SSL_CERT_FILE=%s\nexport CURL_CA_BUNDLE=%s\n' \
  '` + guestCAPath + `' "$BUNDLE" "$BUNDLE" "$BUNDLE" > /etc/profile.d/pt-egress-ca.sh
printf 'ok %s' "$BUNDLE"`

	out, err := guestExec(sandboxID, []string{"sh", "-lc", script}, 20*time.Second)
	if err != nil {
		return fmt.Errorf("install CA in guest: %w", err)
	}
	log.Printf("[egress-ca] %s: trust store updated (%v)", sandboxID, out)
	return nil
}

// removeCAFromGuest revokes the trust when a policy stops needing it. Without
// this, dropping every transform rule would leave the guest still trusting an
// authority whose key is still on the host — a capability with no remaining
// purpose, which is the definition of one that should not exist.
func removeCAFromGuest(sandboxID string) {
	script := `set +e
rm -f ` + guestCAPath + ` /etc/pki/ca-trust/source/anchors/pt-egress.crt /etc/profile.d/pt-egress-ca.sh
for b in /etc/ssl/certs/ca-certificates.crt /etc/pki/tls/certs/ca-bundle.crt /etc/ssl/cert.pem; do
  [ -f "$b" ] || continue
  grep -qF '` + caMarker + `' "$b" || continue
  awk 'BEGIN{skip=0} /` + caMarker + `/{skip=1;next} skip==1 && /END CERTIFICATE/{skip=0;next} skip==0{print}' "$b" > "$b.pt" && mv "$b.pt" "$b"
done
command -v update-ca-certificates >/dev/null 2>&1 && update-ca-certificates --fresh >/dev/null 2>&1
command -v update-ca-trust >/dev/null 2>&1 && update-ca-trust extract >/dev/null 2>&1
for f in /etc/pt-env /etc/environment; do
  [ -f "$f" ] && sed -i '/^NODE_EXTRA_CA_CERTS=/d;/^REQUESTS_CA_BUNDLE=/d;/^SSL_CERT_FILE=/d;/^CURL_CA_BUNDLE=/d' "$f"
done
printf 'ok'`
	if _, err := guestExec(sandboxID, []string{"sh", "-lc", script}, 20*time.Second); err != nil {
		log.Printf("[egress-ca] %s: WARN could not remove CA from guest: %v", sandboxID, err)
	}
}
