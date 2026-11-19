package main

import (
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
)

// A mount without the work RPO uploading a big commit (its frozen epoch is in
// DirtyBytes) must still reach the control plane: the rig read dirty 0 for
// the whole upload of a 60 GiB write.
func TestVolSaveListCarriesEveryWritableMountsDirtyBytes(t *testing.T) {
	now := time.Now()
	mi := func(s vold.MountStats) vold.MountInfo { return vold.MountInfo{MountStats: s} }
	got := volSaveList([]vold.MountInfo{
		mi(vold.MountStats{MountID: "vm_upload", Generation: 1, DirtyBytes: 60 << 30, PendingEpochs: 1, LastError: "x", UnsavedSince: now}),
		mi(vold.MountStats{MountID: "vm_stranded", Generation: 2, DirtyBytes: 7 << 30, Unflushed: true, Closed: true}),
		mi(vold.MountStats{MountID: "vm_idle", Generation: 1, DirtyBytes: 8192, Clean: true}),
		mi(vold.MountStats{MountID: "vm_view", Generation: 1, DirtyBytes: 1 << 20, ReadOnly: true}),
		mi(vold.MountStats{MountID: "vm_rpo", Generation: 3, DirtyBytes: 4096, ReportSave: true, UnsavedSince: now, Backpressure: true, LastError: "slow"}),
	})
	by := map[string]volSaveMount{}
	for _, e := range got {
		by[e.MountID] = e
	}
	if len(got) != 4 {
		t.Fatalf("listed %d mounts, want 4 (every writable one): %+v", len(got), got)
	}
	if e := by["vm_upload"]; e.DirtyBytes != 60<<30 || e.UnsavedSince != "" || e.Error != "" || e.Backpressure {
		t.Fatalf("uploading mount: %+v", e)
	}
	if e := by["vm_stranded"]; e.DirtyBytes != 7<<30 || e.Generation != 2 {
		t.Fatalf("closed unflushed mount: %+v", e)
	}
	if e := by["vm_idle"]; e.DirtyBytes != 0 {
		t.Fatalf("clean mount's thaw noise reported as unsaved: %+v", e)
	}
	if _, ok := by["vm_view"]; ok {
		t.Fatal("read-only mount listed")
	}
	if e := by["vm_rpo"]; e.DirtyBytes != 4096 || e.UnsavedSince == "" || !e.Backpressure || e.Error != "slow" {
		t.Fatalf("RPO mount lost its unsaved age: %+v", e)
	}
}
