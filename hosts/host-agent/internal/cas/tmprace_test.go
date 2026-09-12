package cas

// Two materializes of the same PATH must not destroy each other's temp file.
//
// The temp name was a fixed "<rootfs>.tmp", shared by every materialize of that
// path, while the singleflight keys on templateID — which is not the same
// thing. Prod 2026-08-09 carried FOUR template IDs mapping to one rootfs_path
// (a base plus its renamed/deprecated descendants):
//
//   tpl_01KZJ7143G  kortix-ci-v10-…-base      ready
//   tpl_01KZJ8CMGB  kortix-ci-v10-…__deleted  deprecated
//   tpl_01KZJ9R5YD  kortix-ci-v11-…__deleted  deprecated   <- the failure
//   tpl_01KZJAV5A0  kortix-ci-v12-…           ready
//
// so two IDs materialized concurrently and whichever ran the stale-tmp cleanup
// (or hit an error path) unlinked the other's in-flight file. The loser's
// write, Sync and Close all succeed on the unlinked fd; only the rename fails:
//
//   cas.materialize rename: rename …/rootfs.ext4.tmp …/rootfs.ext4:
//   no such file or directory
//
// That surfaced as failed-start on a customer's sandbox.

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// tmpNameFor mirrors the production temp-name construction. The source guard
// below fails if materialize.go stops matching it.
func tmpNameFor(rootfsPath string, pid int, nanos int64) string {
	return fmt.Sprintf("%s.tmp.%d.%d", rootfsPath, pid, nanos)
}

func TestTempNamesAreUniquePerAttempt(t *testing.T) {
	root := "/var/platinum/data/templates/org_x__tpl/rootfs.ext4"
	a := tmpNameFor(root, 100, 1)
	b := tmpNameFor(root, 100, 2) // same process, later attempt
	c := tmpNameFor(root, 200, 1) // different process, same instant
	if a == b || a == c || b == c {
		t.Fatalf("temp names collide: %q %q %q", a, b, c)
	}
	for _, n := range []string{a, b, c} {
		if !strings.HasPrefix(n, root+".tmp") {
			t.Fatalf("%q must stay a sibling of the rootfs so the sweep can find it", n)
		}
	}
}

func TestSweepLeavesLiveTempFilesAlone(t *testing.T) {
	// THE REGRESSION GUARD. A sweep that reaps a young file reintroduces the
	// exact bug this change removes — one attempt deleting another's in-flight
	// temp — just on a timer instead of on entry.
	dir := t.TempDir()
	root := filepath.Join(dir, "rootfs.ext4")
	live := tmpNameFor(root, os.Getpid(), time.Now().UnixNano())
	if err := os.WriteFile(live, []byte("in flight"), 0o644); err != nil {
		t.Fatal(err)
	}
	sweepStaleTmp(root, time.Hour)
	if _, err := os.Stat(live); err != nil {
		t.Fatalf("sweep deleted a live temp file: %v", err)
	}
}

func TestSweepReapsAbandonedTempFiles(t *testing.T) {
	// A crashed or OOM-killed process leaves its temp behind. Names are unique
	// now, so nothing overwrites them — without a sweep they accumulate on a
	// disk that has hit ENOSPC before (2026-07-21).
	dir := t.TempDir()
	root := filepath.Join(dir, "rootfs.ext4")
	old := tmpNameFor(root, 999, 1)
	if err := os.WriteFile(old, []byte("abandoned"), 0o644); err != nil {
		t.Fatal(err)
	}
	past := time.Now().Add(-3 * time.Hour)
	if err := os.Chtimes(old, past, past); err != nil {
		t.Fatal(err)
	}
	sweepStaleTmp(root, time.Hour)
	if _, err := os.Stat(old); !os.IsNotExist(err) {
		t.Fatalf("abandoned temp survived the sweep: %v", err)
	}
}

func TestSweepNeverTouchesTheRealRootfs(t *testing.T) {
	// The prefix is "<rootfs>.tmp" — a bug that widened it to "<rootfs>" would
	// delete the materialized template itself, and every sandbox on this host
	// that boots from it.
	dir := t.TempDir()
	root := filepath.Join(dir, "rootfs.ext4")
	if err := os.WriteFile(root, []byte("the real thing"), 0o644); err != nil {
		t.Fatal(err)
	}
	past := time.Now().Add(-99 * time.Hour)
	if err := os.Chtimes(root, past, past); err != nil {
		t.Fatal(err)
	}
	sweepStaleTmp(root, time.Minute)
	if _, err := os.Stat(root); err != nil {
		t.Fatalf("sweep deleted the materialized rootfs: %v", err)
	}
}

func TestSweepIgnoresOtherTemplatesInTheSameDir(t *testing.T) {
	dir := t.TempDir()
	root := filepath.Join(dir, "rootfs.ext4")
	other := filepath.Join(dir, "other.ext4.tmp.1.1")
	if err := os.WriteFile(other, []byte("not ours"), 0o644); err != nil {
		t.Fatal(err)
	}
	past := time.Now().Add(-99 * time.Hour)
	_ = os.Chtimes(other, past, past)
	sweepStaleTmp(root, time.Minute)
	if _, err := os.Stat(other); err != nil {
		t.Fatalf("sweep reached outside its own rootfs prefix: %v", err)
	}
}

func TestSweepSurvivesAMissingDirectory(t *testing.T) {
	// Best-effort by contract: a failed sweep must never fail a materialize.
	sweepStaleTmp("/nonexistent/definitely/not/here/rootfs.ext4", time.Minute)
}

func TestSourceGuardTempNameIsNotFixed(t *testing.T) {
	// The whole fix is that this name is no longer shared. A revert to
	// `rootfsPath + ".tmp"` would pass every behavioural test above (they use
	// tmpNameFor, not production) while restoring the prod failure.
	src, err := os.ReadFile("materialize.go")
	if err != nil {
		t.Fatal(err)
	}
	s := string(src)
	if strings.Contains(s, `tmpPath := rootfsPath + ".tmp"`) {
		t.Fatal("temp path is back to a fixed name shared by every attempt on this path")
	}
	if !strings.Contains(s, `fmt.Sprintf("%s.tmp.%d.%d", rootfsPath, os.Getpid()`) {
		t.Fatal("temp path is no longer built per-attempt from pid+time")
	}
	// And the unconditional pre-write Remove must stay gone: that was the line
	// that deleted a concurrent attempt's file.
	if strings.Contains(s, "// Remove any stale .tmp from a previous interrupted run.") {
		t.Fatal("the unconditional stale-tmp Remove is back")
	}
}
