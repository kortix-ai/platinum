package main

// The run environment of a sandbox whose root disk is a volume.
//
// Such a root is the sandbox's durable state: it is committed, forked and
// booted again on any host. The host therefore never writes the create-time
// env (credentials, often) or the per-sandbox egress authority into it, as it
// does with /etc/pt-env on a template clone. It sends both over this channel
// at boot instead (op run_env), and they live only in a tmpfs, /run/pt:
//
//	/run/pt/env                     the create-time env, KEY=VALUE
//	/run/pt/trust.env               the four trust variables, while a CA is set
//	/run/pt/egress-ca.crt           the per-sandbox authority (public)
//	/run/pt/egress-ca-bundle.crt    the image's public roots plus that authority
//
// Every command the agent starts reads both env files as they are NOW
// (childEnv, hosttrust.go), so nothing needs the agent's own environment to
// change and a replaced or revoked value is gone from the next command.

import (
	"bytes"
	"crypto/x509"
	"encoding/base64"
	"encoding/pem"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"syscall"
)

// runPtDir is a var for the tests; /run/pt in a guest.
var runPtDir = "/run/pt"

func runEnvFile() string   { return filepath.Join(runPtDir, "env") }
func runTrustFile() string { return filepath.Join(runPtDir, "trust.env") }
func runCAPath() string    { return filepath.Join(runPtDir, "egress-ca.crt") }
func runBundlePath() string {
	return filepath.Join(runPtDir, "egress-ca-bundle.crt")
}

// runEnvKeyRE is the host's envKeyRE: a POSIX name.
var runEnvKeyRE = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)

// runEnvB64Marker is /etc/pt-env's marker for a value holding a newline or
// NUL, base64-encoded to stay on one line (host-agent main.go ptEnvB64Marker).
const runEnvB64Marker = "!b64!"

// caMarkerLine is host-agent egressca.go caMarker: it fences the authority off
// in a bundle, so an image bundle that already carries one (an older live
// install) is not given a second copy.
const caMarkerLine = "# platinum-egress-ca"

// systemBundles are where images keep their public roots, in the host's order.
var systemBundles = []string{"/etc/ssl/certs/ca-certificates.crt", "/etc/pki/tls/certs/ca-bundle.crt", "/etc/ssl/cert.pem"}

// ensureRunPt makes /run/pt a tmpfs. A var for the tests, which cannot mount.
var ensureRunPt = func() error {
	if err := os.MkdirAll(runPtDir, 0o755); err != nil {
		return err
	}
	var st syscall.Statfs_t
	if err := syscall.Statfs(runPtDir, &st); err != nil {
		return err
	}
	const tmpfsMagic, ramfsMagic = 0x01021994, 0x858458f6
	if st.Type == tmpfsMagic || st.Type == ramfsMagic {
		return nil
	}
	// /run is not a tmpfs on this image (pt-init does not mount one): mount
	// our own rather than let a credential reach the root disk.
	return syscall.Mount("tmpfs", runPtDir, "tmpfs", syscall.MS_NOSUID|syscall.MS_NODEV|syscall.MS_NOEXEC, "mode=0755,size=16m")
}

// doRunEnv applies one run_env request. Its parts are independent:
//
//	run_env_set  the env file becomes exactly r.Env (an empty list clears it)
//	ca_cert      the authority and the trust variables are installed
//	clear_ca     they are withdrawn
//
// A key that is not a POSIX name is refused and named in the reply, never
// dropped in silence.
func doRunEnv(r req) resp {
	if r.CACert != "" && r.ClearCA {
		return resp{OK: false, Error: "run_env: ca_cert and clear_ca together"}
	}
	if err := ensureRunPt(); err != nil {
		return resp{OK: false, Error: "run_env: tmpfs " + runPtDir + ": " + err.Error()}
	}
	var out resp
	if r.RunEnvSet {
		kept, rejected := splitRunEnv(r.Env)
		if err := writeRunFile(runEnvFile(), formatRunEnv(kept), 0o600); err != nil {
			return resp{OK: false, Error: "run_env: write env: " + err.Error()}
		}
		out.Rejected = rejected
	}
	switch {
	case r.CACert != "":
		if err := installRunCA([]byte(r.CACert)); err != nil {
			return resp{OK: false, Error: "run_env: " + err.Error(), Rejected: out.Rejected}
		}
	case r.ClearCA:
		if err := clearRunCA(); err != nil {
			return resp{OK: false, Error: "run_env: " + err.Error(), Rejected: out.Rejected}
		}
	}
	out.OK = true
	return out
}

// splitRunEnv keeps KEY=VALUE pairs with a POSIX key, the last assignment of
// a key winning, and returns the refused keys sorted.
func splitRunEnv(env []string) (kept [][2]string, rejected []string) {
	at := map[string]int{}
	seen := map[string]bool{}
	for _, kv := range env {
		k, v, ok := strings.Cut(kv, "=")
		if !ok || !runEnvKeyRE.MatchString(k) {
			if !seen[k] {
				seen[k] = true
				rejected = append(rejected, k)
			}
			continue
		}
		if i, dup := at[k]; dup {
			kept[i][1] = v
			continue
		}
		at[k] = len(kept)
		kept = append(kept, [2]string{k, v})
	}
	sort.Strings(rejected)
	return kept, rejected
}

func formatRunEnv(kv [][2]string) []byte {
	var b bytes.Buffer
	for _, p := range kv {
		v := p[1]
		if strings.ContainsAny(v, "\n\x00") {
			v = runEnvB64Marker + base64.StdEncoding.EncodeToString([]byte(v))
		}
		b.WriteString(p[0])
		b.WriteByte('=')
		b.WriteString(v)
		b.WriteByte('\n')
	}
	return b.Bytes()
}

// readRunEnv parses a run env file in order, the last assignment winning.
// Missing or unreadable: nothing.
func readRunEnv(path string) [][2]string {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil
	}
	var out [][2]string
	at := map[string]int{}
	for _, line := range strings.Split(string(raw), "\n") {
		k, v, ok := strings.Cut(line, "=")
		if !ok || !runEnvKeyRE.MatchString(k) {
			continue
		}
		if strings.HasPrefix(v, runEnvB64Marker) {
			if d, err := base64.StdEncoding.DecodeString(v[len(runEnvB64Marker):]); err == nil {
				v = string(d)
			}
		}
		if i, dup := at[k]; dup {
			out[i][1] = v
			continue
		}
		at[k] = len(out)
		out = append(out, [2]string{k, v})
	}
	return out
}

// installRunCA writes the authority, a bundle of the image's roots plus it,
// and the trust variables pointing at both.
func installRunCA(certPEM []byte) error {
	blk, _ := pem.Decode(certPEM)
	if blk == nil || blk.Type != "CERTIFICATE" {
		return fmt.Errorf("ca_cert is not a PEM certificate")
	}
	if _, err := x509.ParseCertificate(blk.Bytes); err != nil {
		return fmt.Errorf("ca_cert: %w", err)
	}
	if err := writeRunFile(runCAPath(), certPEM, 0o644); err != nil {
		return fmt.Errorf("write CA: %w", err)
	}
	var b bytes.Buffer
	b.Write(systemRoots())
	if b.Len() > 0 && b.Bytes()[b.Len()-1] != '\n' {
		b.WriteByte('\n')
	}
	b.WriteString(caMarkerLine + "\n")
	b.Write(certPEM)
	if err := writeRunFile(runBundlePath(), b.Bytes(), 0o644); err != nil {
		return fmt.Errorf("write CA bundle: %w", err)
	}
	trust := [][2]string{
		{"NODE_EXTRA_CA_CERTS", runCAPath()},
		{"REQUESTS_CA_BUNDLE", runBundlePath()},
		{"SSL_CERT_FILE", runBundlePath()},
		{"CURL_CA_BUNDLE", runBundlePath()},
	}
	if err := writeRunFile(runTrustFile(), formatRunEnv(trust), 0o644); err != nil {
		return fmt.Errorf("write trust env: %w", err)
	}
	return nil
}

// clearRunCA withdraws the authority. The bundle path stays, holding only the
// image's roots: a process started while the CA was set keeps SSL_CERT_FILE
// pointing at it for its lifetime (the same choice removeCAFromGuest makes).
func clearRunCA() error {
	if err := os.Remove(runTrustFile()); err != nil && !os.IsNotExist(err) {
		return err
	}
	if err := os.Remove(runCAPath()); err != nil && !os.IsNotExist(err) {
		return err
	}
	if _, err := os.Stat(runBundlePath()); err == nil {
		return writeRunFile(runBundlePath(), systemRoots(), 0o644)
	}
	return nil
}

// systemRoots is the image's first bundle, without any platinum block in it.
func systemRoots() []byte {
	for _, p := range systemBundles {
		b, err := os.ReadFile(p)
		if err != nil || len(b) == 0 {
			continue
		}
		return stripCABlock(b)
	}
	return nil
}

// stripCABlock drops every caMarkerLine and the certificate after it.
func stripCABlock(b []byte) []byte {
	if !bytes.Contains(b, []byte(caMarkerLine)) {
		return b
	}
	var out bytes.Buffer
	skip := false
	for _, line := range strings.SplitAfter(string(b), "\n") {
		t := strings.TrimSpace(line)
		switch {
		case t == caMarkerLine:
			skip = true
		case skip:
			if strings.HasPrefix(t, "-----END CERTIFICATE") {
				skip = false
			}
		default:
			out.WriteString(line)
		}
	}
	return out.Bytes()
}

// writeRunFile replaces path atomically: a reader sees the old or the new
// file, never half of one.
func writeRunFile(path string, body []byte, mode os.FileMode) error {
	tmp := path + ".pt-tmp"
	if err := os.WriteFile(tmp, body, mode); err != nil {
		return err
	}
	if err := os.Chmod(tmp, mode); err != nil { // WriteFile's mode is umasked
		_ = os.Remove(tmp)
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}
