package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"golang.org/x/sys/unix"
)

// fakeGuest builds a guest disk under a temp root the way a sandbox created
// with env {GIGA_SCRUB: secret, KEEP: keep-me} and some SSH material has it,
// and points the scrub at it.
func fakeGuest(t *testing.T) string {
	t.Helper()
	root := t.TempDir()
	saved := scrubRoot
	scrubRoot = root
	t.Cleanup(func() { scrubRoot = saved })
	write := func(rel, body string, mode os.FileMode) {
		t.Helper()
		p := filepath.Join(root, rel)
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(body), mode); err != nil {
			t.Fatal(err)
		}
	}
	// The host writes /etc/pt-env; pt-init copies it to /etc/environment.
	env := "KEEP=keep-me\nGIGA_SCRUB=s3cret-value\nMULTI=!b64!czNjcmV0LXZhbHVlCmxpbmUy\nGIGA_SCRUB_NOT=other\n"
	write("etc/pt-env", env, 0o600)
	write("etc/environment", "export GIGA_SCRUB=s3cret-value\n"+env, 0o644)
	write("run/s6/container_environment/GIGA_SCRUB", "s3cret-value", 0o644)
	write("run/s6/container_environment/KEEP", "keep-me", 0o644)
	write("etc/passwd", "root:x:0:0:root:/root:/bin/bash\nsvc:x:999:999::/srv/svc:/bin/sh\nnobody:x:65534:65534::/nonexistent:/usr/sbin/nologin\n", 0o644)
	// Armour built at run time: a literal one is (rightly) a secret to the
	// repository's commit gate.
	armour := func(kind, body string) string {
		k := kind + "PRIVATE " + "KEY"
		return "-----BEGIN " + k + "-----\n" + body + "\n-----END " + k + "-----\n"
	}
	priv := armour("OPENSSH ", "not-a-key")
	write("root/.ssh/id_ed25519", priv, 0o600)
	write("root/.ssh/id_ed25519.pub", "ssh-ed25519 AAAA root@box\n", 0o644)
	write("root/.ssh/deploy_key", armour("RSA ", "not-a-key-either"), 0o600)
	write("root/.ssh/authorized_keys", "ssh-ed25519 AAAA operator\n", 0o600)
	write("root/.ssh/known_hosts", "github.com ssh-ed25519 AAAA\n", 0o644)
	write("root/.ssh/config", "Host gh\n  IdentityFile ~/.ssh/deploy_key\n", 0o644)
	write("home/alice/.ssh/id_rsa", priv, 0o600)
	write("home/alice/.ssh/authorized_keys", "ssh-rsa AAAA alice\n", 0o600)
	write("srv/svc/.ssh/id_ecdsa", priv, 0o600)
	return root
}

func readOr(t *testing.T, p string) string {
	t.Helper()
	b, err := os.ReadFile(p)
	if os.IsNotExist(err) {
		return "<absent>"
	}
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

// A snapshot with scrub_env and clear_ssh_keys must not carry the env secret or
// a private key into a clone (giga check
// snapshot.deep.scrub_flags_keep_secrets_out_of_clones, dev 2026-10-16). The
// scrub filtered only /etc/environment and only truncated root's
// authorized_keys, so the clone booted with the secret in /etc/pt-env, exported
// it into its own env, and kept ~/.ssh/id_ed25519.
func TestPrepSnapshotScrubKeepsSecretsOutOfTheDisk(t *testing.T) {
	root := fakeGuest(t)
	r := doPrepSnapshot(req{Op: "prep_snapshot", ScrubEnv: []string{"GIGA_SCRUB", "MULTI"}, ClearSSHKeys: true})
	if !r.OK {
		t.Fatalf("prep_snapshot: %+v", r)
	}
	for _, rel := range []string{"etc/pt-env", "etc/environment"} {
		got := readOr(t, filepath.Join(root, rel))
		if strings.Contains(got, "s3cret-value") || strings.Contains(got, "czNjcmV0") {
			t.Errorf("%s still holds the secret after scrub_env:\n%s", rel, got)
		}
		if !strings.Contains(got, "KEEP=keep-me") || !strings.Contains(got, "GIGA_SCRUB_NOT=other") {
			t.Errorf("%s lost a variable nobody asked to scrub:\n%s", rel, got)
		}
	}
	if st, err := os.Stat(filepath.Join(root, "etc/pt-env")); err != nil || st.Mode().Perm() != 0o600 {
		t.Errorf("/etc/pt-env mode changed: %v %v", st.Mode(), err)
	}
	var fs unix.Statfs_t
	if err := unix.Statfs(root, &fs); err != nil {
		t.Fatal(err)
	}
	envdir := filepath.Join(root, "run/s6/container_environment")
	if fs.Type != unix.TMPFS_MAGIC && readOr(t, filepath.Join(envdir, "GIGA_SCRUB")) != "<absent>" {
		t.Errorf("the s6 envdir entry for GIGA_SCRUB survived on disk")
	}
	if readOr(t, filepath.Join(envdir, "KEEP")) != "keep-me" {
		t.Errorf("the s6 envdir entry for KEEP was removed")
	}

	for _, rel := range []string{"root/.ssh/id_ed25519", "root/.ssh/deploy_key", "home/alice/.ssh/id_rsa", "srv/svc/.ssh/id_ecdsa"} {
		if got := readOr(t, filepath.Join(root, rel)); got != "<absent>" {
			t.Errorf("clear_ssh_keys left the private key %s", rel)
		}
	}
	for _, rel := range []string{"root/.ssh/authorized_keys", "home/alice/.ssh/authorized_keys"} {
		if got := readOr(t, filepath.Join(root, rel)); got != "" {
			t.Errorf("clear_ssh_keys left %s with %q", rel, got)
		}
	}
	for _, rel := range []string{"root/.ssh/id_ed25519.pub", "root/.ssh/known_hosts", "root/.ssh/config"} {
		if got := readOr(t, filepath.Join(root, rel)); got == "<absent>" || got == "" {
			t.Errorf("clear_ssh_keys removed %s, which holds no secret", rel)
		}
	}
}

// Without the flags nothing is touched: a snapshot is fork-faithful by default.
func TestPrepSnapshotWithoutFlagsTouchesNothing(t *testing.T) {
	root := fakeGuest(t)
	before := readOr(t, filepath.Join(root, "etc/pt-env"))
	if r := doPrepSnapshot(req{Op: "prep_snapshot"}); !r.OK {
		t.Fatalf("prep_snapshot: %+v", r)
	}
	if got := readOr(t, filepath.Join(root, "etc/pt-env")); got != before {
		t.Fatalf("/etc/pt-env changed without scrub_env:\n%s", got)
	}
	if readOr(t, filepath.Join(root, "root/.ssh/id_ed25519")) == "<absent>" {
		t.Fatal("a private key was removed without clear_ssh_keys")
	}
}

// A scrub that cannot rewrite a file that holds the secret fails the op, so the
// host refuses the snapshot instead of capturing it.
func TestPrepSnapshotScrubFailureFailsTheOp(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root ignores the directory permission this test relies on")
	}
	root := fakeGuest(t)
	etc := filepath.Join(root, "etc")
	if err := os.Chmod(etc, 0o555); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(etc, 0o755) })
	if r := doPrepSnapshot(req{Op: "prep_snapshot", ScrubEnv: []string{"GIGA_SCRUB"}}); r.OK {
		t.Fatalf("prep_snapshot reported ok while /etc/pt-env still holds the secret: %+v", r)
	}
}

func TestAgentInfoAdvertisesTheScrub(t *testing.T) {
	for _, c := range doAgentInfo().Caps {
		if c == scrubCap {
			return
		}
	}
	t.Fatalf("agent_info must advertise %s, or the host refuses every scrubbed snapshot", scrubCap)
}
