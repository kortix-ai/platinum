package main

// A volume root's env and egress CA arrive over vsock (run_env) and live in a
// tmpfs. Every command the agent starts must see them, and nothing may land
// on the root disk.

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"encoding/pem"
	"math/big"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// useRunPt points /run/pt at a temp dir (a test cannot mount) and the image's
// bundles at fixtures, and makes /etc/pt-env absent.
func useRunPt(t *testing.T, systemBundle string) string {
	t.Helper()
	dir := filepath.Join(t.TempDir(), "run-pt")
	oldDir, oldEnsure, oldBundles, oldHost := runPtDir, ensureRunPt, systemBundles, hostEnvFile
	runPtDir = dir
	ensureRunPt = func() error { return os.MkdirAll(dir, 0o755) }
	b := filepath.Join(t.TempDir(), "ca-certificates.crt")
	if systemBundle != "" {
		if err := os.WriteFile(b, []byte(systemBundle), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	systemBundles = []string{b}
	hostEnvFile = filepath.Join(t.TempDir(), "absent-pt-env")
	t.Cleanup(func() { runPtDir, ensureRunPt, systemBundles, hostEnvFile = oldDir, oldEnsure, oldBundles, oldHost })
	return dir
}

func testCAPEM(t *testing.T) string {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	tmpl := &x509.Certificate{SerialNumber: big.NewInt(7), Subject: pkix.Name{CommonName: "pt test ca"},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour), IsCA: true, BasicConstraintsValid: true}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	return string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}))
}

func runEnvCall(t *testing.T, w *wireClient, r req) resp {
	t.Helper()
	r.Op = "run_env"
	raw, _ := json.Marshal(r)
	var out resp
	if err := json.Unmarshal([]byte(w.call(string(raw))), &out); err != nil {
		t.Fatal(err)
	}
	return out
}

// THE CONTRACT. Env and CA sent over the wire reach exec, a managed process
// and the terminal's command, multiline values intact.
func TestRunEnvReachesEveryChild(t *testing.T) {
	useRunPt(t, "-----BEGIN CERTIFICATE-----\nROOT\n-----END CERTIFICATE-----\n")
	resetProcRegistry(t)
	w := newWireClient(t)
	ca := testCAPEM(t)
	if out := runEnvCall(t, w, req{RunEnvSet: true, Env: []string{"API_TOKEN=s3cr3t", "PROMPT=line1\nline2"}, CACert: ca}); !out.OK {
		t.Fatalf("run_env: %+v", out)
	}
	script := `printf '%s|%s|%s|%s' "$API_TOKEN" "$SSL_CERT_FILE" "$NODE_EXTRA_CA_CERTS" "$(printf '%s' "$PROMPT" | wc -l)"`
	want := "s3cr3t|" + runBundlePath() + "|" + runCAPath() + "|1"

	// exec
	var ex resp
	if err := json.Unmarshal([]byte(w.call(`{"op":"exec","cmd":["sh","-c",`+jsonQuote(script)+`]}`)), &ex); err != nil {
		t.Fatal(err)
	}
	if ex.Stdout != want {
		t.Fatalf("exec saw %q, want %q", ex.Stdout, want)
	}
	// proc_start
	p := doProcStart(req{Cmd: []string{"sh", "-c", script}})
	if !p.OK {
		t.Fatalf("proc_start: %s", p.Error)
	}
	waitForExit(t, p.Handle, 5*time.Second)
	if so, _ := logsOf(t, p.Handle); so != want {
		t.Fatalf("managed process saw %q, want %q", so, want)
	}
	// The terminal builds its command's env the same way (handlePTY).
	got := envMap(append(childEnv(os.Environ()), "TERM=xterm-256color"))
	if got["API_TOKEN"] != "s3cr3t" || got["CURL_CA_BUNDLE"] != runBundlePath() || got["REQUESTS_CA_BUNDLE"] != runBundlePath() {
		t.Fatalf("terminal env: API_TOKEN=%q CURL_CA_BUNDLE=%q", got["API_TOKEN"], got["CURL_CA_BUNDLE"])
	}

	bundle, _ := os.ReadFile(runBundlePath())
	if !strings.HasPrefix(string(bundle), "-----BEGIN CERTIFICATE-----\nROOT\n") || !strings.HasSuffix(string(bundle), caMarkerLine+"\n"+ca) {
		t.Fatalf("bundle is not the image's roots plus the CA:\n%s", bundle)
	}
	if fi, _ := os.Stat(runEnvFile()); fi == nil || fi.Mode().Perm() != 0o600 {
		t.Fatalf("env file must be 0600: %v", fi)
	}
}

func jsonQuote(s string) string { b, _ := json.Marshal(s); return string(b) }

// A key that is not a POSIX name is named in the reply; the rest still lands.
func TestRunEnvReportsRefusedKeys(t *testing.T) {
	useRunPt(t, "")
	out := doRunEnv(req{RunEnvSet: true, Env: []string{"GOOD=1", "BAD-KEY=2", "1X=3", "NOEQUALS"}})
	if !out.OK || strings.Join(out.Rejected, ",") != "1X,BAD-KEY,NOEQUALS" {
		t.Fatalf("want 1X,BAD-KEY,NOEQUALS refused, got %+v", out)
	}
	if got := envMap(childEnv(nil)); got["GOOD"] != "1" || len(got) != 1 {
		t.Fatalf("child env %v", got)
	}
}

// A replaced env loses the keys it no longer has; the CA survives it.
func TestRunEnvSetReplacesAndKeepsTrust(t *testing.T) {
	useRunPt(t, "")
	if out := doRunEnv(req{RunEnvSet: true, Env: []string{"A=1", "B=2"}, CACert: testCAPEM(t)}); !out.OK {
		t.Fatal(out.Error)
	}
	if out := doRunEnv(req{RunEnvSet: true, Env: []string{"A=9"}}); !out.OK {
		t.Fatal(out.Error)
	}
	got := envMap(childEnv([]string{"PATH=/bin"}))
	if got["A"] != "9" || got["B"] != "" || got["SSL_CERT_FILE"] != runBundlePath() || got["PATH"] != "/bin" {
		t.Fatalf("env after replace: %v", got)
	}
}

// The platform's trust beats a caller's own value while a CA is set, and the
// caller's value comes back once it is withdrawn.
func TestRunTrustOverridesAndRevokes(t *testing.T) {
	useRunPt(t, "-----BEGIN CERTIFICATE-----\nROOT\n-----END CERTIFICATE-----\n")
	doRunEnv(req{RunEnvSet: true, Env: []string{"SSL_CERT_FILE=/opt/mine.pem"}, CACert: testCAPEM(t)})
	if v := envMap(childEnv(nil))["SSL_CERT_FILE"]; v != runBundlePath() {
		t.Fatalf("while the CA is set SSL_CERT_FILE=%q", v)
	}
	if out := doRunEnv(req{ClearCA: true}); !out.OK {
		t.Fatal(out.Error)
	}
	got := envMap(childEnv([]string{"NODE_EXTRA_CA_CERTS=" + runCAPath()}))
	if got["SSL_CERT_FILE"] != "/opt/mine.pem" {
		t.Fatalf("caller's value not restored: %v", got)
	}
	if _, ok := got["NODE_EXTRA_CA_CERTS"]; ok {
		t.Fatal("a revoked run trust path was inherited")
	}
	if _, err := os.Stat(runCAPath()); !os.IsNotExist(err) {
		t.Fatal("CA file survived clear_ca")
	}
	if b, _ := os.ReadFile(runBundlePath()); strings.Contains(string(b), caMarkerLine) {
		t.Fatal("bundle still carries the CA after clear_ca")
	}
}

// An image bundle that already carries a platinum block (an older live
// install) gets exactly one.
func TestRunCABundleCarriesOneAuthority(t *testing.T) {
	useRunPt(t, "ROOTS\n"+caMarkerLine+"\n-----BEGIN CERTIFICATE-----\nOLD\n-----END CERTIFICATE-----\nMORE\n")
	if out := doRunEnv(req{CACert: testCAPEM(t)}); !out.OK {
		t.Fatal(out.Error)
	}
	b, _ := os.ReadFile(runBundlePath())
	if strings.Count(string(b), caMarkerLine) != 1 || strings.Contains(string(b), "OLD") || !strings.HasPrefix(string(b), "ROOTS\nMORE\n") {
		t.Fatalf("bundle:\n%s", b)
	}
}

func TestRunEnvRefusesABadCertificate(t *testing.T) {
	useRunPt(t, "")
	if out := doRunEnv(req{CACert: "not a cert"}); out.OK {
		t.Fatal("accepted a non-PEM CA")
	}
	if out := doRunEnv(req{CACert: testCAPEM(t), ClearCA: true}); out.OK {
		t.Fatal("accepted ca_cert with clear_ca")
	}
}

// No run env, no change: a template clone's children are exactly as before.
func TestNoRunEnvChangesNothing(t *testing.T) {
	useRunPt(t, "")
	base := []string{"A=1", "SSL_CERT_FILE=/opt/x.pem"}
	if got := childEnv(base); strings.Join(got, "|") != strings.Join(base, "|") {
		t.Fatalf("changed without a run env: %v", got)
	}
}

func TestAgentAdvertisesRunEnv(t *testing.T) {
	for _, c := range guestCaps() {
		if c == "run_env" {
			return
		}
	}
	t.Fatal("agent_info must advertise run_env")
}
