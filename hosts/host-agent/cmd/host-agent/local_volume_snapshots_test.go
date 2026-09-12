package main

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"
)

func TestBoundedLocalVolumeOutputCapsUntrustedCommandDiagnostics(t *testing.T) {
	w := &boundedLocalVolumeOutput{}
	payload := bytes.Repeat([]byte("x"), localVolumeCommandOutputLimit+4096)
	n, err := w.Write(payload)
	if err != nil || n != len(payload) {
		t.Fatalf("Write() = %d, %v; want %d, nil", n, err, len(payload))
	}
	out := w.Bytes()
	if len(out) > localVolumeCommandOutputLimit+64 {
		t.Fatalf("bounded output grew to %d bytes", len(out))
	}
	if !bytes.Contains(out, []byte("output truncated by Platinum")) {
		t.Fatal("truncation marker missing")
	}
}

func TestLocalVolumeSnapshotPathsUseStableIDs(t *testing.T) {
	old := dataRoot
	dataRoot = t.TempDir()
	t.Cleanup(func() { dataRoot = old })
	volumeID := "vol_01TEST"
	backing := filepath.Join(dataRoot, "volumes", volumeID+".ext4")
	if err := os.MkdirAll(filepath.Dir(backing), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(backing, []byte("x"), 0600); err != nil {
		t.Fatal(err)
	}
	if got, err := localVolumeBackingPath(volumeID, backing); err != nil || got != backing {
		t.Fatalf("stable backing rejected: got=%q err=%v", got, err)
	}
	if _, err := localVolumeBackingPath(volumeID, filepath.Join(dataRoot, "other.ext4")); err == nil {
		t.Fatal("arbitrary backing path accepted")
	}
	want := filepath.Join(dataRoot, "volume-snapshots", volumeID, "vsnap_01SNAP", "volume.ext4")
	if got, err := localVolumeSnapshotPath(volumeID, "vsnap_01SNAP"); err != nil || got != want {
		t.Fatalf("snapshot path mismatch: got=%q want=%q err=%v", got, want, err)
	}
	for _, bad := range []string{"../escape", "vsnap_../../escape", "snap_01"} {
		if _, err := localVolumeSnapshotPath(volumeID, bad); err == nil {
			t.Fatalf("unsafe snapshot id %q accepted", bad)
		}
	}
}

func TestLocalVolumeDeletePathCannotEscapeStableVolumeIdentity(t *testing.T) {
	old := dataRoot
	dataRoot = t.TempDir()
	t.Cleanup(func() { dataRoot = old })
	volumeID := "vol_01DELETE"
	backing := filepath.Join(dataRoot, "volumes", volumeID+".ext4")
	if err := os.MkdirAll(filepath.Dir(backing), 0700); err != nil {
		t.Fatal(err)
	}
	if got, err := localVolumeDeletePath(volumeID, backing); err != nil || got != "" {
		t.Fatalf("missing stable backing should be idempotent: got=%q err=%v", got, err)
	}
	if err := os.WriteFile(backing, []byte("x"), 0600); err != nil {
		t.Fatal(err)
	}
	if got, err := localVolumeDeletePath(volumeID, backing); err != nil || got != backing {
		t.Fatalf("stable backing rejected: got=%q err=%v", got, err)
	}
	if _, err := localVolumeDeletePath(volumeID, filepath.Join(dataRoot, "victim")); err == nil {
		t.Fatal("arbitrary delete path accepted")
	}
	if err := os.Remove(backing); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(dataRoot, "victim"), backing); err != nil {
		t.Fatal(err)
	}
	if _, err := localVolumeDeletePath(volumeID, backing); err == nil {
		t.Fatal("symlink delete target accepted")
	}
}
