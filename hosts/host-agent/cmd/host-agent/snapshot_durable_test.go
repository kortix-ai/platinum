package main

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

// A sandbox's snapshots dir as snapshotVM leaves it: one dir per snapshot,
// rootfs.ext4 first, snap-meta.json last.
func writeSnap(t *testing.T, sandboxID, snapID string, durable bool) string {
	t.Helper()
	dir := filepath.Join(dataRoot, "snapshots", sandboxID, snapID)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "rootfs.ext4"), []byte("disk"), 0o644); err != nil {
		t.Fatal(err)
	}
	meta := `{"diskOnly":true,"cpu":2,"ramMb":2048}`
	if durable {
		meta = `{"diskOnly":true,"cpu":2,"ramMb":2048,"durable":true}`
	}
	if err := os.WriteFile(filepath.Join(dir, "snap-meta.json"), []byte(meta), 0o644); err != nil {
		t.Fatal(err)
	}
	return dir
}

func TestSandboxDeleteKeepsDurableSnapshotsAndRemovesTheRest(t *testing.T) {
	old := dataRoot
	dataRoot = t.TempDir()
	t.Cleanup(func() { dataRoot = old })
	const sbx = "sbx_01DURABLESNAPTEST0000000001"
	kept := writeSnap(t, sbx, "snap_kept", true)
	gone := writeSnap(t, sbx, "snap_gone", false)
	partial := filepath.Join(dataRoot, "snapshots", sbx, "snap_partial") // a snapshot cut short: no meta yet
	if err := os.MkdirAll(partial, 0o755); err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(filepath.Join(partial, "rootfs.ext4"), []byte("half"), 0o644)
	jail := filepath.Join(dataRoot, "vms", sbx)
	_ = os.MkdirAll(jail, 0o755)

	if err := removeSandboxLocalArtifacts(sbx); err != nil {
		t.Fatal(err)
	}
	if !pathExists(filepath.Join(kept, "rootfs.ext4")) || !pathExists(filepath.Join(kept, "snap-meta.json")) {
		t.Fatalf("the durable snapshot's disk or meta is gone: %s", kept)
	}
	if pathExists(gone) || pathExists(partial) {
		t.Fatalf("a snapshot that is not durable survived the delete: gone=%v partial=%v", pathExists(gone), pathExists(partial))
	}
	if pathExists(jail) {
		t.Fatalf("the jail survived the delete")
	}
}

func TestSandboxDeleteWithoutDurableSnapshotsRemovesTheWholeDir(t *testing.T) {
	old := dataRoot
	dataRoot = t.TempDir()
	t.Cleanup(func() { dataRoot = old })
	const sbx = "sbx_01DURABLESNAPTEST0000000002"
	writeSnap(t, sbx, "snap_a", false)
	writeSnap(t, sbx, "snap_b", false)
	if err := removeSandboxLocalArtifacts(sbx); err != nil {
		t.Fatal(err)
	}
	if pathExists(filepath.Join(dataRoot, "snapshots", sbx)) {
		t.Fatalf("snapshots/%s survived although none of its snapshots is durable", sbx)
	}
}

func TestSnapshotIsDurableReadsOnlyAnExplicitMark(t *testing.T) {
	old := dataRoot
	dataRoot = t.TempDir()
	t.Cleanup(func() { dataRoot = old })
	if !snapshotIsDurable(writeSnap(t, "sbx_x", "snap_d", true)) {
		t.Fatal("durable meta read as not durable")
	}
	if snapshotIsDurable(writeSnap(t, "sbx_x", "snap_n", false)) {
		t.Fatal("meta without the mark read as durable")
	}
	bad := filepath.Join(dataRoot, "snapshots", "sbx_x", "snap_bad")
	_ = os.MkdirAll(bad, 0o755)
	_ = os.WriteFile(filepath.Join(bad, "snap-meta.json"), []byte(`{"durable":`), 0o644)
	if snapshotIsDurable(bad) || snapshotIsDurable(filepath.Join(dataRoot, "nope")) {
		t.Fatal("an unreadable or missing meta read as durable")
	}
}

// The CP's sandbox.snapshot payload carries durable, and snapshotVM records it
// in snap-meta.json only after the disk copy (so a marked dir is whole).
func TestSnapshotPayloadCarriesDurableIntoTheMeta(t *testing.T) {
	src, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatal(err)
	}
	if !regexp.MustCompile("Durable bool `json:\"durable,omitempty\"`").Match(src) ||
		!strings.Contains(string(src), "snapshotVM(p.SandboxID, p.SnapshotID, p.ScrubEnv, p.ClearTmp, p.ClearSSHKeys, p.Durable)") {
		t.Fatal("sandbox.snapshot no longer passes the payload's durable to snapshotVM")
	}
	snap, err := os.ReadFile("snapshot.go")
	if err != nil {
		t.Fatal(err)
	}
	s := string(snap)
	reflink := strings.Index(s, `runReflink("snapshot "+sandboxID`)
	mark := strings.Index(s, `snapMeta["durable"] = true`)
	write := strings.Index(s, `filepath.Join(snapDir, "snap-meta.json"), snapMetaB`)
	if reflink < 0 || mark < 0 || write < 0 || !(reflink < mark && mark < write) {
		t.Fatalf("snapshotVM must copy the disk, then mark durable, then write the meta (reflink %d, mark %d, write %d)", reflink, mark, write)
	}
}

func pathExists(p string) bool { _, err := os.Stat(p); return err == nil }

// Every beat that carries volV advertises durable snapshots, or the CP reads a
// short beat as an agent that predates them and stops marking snapshots durable.
func TestBeatAdvertisesDurableSnapshots(t *testing.T) {
	body := map[string]any{}
	volBeatFields(body)
	if body["durableSnapshotsV"] != durableSnapshotsWireVersion || durableSnapshotsWireVersion < 1 {
		t.Fatalf("durableSnapshotsV = %v, want %d", body["durableSnapshotsV"], durableSnapshotsWireVersion)
	}
	if body["volV"] == nil {
		t.Fatal("volBeatFields no longer sends volV, so the CP's retraction rule no longer holds")
	}
}
