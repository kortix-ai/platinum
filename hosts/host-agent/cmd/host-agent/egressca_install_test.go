package main

// A secret bound to a RUNNING sandbox must be trusted by the clients its commands
// start, on every common image.
//
// On the bench twin's kortix-twin template (mcr.microsoft.com/devcontainers/
// universal) Python's OpenSSL has no default bundle FILE, only the hashed
// directory (cafile=None, capath=/usr/lib/ssl/certs). The runtime install ran
// update-ca-certificates without staging the certificate in
// /usr/local/share/ca-certificates/, so the directory never got it, and every
// /exec'd urllib/curl client rejected the egress proxy (giga
// secrets.binding_injects_on_egress, 2026-10-16). Same script on python:3.12-slim
// with /usr/lib/ssl/cert.pem removed reproduces it exactly.

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/pem"
	"math/big"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestInstallStagesTheCABeforeUpdateCACertificates(t *testing.T) {
	s := guestCAInstallScript("QUJD")
	stage := strings.Index(s, "/usr/local/share/ca-certificates/pt-egress.crt")
	update := strings.Index(s, "\n  update-ca-certificates >/dev/null") // the call, not the `command -v` probe
	if stage < 0 || update < 0 || stage > update {
		t.Fatalf("the certificate must be staged before update-ca-certificates runs (stage@%d update@%d)", stage, update)
	}
	if !strings.Contains(s, "openssl x509 -hash -noout") {
		t.Fatal("no hash-link fallback for images without a trust tool")
	}
}

func TestInstallPointsTheEnvironmentAtTheStableBundle(t *testing.T) {
	// Same path the create-time install uses, so a sandbox's trust settings do not
	// depend on whether its secret was bound before or after it started.
	s := guestCAInstallScript("QUJD")
	if !strings.Contains(s, "mv -f "+guestCABundlePath+".pt "+guestCABundlePath) {
		t.Fatal("the stable bundle copy is not written")
	}
	for _, line := range strings.Split(s, "\n") {
		if strings.Contains(line, "REQUESTS_CA_BUNDLE") && strings.Contains(line, `"$BUNDLE"`) {
			t.Fatalf("an environment variable still points at the distro bundle: %s", line)
		}
	}
}

func TestRemovalDropsTheHashLinks(t *testing.T) {
	src, err := os.ReadFile("egressca.go")
	if err != nil {
		t.Fatal(err)
	}
	body := string(src)
	i := strings.Index(body, "func removeCAFromGuest")
	if i < 0 || !strings.Contains(body[i:], `[ "$(readlink "$f")" = `+"` + guestCAPath + `") {
		t.Fatal("removal must delete the <hash>.N links the install made")
	}
}

// End to end in real images. Needs docker; skipped where there is none (CI's Go
// lane), run locally with `go test -run InRealImages`.
func TestRuntimeTrustInRealImages(t *testing.T) {
	if testing.Short() {
		t.Skip("short")
	}
	if err := exec.Command("docker", "info").Run(); err != nil {
		t.Skip("no docker")
	}
	dir := t.TempDir()
	mintTestCA(t, dir)
	b, _ := os.ReadFile(filepath.Join(dir, "ca.crt"))
	if err := os.WriteFile(filepath.Join(dir, "install.sh"), []byte(guestCAInstallScript(base64.StdEncoding.EncodeToString(b))), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "probe.sh"), []byte(trustProbe), 0o755); err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct{ name, image, kortixLike string }{
		{"debian slim", "python:3.12-slim", "0"},
		{"capath only (kortix-twin's layout)", "python:3.12-slim", "1"},
		{"alpine", "python:3.12-alpine", "0"},
	} {
		t.Run(c.name, func(t *testing.T) {
			out, err := exec.Command("docker", "run", "--rm", "-e", "KORTIX_LIKE="+c.kortixLike, "-v", dir+":/ca", c.image, "sh", "/ca/probe.sh").CombinedOutput()
			got := string(out)
			if err != nil || !strings.Contains(got, "before=REFUSED") || !strings.Contains(got, "after=TRUSTED") {
				t.Fatalf("want before=REFUSED after=TRUSTED, got (%v):\n%s", err, got)
			}
		})
	}
}

// trustProbe serves TLS with a leaf signed by the test CA, checks a clean-env
// Python client before and after the install script runs.
const trustProbe = `#!/bin/sh
[ "$KORTIX_LIKE" = 1 ] && rm -f /usr/lib/ssl/cert.pem
python3 - <<'PY' &
import http.server, ssl
srv = http.server.HTTPServer(("127.0.0.1", 8443), type("H", (http.server.BaseHTTPRequestHandler,), {
    "do_GET": lambda s: (s.send_response(200), s.end_headers(), s.wfile.write(b"OK")), "log_message": lambda *a: None}))
ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER); ctx.load_cert_chain("/ca/leaf.crt", "/ca/leaf.key")
srv.socket = ctx.wrap_socket(srv.socket, server_side=True); srv.serve_forever()
PY
sleep 1
check() { env -i PATH=/usr/local/bin:/usr/bin:/bin python3 -c '
import urllib.request
try: print("TRUSTED" if urllib.request.urlopen("https://localhost:8443", timeout=5).read() == b"OK" else "?")
except Exception: print("REFUSED")'; }
echo "before=$(check)"
sh -lc "$(cat /ca/install.sh)" >/dev/null 2>&1
echo "after=$(check)"
`

func mintTestCA(t *testing.T, dir string) {
	t.Helper()
	caKey, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	caTmpl := &x509.Certificate{
		SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "pt-egress-test-ca"},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(24 * time.Hour),
		IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign | x509.KeyUsageCRLSign,
	}
	caDER, err := x509.CreateCertificate(rand.Reader, caTmpl, caTmpl, &caKey.PublicKey, caKey)
	if err != nil {
		t.Fatal(err)
	}
	caCert, _ := x509.ParseCertificate(caDER)
	leafKey, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	leafDER, err := x509.CreateCertificate(rand.Reader, &x509.Certificate{
		SerialNumber: big.NewInt(2), Subject: pkix.Name{CommonName: "localhost"}, DNSNames: []string{"localhost"},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(24 * time.Hour),
		KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}, caCert, &leafKey.PublicKey, caKey)
	if err != nil {
		t.Fatal(err)
	}
	leafKeyDER, _ := x509.MarshalECPrivateKey(leafKey)
	write := func(name, typ string, der []byte) {
		if err := os.WriteFile(filepath.Join(dir, name), pem.EncodeToMemory(&pem.Block{Type: typ, Bytes: der}), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	write("ca.crt", "CERTIFICATE", caDER)
	write("leaf.crt", "CERTIFICATE", leafDER)
	write("leaf.key", "EC PRIVATE KEY", leafKeyDER)
}
