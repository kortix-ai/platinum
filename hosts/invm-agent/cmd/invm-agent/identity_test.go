package main

import (
	"encoding/base64"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestNormalizeMachineID(t *testing.T) {
	ok := []struct{ in, want string }{
		{"0123456789abcdef0123456789abcdef", "0123456789abcdef0123456789abcdef"},
		{"0123456789ABCDEF0123456789ABCDEF", "0123456789abcdef0123456789abcdef"}, // lowercased
		{"  0123456789abcdef0123456789abcdef\n", "0123456789abcdef0123456789abcdef"},
	}
	for _, c := range ok {
		got, err := normalizeMachineID(c.in)
		if err != nil {
			t.Fatalf("normalizeMachineID(%q) unexpected err: %v", c.in, err)
		}
		if got != c.want {
			t.Fatalf("normalizeMachineID(%q) = %q, want %q", c.in, got, c.want)
		}
	}
	bad := []string{
		"",
		"deadbeef",                           // too short
		"0123456789abcdef0123456789abcdeff",  // 33
		"0123456789abcdef0123456789abcdeg",   // non-hex 'g'
		"0123456789abcdef 123456789abcdef",   // embedded space
	}
	for _, c := range bad {
		if _, err := normalizeMachineID(c); err == nil {
			t.Fatalf("normalizeMachineID(%q) expected err, got nil", c)
		}
	}
}

func TestWriteMachineIDInPlaceAndPerms(t *testing.T) {
	p := filepath.Join(t.TempDir(), "machine-id")
	// Pre-seed with a LONGER value to prove O_TRUNC leaves no trailing garbage.
	if err := os.WriteFile(p, []byte("this-is-a-much-longer-stale-value-than-32-bytes\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	const id = "22a81d51aaaa0000bbbb1111cccc2222"
	if err := writeMachineID(p, id); err != nil {
		t.Fatalf("writeMachineID: %v", err)
	}
	b, err := os.ReadFile(p)
	if err != nil {
		t.Fatal(err)
	}
	if string(b) != id+"\n" {
		t.Fatalf("machine-id contents = %q, want %q", string(b), id+"\n")
	}
	fi, err := os.Stat(p)
	if err != nil {
		t.Fatal(err)
	}
	if fi.Mode().Perm() != 0o444 {
		t.Fatalf("machine-id perms = %o, want 0444", fi.Mode().Perm())
	}
}

// TestApplyFreshIdentityDistinct is the pin: two clones handed two different
// host-minted ids end up with two different /etc/machine-id files that match
// exactly what the host sent — no guest-side derivation that could collide.
func TestApplyFreshIdentityDistinct(t *testing.T) {
	dir := t.TempDir()
	etcA := filepath.Join(dir, "a", "machine-id")
	etcB := filepath.Join(dir, "b", "machine-id")
	for _, p := range []string{etcA, etcB} {
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	// No dbus dir on these paths → the dbus copy is skipped, by design.
	dbus := filepath.Join(dir, "no-dbus-dir", "machine-id")

	const idA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	const idB = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
	seed := base64.StdEncoding.EncodeToString(make([]byte, 32)) // zero seed is fine for the write path

	if r := applyFreshIdentity(idA, seed, etcA, dbus); !r.OK {
		t.Fatalf("applyFreshIdentity A failed: %s", r.Error)
	}
	if r := applyFreshIdentity(idB, seed, etcB, dbus); !r.OK {
		t.Fatalf("applyFreshIdentity B failed: %s", r.Error)
	}
	a, _ := os.ReadFile(etcA)
	b, _ := os.ReadFile(etcB)
	if string(a) != idA+"\n" || string(b) != idB+"\n" {
		t.Fatalf("machine-ids not written verbatim: a=%q b=%q", string(a), string(b))
	}
	if string(a) == string(b) {
		t.Fatalf("two clones share a machine-id: %q", string(a))
	}
	if _, err := os.Stat(dbus); err == nil {
		t.Fatalf("dbus machine-id written although its dir does not exist")
	}
}

func TestApplyFreshIdentityDbusLockstep(t *testing.T) {
	dir := t.TempDir()
	etc := filepath.Join(dir, "machine-id")
	dbusDir := filepath.Join(dir, "dbus")
	if err := os.MkdirAll(dbusDir, 0o755); err != nil {
		t.Fatal(err)
	}
	dbus := filepath.Join(dbusDir, "machine-id")
	const id = "0123456789abcdef0123456789abcdef"
	if r := applyFreshIdentity(id, "", etc, dbus); !r.OK {
		t.Fatalf("applyFreshIdentity failed: %s", r.Error)
	}
	e, _ := os.ReadFile(etc)
	d, _ := os.ReadFile(dbus)
	if string(e) != id+"\n" || string(d) != id+"\n" {
		t.Fatalf("dbus not in lock-step: etc=%q dbus=%q", string(e), string(d))
	}
}

func TestApplyFreshIdentityRejectsBadInput(t *testing.T) {
	dir := t.TempDir()
	etc := filepath.Join(dir, "machine-id")
	dbus := filepath.Join(dir, "no-dbus", "machine-id")

	if r := applyFreshIdentity("not-hex", "", etc, dbus); r.OK {
		t.Fatal("expected failure for malformed machine-id")
	}
	if _, err := os.Stat(etc); err == nil {
		t.Fatal("machine-id written despite malformed input — must fail BEFORE writing")
	}
	// Valid id, but un-decodable entropy → fail (after the id write; that is fine,
	// the host gate keys on OK and will fail the clone).
	if r := applyFreshIdentity("0123456789abcdef0123456789abcdef", "!!!not-base64!!!", etc, dbus); r.OK {
		t.Fatal("expected failure for undecodable entropy")
	}
}

// TestReseedCRNG proves the CRNG path runs end to end against the real kernel
// chardev: it must never return an ERR status on a normal Linux box, because the
// plain-write fallback (writing bytes to /dev/urandom) is permitted for any uid
// even when the RNDADDENTROPY/RNDRESEEDCRNG ioctls are refused for lack of
// CAP_SYS_ADMIN (e.g. an unprivileged CI container).
func TestReseedCRNG(t *testing.T) {
	if _, err := os.Stat("/dev/urandom"); err != nil {
		t.Skip("no /dev/urandom")
	}
	seed := make([]byte, 32)
	for i := range seed {
		seed[i] = byte(i + 1)
	}
	status := reseedCRNG(seed)
	if strings.HasPrefix(status, "ERR:") {
		t.Fatalf("reseedCRNG hard-failed: %s", status)
	}
	// The pool was perturbed one way or the other.
	if !strings.Contains(status, "credited") && !strings.Contains(status, "mixed") {
		t.Fatalf("reseedCRNG did not mix entropy: %s", status)
	}
	t.Logf("reseedCRNG status: %s", status)
}
