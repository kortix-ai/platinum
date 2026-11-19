//go:build linux

package vold

import (
	"bytes"
	"context"
	"testing"
)

// Under the default flush level (commit) a guest fsync is acknowledged at
// once and the data is durable only with the next commit (flushdur.go). A
// host lost in between loses what the fsync acknowledged: the next owner
// opens the mount's next generation at the last commit, and nothing on that
// path can know what was acknowledged. What the next owner can learn comes
// from the old host's own report while it lived: its stats (the heartbeat's
// volSave) carry the unsaved bytes and the time of the oldest unsaved write,
// and the control plane keeps them on the mount row.
func TestCommitLevelAckedFsyncIsLostOnTakeoverAndOnlyTheReportSaysSo(t *testing.T) {
	const size = 8 * BlockSize
	m1, _, _ := newFastMount(t, size, false)
	d, ctx := m1.d, context.Background()
	if got := m1.durability(); got != DurabilityCommit {
		t.Fatalf("default durability %q, want commit", got)
	}

	// Committed: block 0.
	if err := m1.writeAt(ctx, fill('A'), 0); err != nil {
		t.Fatal(err)
	}
	if _, err := m1.commitEpoch(ctx, takeEpoch(t, m1)); err != nil {
		t.Fatal(err)
	}
	head := m1.BaseRef()
	m1.baseWG.Wait()

	// Written and fsynced through the device: the flush is acknowledged at
	// once, before any commit holds block 2.
	q := newFakeQueue(m1)
	if rc := q.write(2*BlockSize, fill('B')); rc != 4096 {
		t.Fatalf("write: %d", rc)
	}
	if rc := q.flush(); rc != 0 {
		t.Fatalf("flush: %d, want an acknowledgement", rc)
	}
	q.wait()
	acked := deviceImage(t, m1)
	if !bytes.Equal(acked[2*BlockSize:2*BlockSize+4096], fill('B')) {
		t.Fatal("generation 1 does not show its own acknowledged write")
	}

	// What the host reports while it lives: the acknowledged write is unsaved.
	st := m1.Stats()
	if st.Clean || st.DirtyBytes == 0 || st.UnsavedSince.IsZero() {
		t.Fatalf("stats after an acknowledged fsync: clean=%v dirty=%d unsavedSince=%v, want the unsaved write reported",
			st.Clean, st.DirtyBytes, st.UnsavedSince)
	}
	if st.LastCommitID != head.CommitID {
		t.Fatalf("last commit %q, want %q", st.LastCommitID, head.CommitID)
	}

	// The host is lost before the next commit lands. Generation 2 opens at
	// the head on another host, as the control plane sends it for a mount at
	// the commit level: no replay.
	spec := MountSpec{VolMount: VolMount{MountID: m1.st.MountID, VolumeID: m1.st.VolumeID, OrgID: m1.st.OrgID,
		Generation: m1.st.Generation + 1, Commit: head, BaseCommitID: head.CommitID},
		SandboxID: "sbx2", JailDir: t.TempDir()}
	m2, err := d.create(ctx, d.mountDir(spec.MountID, spec.Generation), spec)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(m2.closeFiles)
	got := deviceImage(t, m2)
	if !bytes.Equal(got[:4096], fill('A')) {
		t.Fatal("generation 2 lost the committed block")
	}
	if bytes.Equal(got[2*BlockSize:2*BlockSize+4096], fill('B')) {
		t.Fatal("generation 2 holds the acknowledged block: the commit level kept it after all")
	}
	// Generation 2 knows nothing of the loss: it is clean at the head.
	if s2 := m2.Stats(); !s2.Clean || s2.LastCommitID != head.CommitID && s2.BaseCommitID != head.CommitID {
		t.Fatalf("generation 2 stats: clean=%v last=%q base=%q", s2.Clean, s2.LastCommitID, s2.BaseCommitID)
	}
}
