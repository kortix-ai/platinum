//go:build linux

package vold

import (
	"bytes"
	"context"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// chainBlockStore adds a flush chain to any test block store.
type chainBlockStore struct {
	BlockStore
	chain *volimg.MemStore
}

func (c chainBlockStore) PutFlushLink(ctx context.Context, org, vol, mount string, gen int, seq int64, b []byte) error {
	return c.chain.PutFlushLink(ctx, org, vol, mount, gen, seq, b)
}
func (c chainBlockStore) ListFlushLinks(ctx context.Context, org, vol, mount string, gen int) ([]int64, error) {
	return c.chain.ListFlushLinks(ctx, org, vol, mount, gen)
}
func (c chainBlockStore) GetFlushLink(ctx context.Context, org, vol, mount string, gen int, seq int64) ([]byte, error) {
	return c.chain.GetFlushLink(ctx, org, vol, mount, gen, seq)
}
func (c chainBlockStore) PutFlushCommit(ctx context.Context, org, vol, mount string, gen int, id string, b []byte) error {
	return c.chain.PutFlushCommit(ctx, org, vol, mount, gen, id, b)
}
func (c chainBlockStore) GetFlushCommit(ctx context.Context, org, vol, mount string, gen int, id string) ([]byte, error) {
	return c.chain.GetFlushCommit(ctx, org, vol, mount, gen, id)
}
func (c chainBlockStore) DeleteFlushChain(ctx context.Context, org, vol, mount string, gen int) error {
	return c.chain.DeleteFlushChain(ctx, org, vol, mount, gen)
}

func fill(b byte) []byte { return bytes.Repeat([]byte{b}, 4096) }

// The host-loss story of milestone A2, inside one test: generation 1 commits
// once, then writes and fsyncs more (acknowledged, not committed), then writes
// once more without fsync, and its host is lost. Generation 2 opens at the
// head commit with Replay naming generation 1: its device holds everything
// generation 1 acknowledged and nothing it did not, its own chain holds the
// replayed blocks before the guest boots, and generation 1 can no longer
// acknowledge a flush.
func TestReplayAfterHostLossKeepsEveryAckedFlush(t *testing.T) {
	const size = 8 * BlockSize
	m1, _, _ := newFastMount(t, size, false)
	d, ctx := m1.d, context.Background()
	cs := chainBlockStore{BlockStore: d.cfg.Store, chain: volimg.NewMemStore()}
	d.cfg.Store = cs
	m1.st.Policy.Durability = DurabilityPeer

	// Committed: block 0.
	if err := m1.writeAt(ctx, fill('A'), 0); err != nil {
		t.Fatal(err)
	}
	if _, err := m1.commitEpoch(ctx, takeEpoch(t, m1)); err != nil {
		t.Fatal(err)
	}
	head := m1.BaseRef()
	m1.baseWG.Wait()

	// Acknowledged by fsync, not committed: blocks 2 and 3 (block 0 rewritten too).
	for _, w := range []struct {
		blk int64
		b   byte
	}{{2, 'B'}, {3, 'C'}, {0, 'D'}} {
		if err := m1.writeAt(ctx, fill(w.b), w.blk*BlockSize); err != nil {
			t.Fatal(err)
		}
	}
	if err := m1.durableFlush(ctx, DurabilityPeer); err != nil {
		t.Fatal(err)
	}
	acked := deviceImage(t, m1)
	// Written, never fsynced: block 5. A host loss may lose it.
	if err := m1.writeAt(ctx, fill('E'), 5*BlockSize); err != nil {
		t.Fatal(err)
	}

	// The host is lost. Generation 2 opens at head on another host.
	spec := MountSpec{VolMount: VolMount{MountID: m1.st.MountID, VolumeID: m1.st.VolumeID, OrgID: m1.st.OrgID,
		Generation: m1.st.Generation + 1, Commit: head, BaseCommitID: head.CommitID,
		Policy: Policy{Durability: DurabilityPeer},
		Replay: &FlushReplay{MountID: m1.st.MountID, Generation: m1.st.Generation}},
		SandboxID: "sbx2", JailDir: t.TempDir()}
	m2, err := d.create(ctx, d.mountDir(spec.MountID, spec.Generation), spec)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(m2.closeFiles)
	if got := deviceImage(t, m2); !bytes.Equal(got, acked) {
		for blk := int64(0); blk < size/BlockSize; blk++ {
			o := blk * BlockSize
			if !bytes.Equal(got[o:o+4096], acked[o:o+4096]) {
				t.Errorf("block %d: generation 2 has %q..., generation 1 acknowledged %q...", blk, got[o:o+1], acked[o:o+1])
			}
		}
		t.Fatal("generation 2 does not hold exactly what generation 1 acknowledged")
	}

	// The replayed blocks are in generation 2's own chain before the guest boots.
	seqs, _ := cs.ListFlushLinks(ctx, m2.org(), m2.st.VolumeID, m2.st.MountID, m2.st.Generation)
	if len(seqs) != 1 {
		t.Fatalf("generation 2's chain: %v, want one flush", seqs)
	}
	// Generation 1 is fenced: its next flush is refused.
	if err := m1.durableFlush(ctx, DurabilityPeer); err == nil {
		t.Fatal("generation 1 acknowledged a flush after the replay sealed it")
	}
}

// After a clean stop (everything committed), a replay lays nothing over head.
func TestReplayAfterCleanStopChangesNothing(t *testing.T) {
	const size = 4 * BlockSize
	m1, _, _ := newFastMount(t, size, false)
	d, ctx := m1.d, context.Background()
	d.cfg.Store = chainBlockStore{BlockStore: d.cfg.Store, chain: volimg.NewMemStore()}
	m1.st.Policy.Durability = DurabilityPeer
	if err := m1.writeAt(ctx, fill('A'), 0); err != nil {
		t.Fatal(err)
	}
	if err := m1.durableFlush(ctx, DurabilityPeer); err != nil {
		t.Fatal(err)
	}
	if _, err := m1.commitEpoch(ctx, takeEpoch(t, m1)); err != nil {
		t.Fatal(err)
	}
	head := m1.BaseRef()
	m1.baseWG.Wait()
	want := deviceImage(t, m1)
	spec := MountSpec{VolMount: VolMount{MountID: m1.st.MountID, VolumeID: m1.st.VolumeID, OrgID: m1.st.OrgID,
		Generation: 2, Commit: head, BaseCommitID: head.CommitID, Policy: Policy{Durability: DurabilityPeer},
		Replay: &FlushReplay{MountID: m1.st.MountID, Generation: 1}}, SandboxID: "sbx2", JailDir: t.TempDir()}
	m2, err := d.create(ctx, d.mountDir(spec.MountID, 2), spec)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(m2.closeFiles)
	if got := deviceImage(t, m2); !bytes.Equal(got, want) {
		t.Fatal("a replay after a clean stop changed the device")
	}
	if a := m2.ls.Load().active; a != nil && len(a.bm.dirtyBlocks()) != 0 {
		t.Fatalf("a replay after a clean stop wrote %d blocks", len(a.bm.dirtyBlocks()))
	}
}

func TestReplayBaseEpoch(t *testing.T) {
	mfs := []*FlushManifest{
		{Seq: 1, Epoch: 1, BaseCommitID: "vc_open"},
		{Seq: 2, Epoch: 2, Epochs: map[int]string{1: "vc_e1"}},
		{Seq: 3, Epoch: 3, Epochs: map[int]string{1: "vc_e1", 2: "vc_e2"}},
	}
	for _, c := range []struct {
		head string
		want int
		ok   bool
	}{{"vc_open", 0, true}, {"vc_e1", 1, true}, {"vc_e2", 2, true}, {"vc_restored", 0, false}} {
		if got, ok := replayBaseEpoch(mfs, c.head); got != c.want || ok != c.ok {
			t.Errorf("head %s: %d %v, want %d %v", c.head, got, ok, c.want, c.ok)
		}
	}
	if e, ok := replayBaseEpoch(nil, "anything"); e != 0 || !ok {
		t.Error("no manifests must replay nothing over any head")
	}
}
