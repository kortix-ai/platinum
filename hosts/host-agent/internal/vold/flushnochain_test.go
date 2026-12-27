//go:build linux

package vold

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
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
	gen := m1.st.Generation + 1
	open := func(change func(*MountSpec)) error {
		spec := MountSpec{VolMount: VolMount{MountID: m1.st.MountID, VolumeID: m1.st.VolumeID, OrgID: m1.st.OrgID, Generation: gen,
			Commit: head, BaseCommitID: head.CommitID, Policy: Policy{Durability: DurabilityPeer}}, SandboxID: "sbx2", JailDir: t.TempDir()}
		if change != nil {
			change(&spec)
		}
		m, err := d.Open(ctx, spec)
		if err == nil {
			t.Cleanup(func() { m.stopLoop(); m.closeFiles() })
			gen++
			return nil
		}
		// A refusal leaves nothing: the next open of the same generation
		// (the caller's retry) cannot load a mount from it.
		if _, serr := os.Stat(d.mountDir(spec.MountID, gen)); !errors.Is(serr, os.ErrNotExist) {
			t.Fatalf("the refused open left its generation on disk (%v)", serr)
		}
		return err
	}
	replay := func(s *MountSpec) { s.Replay = &FlushReplay{MountID: m1.st.MountID, Generation: m1.st.Generation} }

	for range 2 {
		if err := open(nil); !errors.Is(err, ErrNoFlushChain) {
			t.Fatalf("fsync open: %v, want %v", err, ErrNoFlushChain)
		}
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
	m, l2, st := newDurMount(t, 4*BlockSize, DurabilityPeer)
	q := newFakeQueue(m)
	chained := m.d.cfg.Store.(chainedStore)
	m.d.cfg.Store = st
	if rc := writeAndFlush(t, q, BlockSize, 'x'); rc == 0 {
		t.Fatal("an fsync that left no link was acknowledged")
	}
	// Its blocks are still owed: the next flush that can record them does,
	// in the store's link, from which alone another host rebuilds the write.
	m.d.cfg.Store = chained
	if rc := q.flush(); rc != 0 {
		t.Fatalf("flush on a store that keeps chains: %d", rc)
	}
	ctx, org := context.Background(), m.org()
	seqs, err := chained.ListFlushLinks(ctx, org, m.st.VolumeID, m.st.MountID, m.st.Generation)
	if err != nil || len(seqs) != 1 {
		t.Fatalf("links in the store: %v (%v), want one", seqs, err)
	}
	raw, err := chained.GetFlushLink(ctx, org, m.st.VolumeID, m.st.MountID, m.st.Generation, seqs[0])
	if err != nil {
		t.Fatal(err)
	}
	var link FlushLink
	if err := json.Unmarshal(raw, &link); err != nil {
		t.Fatal(err)
	}
	mfs, err := LoadFlushManifests(link.Head, func(sha string) ([]byte, error) { return l2.get(org, sha) })
	if err != nil || link.Kind != linkFlush || len(mfs) != 1 {
		t.Fatalf("link %+v: %d manifests (%v), want the one flush", link, len(mfs), err)
	}
	b, err := l2.get(org, mfs[0].Blocks[1])
	if err != nil || len(b) == 0 || b[0] != 'x' {
		t.Fatalf("the write of the refused fsync is not in the linked flush (%v)", err)
	}
}

// A mount recovered after a daemon restart on such a store refuses the
// guest's fsync before its first write too: with no chain, nothing says what
// the previous daemon acknowledged is off the host.
func TestFsyncAfterARestartWithoutAChainStore(t *testing.T) {
	m0, _, st := newDurMount(t, 4*BlockSize, DurabilityPeer)
	d := m0.d
	d.cfg.Store, d.bootID = st, "boot"
	old := startMountDevice
	startMountDevice = func(*Mount, bool) error { return nil }
	t.Cleanup(func() { startMountDevice = old })
	m0.st.BootID = d.bootID
	if err := writeFileDurable(filepath.Join(m0.dir, "base.bin"), m0.ls.Load().base.marshal()); err != nil {
		t.Fatal(err)
	}
	if err := m0.saveState(); err != nil {
		t.Fatal(err)
	}
	m, err := d.recoverOne(m0.dir)
	if err != nil || m == nil {
		t.Fatalf("recoverOne: %v %v", m, err)
	}
	t.Cleanup(func() { stopLoopForCleanup(t, m); m.closeFiles() })
	if err := m.durableFlush(context.Background(), DurabilityPeer); !errors.Is(err, ErrNoFlushChain) {
		t.Fatalf("flush before the first write: %v, want %v", err, ErrNoFlushChain)
	}
	if rc := newFakeQueue(m).flush(); rc == 0 {
		t.Fatal("the guest's fsync was acknowledged")
	}
}
