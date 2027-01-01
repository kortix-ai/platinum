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
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/pem"
	"fmt"
	"io"
	"log"
	"math/big"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

const (
	caCertFile = "egress-ca.crt"
	caKeyFile  = "egress-ca.key"
	// Durable proof that the matching public authority was installed in this
	// sandbox's disk. It survives an agent restart and stop→start, so those
	// paths do not needlessly run update-ca-certificates again.
	caGuestReadyFile = "egress-ca.guest-ready"
	// guestCAPath is where the certificate lands inside the guest. Also the
	// value of NODE_EXTRA_CA_CERTS, so it must stay stable.
	guestCAPath = "/etc/pt-egress-ca.crt"
	// guestCABundlePath contains the image's ordinary public roots plus the
	// per-sandbox authority. Python, curl and OpenSSL need the combined file:
	// pointing them at the Platinum root alone would break every direct TLS
	// connection that the per-destination proxy deliberately splices.
	guestCABundlePath = "/etc/pt-egress-ca-bundle.crt"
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
	// guestCAPrepared records the exact authority written into the current
	// boot overlay before CH starts. It is only a readiness optimization; the
	// durable certificate remains in the overlay and the private key remains
	// host-only in the jail.
	guestCAPrepared = map[string]string{} // sandboxID → CA serial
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
	delete(guestCAPrepared, sandboxID)
	caMu.Unlock()
	_ = os.Remove(filepath.Join(dataRoot, "vms", sandboxID, caGuestReadyFile))
}

// releaseSandboxCAHandle is the TAP-teardown form: drop private material from
// this process, but keep the durable "this exact public CA reached the guest"
// marker beside a stopped sandbox's disk. stop→start preserves that jail and
// authority, so deleting the marker would force a redundant live guest install
// on every resume. Delete/archive still remove the whole jail; a live policy
// that stops needing a CA uses forgetSandboxCA above and removes the marker.
func releaseSandboxCAHandle(sandboxID string) {
	caMu.Lock()
	delete(caCache, sandboxID)
	delete(guestCAPrepared, sandboxID)
	caMu.Unlock()
}

func recordGuestCAReady(sandboxID string, ca *sandboxCA) error {
	if ca == nil || ca.cert == nil {
		return fmt.Errorf("missing CA")
	}
	serial := ca.cert.SerialNumber.String()
	path := filepath.Join(dataRoot, "vms", sandboxID, caGuestReadyFile)
	if err := os.WriteFile(path, []byte(serial+"\n"), 0o600); err != nil {
		return err
	}
	caMu.Lock()
	guestCAPrepared[sandboxID] = serial
	caMu.Unlock()
	return nil
}

// prepareCAInOverlay installs public trust material into the freshly cloned
// ext4 while it is still offline. This keeps CA setup ahead of the image
// entrypoint without paying a guaranteed-failing vsock dial before CH exists.
//
// Only the public certificate and a combined public-root bundle cross into the
// guest. The signing key never leaves <jail>/egress-ca.key.
func prepareCAInOverlay(overlayPath, jailDir string, ca *sandboxCA) (map[string]string, error) {
	certStage := filepath.Join(jailDir, "egress-ca.guest")
	if err := os.WriteFile(certStage, ca.pemCert, 0o644); err != nil {
		return nil, fmt.Errorf("stage guest CA: %w", err)
	}
	defer os.Remove(certStage)
	if err := replaceFileInExt4(overlayPath, guestCAPath, certStage, 0o100644); err != nil {
		return nil, fmt.Errorf("inject guest CA: %w", err)
	}
	if got, err := ext4FileSizeWithin(overlayPath, guestCAPath, guestCADebugfsTimeout); err != nil || got != int64(len(ca.pemCert)) {
		return nil, fmt.Errorf("verify guest CA: size=%d want=%d err=%v", got, len(ca.pemCert), err)
	}

	// Read, extend and write a COPY of the image bundle. Never mutate the
	// image's canonical bundle: direct/spliced destinations must retain their
	// normal public-root behavior, and removing a transform must be reversible.
	bundleStage := filepath.Join(jailDir, "egress-ca.bundle")
	defer os.Remove(bundleStage)
	var source string
	var base []byte
	for _, candidate := range []string{
		"/etc/ssl/certs/ca-certificates.crt",
		"/etc/pki/tls/certs/ca-bundle.crt",
		"/etc/ssl/cert.pem",
	} {
		_ = os.Remove(bundleStage)
		if b, ok := dumpGuestCABundle(overlayPath, candidate, bundleStage, ca.sandboxID); ok {
			source, base = candidate, b
			break
		}
	}
	// NO BUNDLE IN THE IMAGE IS NOT A FAILURE.
	//
	// This used to hard-fail, and on 2026-08-09 it killed sandbox.create for a
	// tenant whose template was built FROM ubuntu:22.04 — which ships no
	// ca-certificates package, so none of the three candidates above exist
	// (verified: all three MISSING in the official image). The customer saw
	//
	//   [failed_start] prepare create-time guest trust:
	//   no supported CA bundle in guest image
	//
	// Refusing was backwards. We are here because the sandbox has egress
	// transforms, which means ALL of its TLS terminates on our proxy and is
	// re-signed by the CA we just injected. The image had no public roots to
	// preserve, so a bundle containing only our CA loses nothing and is the
	// difference between the guest's HTTPS working and the sandbox not booting.
	//
	// An image WITH a bundle keeps the old behaviour exactly: its roots first,
	// ours appended behind the marker. A bundle over guestCABundleMax is
	// treated as no bundle (dumpGuestCABundle).
	if source == "" {
		source = "(none — image ships no CA bundle)"
	}
	combined := bytes.NewBuffer(combineCABundle(base, ca.pemCert))
	if err := os.WriteFile(bundleStage, combined.Bytes(), 0o644); err != nil {
		return nil, fmt.Errorf("stage combined guest CA bundle: %w", err)
	}
	if err := replaceFileInExt4(overlayPath, guestCABundlePath, bundleStage, 0o100644); err != nil {
		return nil, fmt.Errorf("inject combined guest CA bundle: %w", err)
	}
	if got, err := ext4FileSizeWithin(overlayPath, guestCABundlePath, guestCADebugfsTimeout); err != nil || got != int64(combined.Len()) {
		return nil, fmt.Errorf("verify combined guest CA bundle: size=%d want=%d err=%v", got, combined.Len(), err)
	}

	if err := recordGuestCAReady(ca.sandboxID, ca); err != nil {
		return nil, fmt.Errorf("record prepared guest CA: %w", err)
	}
	log.Printf("[egress-ca] %s: public trust prepared offline from %s", ca.sandboxID, source)
	return map[string]string{
		"NODE_EXTRA_CA_CERTS": guestCAPath,
		"REQUESTS_CA_BUNDLE":  guestCABundlePath,
		"SSL_CERT_FILE":       guestCABundlePath,
		"CURL_CA_BUNDLE":      guestCABundlePath,
	}, nil
}

// guestCABundleMax is the largest image CA bundle copied out of a guest's
// rootfs. A real one is 200-300 KiB (Debian/Ubuntu ca-certificates, RHEL's
// ca-bundle.crt). The file is the guest's to write: root in the VM can make
// /etc/ssl/certs/ca-certificates.crt gigabytes long, or a sparse terabyte,
// and then stop and start. debugfs dump wrote all of it onto the host data
// disk and os.ReadFile then read all of it into the agent, on every cold boot
// and on every retry of one: a disk filled, or an agent killed for memory,
// by one tenant.
const guestCABundleMax = 4 << 20

// guestCADebugfsTimeout bounds each debugfs run over the guest's image here.
// They take milliseconds; one that runs longer is parsing an image built to
// make it, and it would hold the sandbox's start for as long as it ran.
const guestCADebugfsTimeout = 20 * time.Second

// dumpGuestCABundle copies one candidate CA bundle out of the image to stage
// and returns its bytes, or false when the candidate is not a usable bundle.
//
// Its size is read from the inode BEFORE anything is copied, and one over
// guestCABundleMax is refused without a dump. A refused bundle is a missing
// bundle, exactly: the next candidate is tried, and with none the guest
// trusts our CA alone (see NO BUNDLE IN THE IMAGE below). The read of the
// staged copy is capped as well, so a dump larger than the size stat reported
// is refused too, never read whole.
func dumpGuestCABundle(overlayPath, candidate, stage, sandboxID string) ([]byte, bool) {
	size, err := ext4FileSizeWithin(overlayPath, candidate, guestCADebugfsTimeout)
	if err != nil || size <= 0 {
		return nil, false // absent (debugfs prints no Size), or empty
	}
	if size > guestCABundleMax {
		log.Printf("[egress-ca] %s: %s in the image is %d bytes, over the %d byte cap; not copied (treated as absent)",
			sandboxID, candidate, size, guestCABundleMax)
		return nil, false
	}
	dump := guestFS(overlayPath, "debugfs", "-R", "dump "+candidate+" "+stage, overlayPath).readOnly()
	dump.Writes = []string{stage} // guestfs_jail.go: the one host file it may write
	dump.Timeout = guestCADebugfsTimeout
	if _, err := dump.combinedOutput(); err != nil {
		return nil, false // debugfs diagnostics are noisy for expected missing candidates
	}
	b, err := readFileCapped(stage, guestCABundleMax)
	if err != nil {
		log.Printf("[egress-ca] %s: staged %s: %v (treated as absent)", sandboxID, candidate, err)
		return nil, false
	}
	if len(b) == 0 || !bytes.Contains(b, []byte("-----BEGIN CERTIFICATE-----")) {
		return nil, false
	}
	return b, true
}

// readFileCapped reads path whole, or fails without reading more than limit+1
// bytes of it.
func readFileCapped(path string, limit int64) ([]byte, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	b, err := io.ReadAll(io.LimitReader(f, limit+1))
	if err != nil {
		return nil, err
	}
	if int64(len(b)) > limit {
		return nil, fmt.Errorf("larger than %d bytes", limit)
	}
	return b, nil
}

func caPreparedForBoot(sandboxID string, ca *sandboxCA) bool {
	if ca == nil || ca.cert == nil {
		return false
	}
	serial := ca.cert.SerialNumber.String()
	caMu.Lock()
	ready := guestCAPrepared[sandboxID] == serial
	caMu.Unlock()
	if ready {
		return true
	}
	b, err := os.ReadFile(filepath.Join(dataRoot, "vms", sandboxID, caGuestReadyFile))
	if err != nil || strings.TrimSpace(string(b)) != serial {
		return false
	}
	caMu.Lock()
	guestCAPrepared[sandboxID] = serial
	caMu.Unlock()
	return true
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
	if bootsFromVolume(sandboxID) {
		// A volume root keeps the authority in the agent's tmpfs, never on
		// the disk every commit and fork carries (bootenv.go).
		if err := runEnv(sandboxID, runEnvRequest{CACert: string(ca.pemCert)}); err != nil {
			return fmt.Errorf("install CA in guest: %w", err)
		}
		if err := recordGuestCAReady(sandboxID, ca); err != nil {
			return fmt.Errorf("record installed guest CA: %w", err)
		}
		log.Printf("[egress-ca] %s: run trust updated over vsock", sandboxID)
		return nil
	}
	script := guestCAInstallScript(base64.StdEncoding.EncodeToString(ca.pemCert))
	out, err := guestExec(sandboxID, []string{"sh", "-c", guestPathPrefix + script}, 20*time.Second)
	if err != nil {
		return fmt.Errorf("install CA in guest: %w", err)
	}
	if err := recordGuestCAReady(sandboxID, ca); err != nil {
		return fmt.Errorf("record installed guest CA: %w", err)
	}
	log.Printf("[egress-ca] %s: trust store updated (%v)", sandboxID, out)
	return nil
}

// guestCAInstallScript installs the authority into a RUNNING guest.
//
// Three places, because clients find their trust in three different ways:
//
//  1. The system store, which clients that use OpenSSL's defaults read with no
//     environment at all (Python's ssl/urllib, curl, wget, git). Debian, Ubuntu
//     and Alpine's update-ca-certificates only adds what is staged in
//     /usr/local/share/ca-certificates/ — this script used to call it WITHOUT
//     staging the certificate, so the hashed directory OpenSSL searches
//     (capath, <subject-hash>.N) never received it. An image whose OpenSSL has a
//     capath but no default bundle file — mcr.microsoft.com/devcontainers/
//     universal, the Kortix template the bench twin mirrors — then rejected the
//     proxy for every such client (giga secrets.binding_injects_on_egress,
//     2026-10-16). Where no tool exists, the hash link is made directly.
//  2. The distro bundle FILE, appended behind caMarker, for clients that read it.
//  3. A stable copy of that bundle at guestCABundlePath, which the environment
//     variables point at — the same path the create-time install uses, so a
//     sandbox's trust settings do not depend on how its secret was bound. The
//     in-VM agent gives every new command these variables from /etc/pt-env as it
//     is now (invm-agent hosttrust.go); Node and Python requests read only them.
func guestCAInstallScript(b64 string) string {
	return `set -e
mkdir -p /usr/local/share/ca-certificates /etc/ssl/certs
printf '%s' '` + b64 + `' | base64 -d > ` + guestCAPath + `
chmod 0644 ` + guestCAPath + `
if command -v update-ca-certificates >/dev/null 2>&1; then
  cp ` + guestCAPath + ` /usr/local/share/ca-certificates/pt-egress.crt
  update-ca-certificates >/dev/null 2>&1 || true
elif command -v update-ca-trust >/dev/null 2>&1; then
  mkdir -p /etc/pki/ca-trust/source/anchors
  cp ` + guestCAPath + ` /etc/pki/ca-trust/source/anchors/pt-egress.crt
  update-ca-trust extract >/dev/null 2>&1 || true
fi
# OpenSSL's hashed directory finds a CA only as <subject-hash>.N. Done here as
# well for images whose trust tool did not run or does not exist.
if command -v openssl >/dev/null 2>&1; then
  h=$(openssl x509 -hash -noout -in ` + guestCAPath + ` 2>/dev/null || true)
  if [ -n "$h" ]; then
    for d in /etc/ssl/certs /usr/lib/ssl/certs; do
      [ -d "$d" ] || continue
      i=0
      while [ "$i" -lt 10 ]; do
        f="$d/$h.$i"
        if [ -e "$f" ]; then
          cmp -s "$f" ` + guestCAPath + ` && break
        else
          ln -s ` + guestCAPath + ` "$f" && break
        fi
        i=$((i+1))
      done
    done
  fi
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
# The stable copy the environment points at (see above). Fatal when it fails:
# variables pointing at a missing bundle break every TLS client that reads them.
cp "$BUNDLE" ` + guestCABundlePath + `.pt
chmod 0644 ` + guestCABundlePath + `.pt
mv -f ` + guestCABundlePath + `.pt ` + guestCABundlePath + `
# Runtimes that ship their own trust store and ignore the system one.
for f in /etc/pt-env /etc/environment; do
  [ -f "$f" ] || : > "$f"
  sed -i '/^NODE_EXTRA_CA_CERTS=/d;/^REQUESTS_CA_BUNDLE=/d;/^SSL_CERT_FILE=/d;/^CURL_CA_BUNDLE=/d' "$f" 2>/dev/null || true
  printf 'NODE_EXTRA_CA_CERTS=%s\nREQUESTS_CA_BUNDLE=%s\nSSL_CERT_FILE=%s\nCURL_CA_BUNDLE=%s\n' \
    '` + guestCAPath + `' '` + guestCABundlePath + `' '` + guestCABundlePath + `' '` + guestCABundlePath + `' >> "$f"
done
mkdir -p /etc/profile.d
printf 'export NODE_EXTRA_CA_CERTS=%s\nexport REQUESTS_CA_BUNDLE=%s\nexport SSL_CERT_FILE=%s\nexport CURL_CA_BUNDLE=%s\n' \
  '` + guestCAPath + `' '` + guestCABundlePath + `' '` + guestCABundlePath + `' '` + guestCABundlePath + `' > /etc/profile.d/pt-egress-ca.sh
printf 'ok %s' "$BUNDLE"`
}

// removeCAFromGuest revokes the trust when a policy stops needing it. Without
// this, dropping every transform rule would leave the guest still trusting an
// authority whose key is still on the host — a capability with no remaining
// purpose, which is the definition of one that should not exist.
func removeCAFromGuest(sandboxID string) {
	if bootsFromVolume(sandboxID) {
		if err := runEnv(sandboxID, runEnvRequest{ClearCA: true}); err != nil {
			log.Printf("[egress-ca] %s: WARN could not remove CA from guest: %v", sandboxID, err)
		}
		return
	}
	script := `set +e
rm -f ` + guestCAPath + ` /etc/pki/ca-trust/source/anchors/pt-egress.crt /etc/profile.d/pt-egress-ca.sh
rm -f /usr/local/share/ca-certificates/pt-egress.crt
for d in /etc/ssl/certs /usr/lib/ssl/certs; do
  [ -d "$d" ] || continue
  for f in "$d"/*.[0-9]; do
    [ -L "$f" ] && [ "$(readlink "$f")" = ` + guestCAPath + ` ] && rm -f "$f"
  done
done
for b in /etc/ssl/certs/ca-certificates.crt /etc/pki/tls/certs/ca-bundle.crt /etc/ssl/cert.pem; do
  [ -f "$b" ] || continue
  grep -qF '` + caMarker + `' "$b" || continue
  awk 'BEGIN{skip=0} /` + caMarker + `/{skip=1;next} skip==1 && /END CERTIFICATE/{skip=0;next} skip==0{print}' "$b" > "$b.pt" && mv "$b.pt" "$b"
done
command -v update-ca-certificates >/dev/null 2>&1 && update-ca-certificates --fresh >/dev/null 2>&1
command -v update-ca-trust >/dev/null 2>&1 && update-ca-trust extract >/dev/null 2>&1
# Processes created with a secret policy keep SSL_CERT_FILE pointing at the
# combined-copy path for their lifetime. Preserve that path with ordinary
# public roots after detaching the secret; deleting it would break unrelated
# HTTPS in an otherwise healthy, still-running sandbox.
for b in /etc/ssl/certs/ca-certificates.crt /etc/pki/tls/certs/ca-bundle.crt /etc/ssl/cert.pem; do
  if [ -s "$b" ]; then cp "$b" ` + guestCABundlePath + `; break; fi
done
for f in /etc/pt-env /etc/environment; do
  [ -f "$f" ] && sed -i '/^NODE_EXTRA_CA_CERTS=/d;/^REQUESTS_CA_BUNDLE=/d;/^SSL_CERT_FILE=/d;/^CURL_CA_BUNDLE=/d' "$f"
done
printf 'ok'`
	if _, err := guestExec(sandboxID, []string{"sh", "-c", guestPathPrefix + script}, 20*time.Second); err != nil {
		log.Printf("[egress-ca] %s: WARN could not remove CA from guest: %v", sandboxID, err)
	}
}

// combineCABundle builds the guest's trust bundle: the image's own roots (if it
// had any) followed by our egress CA behind caMarker.
//
// Pure and separate so the empty-base case is testable without an ext4 image, a
// debugfs, or a running guest. That case is the whole point: it used to be an
// error return, and it broke sandbox.create for every template built from a
// minimal base like ubuntu:22.04, which ships no ca-certificates at all.
//
// The marker is what makes the append reversible — removing a transform strips
// from the marker on, so the image's original roots survive round-tripping.
func combineCABundle(base, pemCert []byte) []byte {
	var out bytes.Buffer
	out.Write(base)
	// Only pad when there is something to pad. A missing newline between the
	// last existing root and our marker would splice two PEM blocks into one
	// unparseable record, and OpenSSL stops reading the bundle at that point —
	// silently dropping every root after it.
	if len(base) > 0 && base[len(base)-1] != '\n' {
		out.WriteByte('\n')
	}
	out.WriteString(caMarker)
	out.WriteByte('\n')
	out.Write(pemCert)
	return out.Bytes()
}
