package main

// Cleanup must never delete a directory it did not create.
//
// restoreClone builds its jail dir with MkdirAll — a NO-OP when the directory
// already exists — and its error paths then removed that directory outright. So
// a restore for a sandbox that already has a jail (a retry, or anything running
// concurrently) adopted the LIVE directory and deleted it on the way out:
// rootfs.ext4, the sandbox's egress CA private key, and whatever another path
// was mid-write on.
//
// That is where this came from on 2026-08-09:
//
//   [failed_start] inject boot environment: stage env file:
//   open /var/platinum/data/vms/sbx_…/env: no such file or directory
//
// writeEnvIntoOverlay was staging into a directory restoreClone had just
// removed underneath it.

import (
	"os"
	"path/filepath"
	"testing"
)

// jailCleanupPolicy mirrors restoreClone's decision. The source guard below
// fails if restoreClone stops matching it.
func jailCleanupPolicy(jailDir string) func() {
	_, statErr := os.Stat(jailDir)
	created := os.IsNotExist(statErr)
	_ = os.MkdirAll(jailDir, 0o755)
	return func() {
		if created {
			_ = os.RemoveAll(jailDir)
		}
	}
}

func TestCleanupSparesAPreExistingLiveJail(t *testing.T) {
	// THE PROD FAILURE. The sandbox already exists and is holding real state.
	jail := filepath.Join(t.TempDir(), "vms", "sbx_live")
	if err := os.MkdirAll(jail, 0o755); err != nil {
		t.Fatal(err)
	}
	secrets := map[string]string{
		"egress-ca.key": "the sandbox's private key",
		"rootfs.ext4":   "the sandbox's disk",
		"env":           "being staged by writeEnvIntoOverlay right now",
	}
	for name, body := range secrets {
		if err := os.WriteFile(filepath.Join(jail, name), []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	jailCleanupPolicy(jail)() // restore fails, cleanup runs

	for name, body := range secrets {
		got, err := os.ReadFile(filepath.Join(jail, name))
		if err != nil {
			t.Fatalf("cleanup destroyed a live sandbox's %s: %v", name, err)
		}
		if string(got) != body {
			t.Fatalf("%s was modified: %q", name, got)
		}
	}
}

func TestCleanupStillRemovesAJailItCreated(t *testing.T) {
	// The cleanup must not become a no-op: a genuinely new jail from a FAILED
	// restore is garbage, and leaving those behind fills a disk that has hit
	// ENOSPC before (2026-07-21).
	jail := filepath.Join(t.TempDir(), "vms", "sbx_new")
	jailCleanupPolicy(jail)()
	if _, err := os.Stat(jail); !os.IsNotExist(err) {
		t.Fatalf("a jail this call created was left behind: %v", err)
	}
}

func TestCleanupDecisionIsMadeBeforeMkdir(t *testing.T) {
	// Order is the whole fix. Deciding AFTER MkdirAll makes every jail look
	// pre-existing and the cleanup never fires; deciding before is what
	// distinguishes "ours" from "theirs".
	jail := filepath.Join(t.TempDir(), "vms", "sbx_order")
	clean := jailCleanupPolicy(jail)
	if _, err := os.Stat(jail); err != nil {
		t.Fatalf("MkdirAll did not run: %v", err)
	}
	clean()
	if _, err := os.Stat(jail); !os.IsNotExist(err) {
		t.Fatal("cleanup did not fire for a jail we created")
	}
}

func TestSourceGuardRestoreCloneDoesNotWipeUnconditionally(t *testing.T) {
	// The behavioural tests above use a local mirror, so they would all pass
	// against a revert. Assert restoreClone itself no longer removes the jail
	// unconditionally on its error paths.
	raw, err := os.ReadFile("snapshot.go")
	if err != nil {
		t.Fatal(err)
	}
	src := string(raw)
	i := jailIdx(src, "func restoreCloneFrom(")
	if i < 0 {
		t.Fatal("restoreClone not found")
	}
	// Strip comments first: the fix's own comment mentions the call it replaced,
	// and a guard that counts prose instead of code is not a guard.
	body := stripComments(src[i:])
	// Exactly ONE removal may exist, and only inside cleanupJailIfOurs. Any
	// second one is an error path wiping the jail unconditionally again.
	if n := countOf(body, "os.RemoveAll(jailDir)"); n != 1 {
		t.Fatalf("expected exactly 1 os.RemoveAll(jailDir) (inside cleanupJailIfOurs), found %d — a live sandbox's jail can be deleted by a failed restore", n)
	}
	if jailIdx(body, "cleanupJailIfOurs") < 0 {
		t.Fatal("restoreClone no longer guards its cleanup")
	}
	if jailIdx(body, "createdJail := os.IsNotExist") < 0 {
		t.Fatal("restoreClone no longer decides ownership before MkdirAll")
	}
}

// stripComments drops //-comment lines so the guard counts CODE, not prose.
func stripComments(s string) string {
	out := make([]byte, 0, len(s))
	for _, line := range splitLines(s) {
		t := line
		for len(t) > 0 && (t[0] == ' ' || t[0] == '\t') {
			t = t[1:]
		}
		if len(t) >= 2 && t[0] == '/' && t[1] == '/' {
			continue
		}
		out = append(out, line...)
		out = append(out, '\n')
	}
	return string(out)
}

func splitLines(s string) []string {
	var lines []string
	start := 0
	for i := 0; i < len(s); i++ {
		if s[i] == '\n' {
			lines = append(lines, s[start:i])
			start = i + 1
		}
	}
	lines = append(lines, s[start:])
	return lines
}

func countOf(h, n string) int {
	c, i := 0, 0
	for i+len(n) <= len(h) {
		if h[i:i+len(n)] == n {
			c++
			i += len(n)
			continue
		}
		i++
	}
	return c
}

func jailIdx(h, n string) int {
	for i := 0; i+len(n) <= len(h); i++ {
		if h[i:i+len(n)] == n {
			return i
		}
	}
	return -1
}

func TestSourceGuardRestoreCloneTracksItsOwnAddress(t *testing.T) {
	// Every failure after the clone is tracked tears down through stopVM, which
	// releases the entry's ip. Tracked under the snapshot's baked address, those
	// failures freed whichever sandbox holds that address here and leaked the
	// clone's own allocation.
	raw, err := os.ReadFile("snapshot.go")
	if err != nil {
		t.Fatal(err)
	}
	src := string(raw)
	i := jailIdx(src, "func restoreCloneFrom(")
	j := jailIdx(src, "func patchSnapshotConfig(")
	if i < 0 || j < i {
		t.Fatal("restoreClone not found")
	}
	body := stripComments(src[i:j])
	if jailIdx(body, "ip: meta.GuestIP") >= 0 || jailIdx(body, "ip: newIP, mac: newMac") < 0 {
		t.Fatal("restoreClone must track the clone under the address it allocated, not the snapshot's")
	}
}
