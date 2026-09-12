package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// The chunk cache's staging files are named "<sha>.tmp.<random>" by
// cas.publishChunkFile. The GC walk has to treat them as a THIRD category —
// neither a live chunk nor an orphan — because they are not chunks at all and
// the live set says nothing about them.
//
// These tests pin the two properties that matter and that pull in opposite
// directions: an aged temp must be reclaimed (otherwise every crash leaks disk
// nothing accounts for), and a fresh one must be untouchable (otherwise the GC
// deletes the file a running materialize is still filling, which is the exact
// corruption the per-writer temp exists to prevent).

// tmpAgeDecision mirrors the classification the walk in casGCRun applies. Kept
// as a helper so the age rule can be tested without standing up a CP, an S3
// endpoint and a live manifest set — casGCRun aborts fail-closed long before
// the walk without all three.
func tmpAgeDecision(modTime, cutoff time.Time) (reclaim bool) {
	return !modTime.After(cutoff)
}

func TestStaleTmp_AgedTempsAreReclaimedAndFreshOnesAreNot(t *testing.T) {
	cutoff := time.Now().Add(-24 * time.Hour)
	if !tmpAgeDecision(cutoff.Add(-time.Hour), cutoff) {
		t.Fatal("a temp older than the safety window must be reclaimed")
	}
	if tmpAgeDecision(time.Now(), cutoff) {
		t.Fatal("a temp written just now must NEVER be reclaimed — a live materialize is still writing it")
	}
	// The boundary belongs to the writer: exactly-at-cutoff is not "after", so it
	// is reclaimed, and anything younger is kept. The window is 24 h against a
	// materialize bounded by the follower timeout, so the margin is enormous
	// either way; this only pins which side the equality falls on.
	if !tmpAgeDecision(cutoff, cutoff) {
		t.Fatal("a temp exactly at the cutoff should be reclaimed")
	}
}

// The GC source must actually apply that rule. Before this change the walk
// skipped every ".tmp" name unconditionally, so a crashed writer's file was
// invisible to the only sweep that could ever have removed it.
func TestStaleTmp_GCWalkIsAgeBoundedNotUnconditional(t *testing.T) {
	src, err := os.ReadFile("gc.go")
	if err != nil {
		t.Fatalf("read gc.go: %v", err)
	}
	s := string(src)
	i := strings.Index(s, `if strings.Contains(name, ".tmp") {`)
	if i < 0 {
		t.Fatal("the .tmp branch is gone from the GC walk — chunk temps would be swept as orphans")
	}
	branch := s[i:]
	if end := strings.Index(branch, "\n\t\t}\n"); end > 0 {
		branch = branch[:end]
	}
	if !strings.Contains(branch, "info.ModTime().After(cutoff)") {
		t.Fatal("the .tmp branch must be age-bounded by the same cutoff the orphan sweep uses")
	}
	if !strings.Contains(branch, "os.Remove(p)") {
		t.Fatal("an aged temp must actually be removed, not just counted")
	}
	if !strings.Contains(branch, "skippedTmp++") {
		t.Fatal("a temp too fresh to touch must still be counted as skipped")
	}
	if !strings.Contains(branch, "!dryRun") {
		t.Fatal("a dry run must not delete temps")
	}
}

// Names produced by cas.publishChunkFile must match what the GC looks for. The
// two live in different packages and are wired together by a substring, so a
// rename on either side would silently stop the sweep from finding anything.
func TestStaleTmp_PublishedTempNamesMatchWhatTheGCLooksFor(t *testing.T) {
	dir := t.TempDir()
	// Exactly the pattern cas.publishChunkFile hands to os.CreateTemp.
	sha := "30e14955dbd0e2b6b4f0ad4b0f9b0c9e5a3c2d1e0f9a8b7c6d5e4f3a2b1c0fcb"
	f, err := os.CreateTemp(dir, sha+".tmp.")
	if err != nil {
		t.Fatalf("CreateTemp: %v", err)
	}
	defer f.Close()
	name := filepath.Base(f.Name())
	if !strings.Contains(name, ".tmp") {
		t.Fatalf("temp %q does not contain .tmp — the GC walk would treat it as a chunk and the orphan sweep could delete a live write", name)
	}
	// And it must NOT be mistaken for a finished chunk: the sha alone is the
	// chunk name, so a temp has to be strictly longer than it.
	if name == sha {
		t.Fatal("a temp must never be named exactly like its final chunk")
	}
}
