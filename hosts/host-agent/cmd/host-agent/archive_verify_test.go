package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// An archive must be proven readable before the source it replaces is deleted.
//
// THE PROD CASE (2026-07-27, sbx_01KXH8R017KCAC8TXWF4MWB3JJ, a Kortix sandbox):
//
//	unarchive tar: exit status 2: tar: Unexpected EOF in archive
//
// The S3 object was fine — 8.5 GB, 127-part multipart, no upload error. The TAR
// INSIDE it was short. By then the source jaildir had been deleted for weeks, so
// the customer's sandbox was unrecoverable.
//
// The reason it got that far is that nothing we ran could see the defect. tar's
// exit code covers the write; `zstd -t` covers the COMPRESSED FRAME. Neither
// reads the tar structure, and a short tar compressed faithfully passes both.
//
// These tests build real archives and truncate them, so they exercise the actual
// tar/zstd behaviour rather than a belief about it — the belief is exactly what
// was wrong before.

func haveTool(t *testing.T, name string) bool {
	t.Helper()
	_, err := exec.LookPath(name)
	return err == nil
}

// Build a real .tar.zst with enough content that truncation removes members.
func makeArchive(t *testing.T, dir string) string {
	t.Helper()
	src := filepath.Join(dir, "src")
	if err := os.MkdirAll(src, 0o755); err != nil {
		t.Fatal(err)
	}
	blob := strings.Repeat("platinum-archive-payload-", 4096) // ~100 KiB each
	for i := 0; i < 40; i++ {
		if err := os.WriteFile(filepath.Join(src, "f"+string(rune('a'+i%26))+string(rune('0'+i/26))), []byte(blob), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	arch := filepath.Join(dir, "a.tar.zst")
	out, err := exec.Command("tar", "-I", "zstd -T2", "-cf", arch, "-C", dir, "src").CombinedOutput()
	if err != nil {
		t.Fatalf("tar: %v: %s", err, out)
	}
	return arch
}

func TestVerifyArchive_AcceptsACompleteArchive(t *testing.T) {
	if !haveTool(t, "zstd") || !haveTool(t, "tar") {
		t.Skip("needs tar + zstd")
	}
	if err := verifyArchiveReadable(makeArchive(t, t.TempDir())); err != nil {
		t.Fatalf("a good archive must verify: %v", err)
	}
}

// THE REGRESSION: a truncated archive must be REJECTED — this is the case that
// destroyed a customer's sandbox.
func TestVerifyArchive_RejectsATruncatedArchive(t *testing.T) {
	if !haveTool(t, "zstd") || !haveTool(t, "tar") {
		t.Skip("needs tar + zstd")
	}
	dir := t.TempDir()
	arch := makeArchive(t, dir)
	fi, err := os.Stat(arch)
	if err != nil {
		t.Fatal(err)
	}
	// Cut the tail: the end-of-archive marker and some members go with it.
	if err := os.Truncate(arch, fi.Size()/2); err != nil {
		t.Fatal(err)
	}
	if err := verifyArchiveReadable(arch); err == nil {
		t.Fatal("a truncated archive verified clean — the source would have been deleted")
	}
}

// The property that made this bug survivable for so long, pinned so nobody
// "optimises" the check back down to `zstd -t`.
func TestVerifyArchive_ZstdAloneWouldNotHaveCaughtIt(t *testing.T) {
	if !haveTool(t, "zstd") || !haveTool(t, "tar") {
		t.Skip("needs tar + zstd")
	}
	dir := t.TempDir()
	src := filepath.Join(dir, "src")
	os.MkdirAll(src, 0o755)
	os.WriteFile(filepath.Join(src, "a"), []byte(strings.Repeat("x", 200000)), 0o644)

	// A SHORT TAR that is then compressed correctly: the frame is valid, the tar
	// is not. This is the shape that reached production.
	raw, err := exec.Command("tar", "-cf", "-", "-C", dir, "src").Output()
	if err != nil {
		t.Fatal(err)
	}
	short := filepath.Join(dir, "short.tar")
	if err := os.WriteFile(short, raw[:len(raw)-4096], 0o644); err != nil { // drop the EOF blocks
		t.Fatal(err)
	}
	arch := filepath.Join(dir, "short.tar.zst")
	if out, err := exec.Command("sh", "-c", "zstd -q -o "+arch+" "+short).CombinedOutput(); err != nil {
		t.Fatalf("zstd: %v: %s", err, out)
	}

	// zstd is HAPPY — the compressed frame is intact.
	if out, err := exec.Command("zstd", "-t", arch).CombinedOutput(); err != nil {
		t.Fatalf("precondition failed: zstd -t rejected it (%v: %s) — "+
			"the whole point is that it does not", err, out)
	}
	// Our check is not.
	if err := verifyArchiveReadable(arch); err == nil {
		t.Fatal("verify passed a short tar — this is exactly the prod failure")
	}
}

func TestVerifyArchive_RejectsGarbage(t *testing.T) {
	if !haveTool(t, "zstd") {
		t.Skip("needs zstd")
	}
	dir := t.TempDir()
	p := filepath.Join(dir, "junk.tar.zst")
	os.WriteFile(p, []byte("this is not a zstd frame at all"), 0o644)
	if err := verifyArchiveReadable(p); err == nil {
		t.Fatal("garbage verified clean")
	}
}

func TestVerifyArchive_RejectsAMissingFile(t *testing.T) {
	if err := verifyArchiveReadable(filepath.Join(t.TempDir(), "nope.tar.zst")); err == nil {
		t.Fatal("a missing archive verified clean")
	}
}

// The error must name what happened. "archive verify: exit status 2" with no
// context is how an operator ends up re-running the same thing three times.
func TestVerifyArchive_ErrorCarriesTheReason(t *testing.T) {
	if !haveTool(t, "zstd") || !haveTool(t, "tar") {
		t.Skip("needs tar + zstd")
	}
	dir := t.TempDir()
	arch := makeArchive(t, dir)
	fi, _ := os.Stat(arch)
	os.Truncate(arch, fi.Size()/2)
	err := verifyArchiveReadable(arch)
	if err == nil {
		t.Fatal("expected failure")
	}
	if len(strings.TrimSpace(err.Error())) < 10 {
		t.Fatalf("error is too bare to act on: %q", err)
	}
}
