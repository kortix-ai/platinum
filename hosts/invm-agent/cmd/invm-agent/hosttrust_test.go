package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// usePtEnv points the agent at a temp /etc/pt-env for one test.
func usePtEnv(t *testing.T, content string) {
	t.Helper()
	p := filepath.Join(t.TempDir(), "pt-env")
	if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
	old := hostEnvFile
	hostEnvFile = p
	t.Cleanup(func() { hostEnvFile = old })
}

func envMap(env []string) map[string]string {
	m := map[string]string{}
	for _, kv := range env {
		k, v, _ := strings.Cut(kv, "=")
		m[k] = v
	}
	return m
}

// THE BENCH CASE (giga secrets.binding_injects_on_egress, kortix-twin): the agent
// booted with no trust variables, then a secret was bound and the host wrote them
// into /etc/pt-env. The next command must see them.
func TestTrustInstalledAfterBootReachesTheNextCommand(t *testing.T) {
	usePtEnv(t, "FOO=bar\nNODE_EXTRA_CA_CERTS=/etc/pt-egress-ca.crt\nREQUESTS_CA_BUNDLE=/etc/pt-egress-ca-bundle.crt\n"+
		"SSL_CERT_FILE=/etc/pt-egress-ca-bundle.crt\nCURL_CA_BUNDLE=/etc/pt-egress-ca-bundle.crt\n")
	got := envMap(childEnv([]string{"PATH=/usr/bin", "HOME=/root"}))
	for _, k := range hostTrustKeys {
		if got[k] == "" {
			t.Errorf("%s missing from the child's environment: %v", k, got)
		}
	}
	if got["SSL_CERT_FILE"] != "/etc/pt-egress-ca-bundle.crt" || got["PATH"] != "/usr/bin" {
		t.Fatalf("unexpected env: %v", got)
	}
	if _, leaked := got["FOO"]; leaked {
		t.Fatal("only the trust keys come from /etc/pt-env at spawn; the rest is the boot environment's")
	}
}

func TestRevokedTrustLeavesTheChildEnvironment(t *testing.T) {
	// Unbinding the last secret deletes the lines; the agent still carries the
	// boot-time values, which point at the host's paths.
	usePtEnv(t, "FOO=bar\n")
	got := envMap(childEnv([]string{"NODE_EXTRA_CA_CERTS=/etc/pt-egress-ca.crt", "SSL_CERT_FILE=/etc/pt-egress-ca-bundle.crt", "PATH=/bin"}))
	if _, ok := got["NODE_EXTRA_CA_CERTS"]; ok {
		t.Fatalf("revoked NODE_EXTRA_CA_CERTS still set: %v", got)
	}
	if _, ok := got["SSL_CERT_FILE"]; ok {
		t.Fatalf("revoked SSL_CERT_FILE still set: %v", got)
	}
}

func TestAnImagesOwnTrustSettingIsKept(t *testing.T) {
	// No secrets, image sets its own bundle: nothing about this sandbox is the host's.
	usePtEnv(t, "")
	got := envMap(childEnv([]string{"SSL_CERT_FILE=/opt/corp/ca.pem", "REQUESTS_CA_BUNDLE=/opt/corp/ca.pem"}))
	if got["SSL_CERT_FILE"] != "/opt/corp/ca.pem" || got["REQUESTS_CA_BUNDLE"] != "/opt/corp/ca.pem" {
		t.Fatalf("an image's own trust setting was dropped: %v", got)
	}
}

func TestCurrentValueReplacesTheBootValue(t *testing.T) {
	// A re-install that moved the bundle: the file wins over what the agent booted with.
	usePtEnv(t, "SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt\n")
	got := childEnv([]string{"SSL_CERT_FILE=/etc/pt-egress-ca-bundle.crt"})
	n := 0
	for _, kv := range got {
		if strings.HasPrefix(kv, "SSL_CERT_FILE=") {
			n++
		}
	}
	if n != 1 || envMap(got)["SSL_CERT_FILE"] != "/etc/ssl/certs/ca-certificates.crt" {
		t.Fatalf("want exactly one, current SSL_CERT_FILE: %v", got)
	}
}

func TestNoPtEnvChangesNothing(t *testing.T) {
	old := hostEnvFile
	hostEnvFile = filepath.Join(t.TempDir(), "absent")
	t.Cleanup(func() { hostEnvFile = old })
	base := []string{"A=1", "SSL_CERT_FILE=/opt/x.pem"}
	if got := childEnv(base); strings.Join(got, "|") != strings.Join(base, "|") {
		t.Fatalf("changed without a pt-env: %v", got)
	}
}

// End to end through doExec: what /exec actually runs sees the current trust.
func TestExecSeesTrustInstalledAfterBoot(t *testing.T) {
	usePtEnv(t, "SSL_CERT_FILE=/etc/pt-egress-ca-bundle.crt\n")
	r, ok := execWithin(t, 10e9, []string{"sh", "-c", "echo \"[$SSL_CERT_FILE]\""}, 5000)
	if !ok {
		t.Fatal("exec hung")
	}
	if !strings.Contains(r.Stdout, "[/etc/pt-egress-ca-bundle.crt]") {
		t.Fatalf("exec did not see the trust bundle: %+v", r)
	}
}
