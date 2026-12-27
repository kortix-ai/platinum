//go:build linux

package vold

import (
	"context"
	"errors"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// A store that keeps no chains: a writable fsync mount does not open, with a
// chain to replay or without. The same volume opens at `commit`, read-only,
// or on a store that keeps chains.
func TestFsyncOpenNeedsAChainStore(t *testing.T) {
	m1, _, _ := newFastMount(t, 4*BlockSize, false)
	d, ctx := m1.d, context.Background()
	old := startMountDevice
	startMountDevice = func(*Mount, bool) error { return nil }
	t.Cleanup(func() { startMountDevice = old })
	if err := m1.writeAt(ctx, fill('A'), 0); err != nil {
		t.Fatal(err)
	}
	if _, err := m1.commitEpoch(ctx, takeEpoch(t, m1)); err != nil {
		t.Fatal(err)
	}
	head := m1.BaseRef()
	m1.baseWG.Wait()
	gen := m1.st.Generation
	open := func(change func(*MountSpec)) error {
		gen++
		spec := MountSpec{VolMount: VolMount{MountID: m1.st.MountID, VolumeID: m1.st.VolumeID, OrgID: m1.st.OrgID, Generation: gen,
			Commit: head, BaseCommitID: head.CommitID, Policy: Policy{Durability: DurabilityPeer}}, SandboxID: "sbx2", JailDir: t.TempDir()}
		if change != nil {
			change(&spec)
		}
		m, err := d.Open(ctx, spec)
		if err == nil {
			t.Cleanup(func() { m.stopLoop(); m.closeFiles() })
		}
		return err
	}
	replay := func(s *MountSpec) { s.Replay = &FlushReplay{MountID: m1.st.MountID, Generation: m1.st.Generation} }

	if err := open(nil); !errors.Is(err, ErrNoFlushChain) {
		t.Fatalf("fsync open: %v, want %v", err, ErrNoFlushChain)
	}
	if err := open(replay); !errors.Is(err, ErrNoFlushChain) {
		t.Fatalf("fsync open with a replay: %v, want %v", err, ErrNoFlushChain)
	}
	if err := open(func(s *MountSpec) { replay(s); s.Policy.Durability = DurabilityCommit }); !errors.Is(err, ErrNoFlushChain) {
		t.Fatalf("an open told to replay that cannot: %v, want %v", err, ErrNoFlushChain)
	}
	if err := open(func(s *MountSpec) { s.Policy.Durability = DurabilityCommit }); err != nil {
		t.Fatalf("commit-level open: %v", err)
	}
	if err := open(func(s *MountSpec) { s.ReadOnly = true }); err != nil {
		t.Fatalf("read-only open: %v", err)
	}
	d.cfg.Store = chainBlockStore{BlockStore: d.cfg.Store, chain: volimg.NewMemStore()}
	if err := open(nil); err != nil {
		t.Fatalf("fsync open on a store that keeps chains: %v", err)
	}
}

// A mount that is already open (recovered after a restart) on such a store
// answers the guest's fsync with an error, never with success.
func TestFsyncWithoutAChainStoreIsNotAcknowledged(t *testing.T) {
	m, _, st := newDurMount(t, 4*BlockSize, DurabilityPeer)
	q := newFakeQueue(m)
	chained := m.d.cfg.Store
	m.d.cfg.Store = st
	if rc := writeAndFlush(t, q, BlockSize, 'x'); rc == 0 {
		t.Fatal("an fsync that left no link was acknowledged")
	}
	// Its blocks are still owed: the next flush that can record them does.
	m.d.cfg.Store = chained
	if rc := q.flush(); rc != 0 {
		t.Fatalf("flush on a store that keeps chains: %d", rc)
	}
	mfs := rebuilt(t, m, m.d.cfg.L2.(*flakyL2), EmptyImage(4*BlockSize), 0, false)
	if mfs[BlockSize] != 'x' {
		t.Fatal("the write of the refused fsync is not in the next one")
	}
}
