//go:build linux

package vold

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"testing"
	"time"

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
	if !m2.ls.Load().active.unsure.Load() {
		t.Fatal("the replayed epoch may report what it stored (settle.go)")
	}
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

// replaySpec opens generation gen of m's mount at head on another host, with
// a replay walking from generation from down to floor.
func replaySpec(t *testing.T, m *Mount, head CommitRef, gen, from, floor int) MountSpec {
	t.Helper()
	return MountSpec{VolMount: VolMount{MountID: m.st.MountID, VolumeID: m.st.VolumeID, OrgID: m.st.OrgID,
		Generation: gen, Commit: head, BaseCommitID: head.CommitID, Policy: Policy{Durability: DurabilityPeer},
		Replay: &FlushReplay{MountID: m.st.MountID, Generation: from, Floor: floor}},
		SandboxID: fmt.Sprintf("sbx%d", gen), JailDir: t.TempDir()}
}

func sameImage(t *testing.T, what string, got, want []byte) {
	t.Helper()
	if bytes.Equal(got, want) {
		return
	}
	for o := 0; o+4096 <= len(want) && o+4096 <= len(got); o += 4096 {
		if !bytes.Equal(got[o:o+4096], want[o:o+4096]) {
			t.Errorf("%s: block %d has %q..., want %q...", what, o/4096, got[o:o+1], want[o:o+1])
		}
	}
	t.Fatalf("%s: the device is not what was acknowledged", what)
}

// The case the guarantee must hold in: generation 1 acknowledges fsyncs past
// its last commit and its host is lost; the first start (generation 2) fails
// before any host opens it; the second start (generation 3) walks to
// generation 1 and seals both, then crashes before its own durable flush;
// the third start (generation 4) still keeps every acknowledged fsync,
// although generations 2 and 3 now hold only seals.
func TestReplayAfterHostLossAndFailedStartsKeepsEveryAckedFlush(t *testing.T) {
	const size = 8 * BlockSize
	m1, _, _ := newFastMount(t, size, false)
	d, ctx := m1.d, context.Background()
	cs := chainBlockStore{BlockStore: d.cfg.Store, chain: volimg.NewMemStore()}
	d.cfg.Store = cs
	m1.st.Policy.Durability = DurabilityPeer
	if err := m1.writeAt(ctx, fill('A'), 0); err != nil {
		t.Fatal(err)
	}
	if _, err := m1.commitEpoch(ctx, takeEpoch(t, m1)); err != nil {
		t.Fatal(err)
	}
	head := m1.BaseRef()
	m1.baseWG.Wait()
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
	g1 := m1.st.Generation

	// Generation g1+1: the failed first start, never opened anywhere.
	// Generation g1+2: its replay's walk seals g1+1 and g1, then it crashes.
	r := &FlushReplay{MountID: m1.st.MountID, Generation: g1 + 1, Floor: g1}
	if gen, found, _, err := replaySource(ctx, cs, m1.org(), m1.st.VolumeID, r, "crashed"); err != nil || !found || gen != g1 {
		t.Fatalf("the crashed start's walk: g%d found=%v err=%v, want g%d", gen, found, err, g1)
	}

	// Generation g1+3 replays from g1+2 down to g1.
	spec := replaySpec(t, m1, head, g1+3, g1+2, g1)
	m4, err := d.create(ctx, d.mountDir(spec.MountID, spec.Generation), spec)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(m4.closeFiles)
	sameImage(t, "after a host loss and two failed starts", deviceImage(t, m4), acked)
	seqs, _ := cs.ListFlushLinks(ctx, m4.org(), m4.st.VolumeID, m4.st.MountID, m4.st.Generation)
	if len(seqs) != 1 {
		t.Fatalf("the new generation's chain: %v, want one flush before the guest boots", seqs)
	}
	// Every generation walked past is sealed: a late open of one acknowledges nothing.
	for g := g1 + 1; g <= g1+2; g++ {
		if err := cs.PutFlushLink(ctx, m1.org(), m1.st.VolumeID, m1.st.MountID, g, 1, []byte(`{}`)); !errors.Is(err, volimg.ErrFlushLinkExists) {
			t.Fatalf("generation %d is not sealed: a late flush link was accepted (%v)", g, err)
		}
	}
	// The lost host writes once more and fsyncs: the flush must be refused.
	// (A flush with nothing dirty never reaches the chain.)
	if err := m1.writeAt(ctx, fill('X'), 6*BlockSize); err != nil {
		t.Fatal(err)
	}
	if err := m1.durableFlush(ctx, DurabilityPeer); err == nil {
		t.Fatal("the lost generation acknowledged a flush after the replay sealed it")
	}

	// The chains do not pile up: once a commit of generation g1+3 is head,
	// every chain walked past is down to its seal, which still refuses its
	// writer. An empty chain keeps its seal too: the generation may be open
	// on a lost host that simply never flushed, and its first flush must
	// still fail.
	if want := []sealedChain{{Gen: g1 + 2, Keep: 1}, {Gen: g1 + 1, Keep: 1}}; len(m4.st.SealedChains) != 3 || m4.st.SealedChains[0] != want[0] || m4.st.SealedChains[1] != want[1] || m4.st.SealedChains[2].Gen != g1 {
		t.Fatalf("recorded sealed chains: %+v", m4.st.SealedChains)
	}
	keep := m4.st.SealedChains[2].Keep
	if _, err := m4.commitEpoch(ctx, takeEpoch(t, m4)); err != nil {
		t.Fatal(err)
	}
	m4.baseWG.Wait()
	deadline := time.Now().Add(10 * time.Second)
	for {
		m4.stMu.Lock()
		left := len(m4.st.SealedChains)
		m4.stMu.Unlock()
		if left == 0 && !m4.pruning.Load() {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("the sealed chains were not pruned after a head commit (%d left)", left)
		}
		time.Sleep(10 * time.Millisecond)
	}
	for g := g1 + 1; g <= g1+2; g++ {
		if seqs, _ := cs.ListFlushLinks(ctx, m1.org(), m1.st.VolumeID, m1.st.MountID, g); len(seqs) != 1 || seqs[0] != 1 {
			t.Fatalf("generation %d after the prune: links %v, want only its seal 1", g, seqs)
		}
		if err := cs.PutFlushLink(ctx, m1.org(), m1.st.VolumeID, m1.st.MountID, g, 1, []byte(`{}`)); !errors.Is(err, volimg.ErrFlushLinkExists) {
			t.Fatalf("generation %d lost its seal to the prune: a late flush link was accepted (%v)", g, err)
		}
	}
	if seqs, _ := cs.ListFlushLinks(ctx, m1.org(), m1.st.VolumeID, m1.st.MountID, g1); len(seqs) != 1 || seqs[0] != keep {
		t.Fatalf("generation %d after the prune: links %v, want only its seal %d", g1, seqs, keep)
	}
	if _, err := cs.GetFlushCommit(ctx, m1.org(), m1.st.VolumeID, m1.st.MountID, g1, head.CommitID); !errors.Is(err, volimg.ErrNotFound) {
		t.Fatalf("generation %d's commit marker survived the prune: %v", g1, err)
	}
	if err := m1.writeAt(ctx, fill('Y'), 7*BlockSize); err != nil {
		t.Fatal(err)
	}
	if err := m1.durableFlush(ctx, DurabilityPeer); err == nil {
		t.Fatal("the lost generation acknowledged a flush after the prune")
	}
}

// A chain a later generation already took over and committed is never laid
// over the head again, even when the walk reaches it: generation 2 replays
// generation 1, writes and commits, and stops cleanly (its chain retired);
// generation 3 never opens; generation 4 walks past both to generation 1 and
// lays nothing.
func TestReplayWalkNeverReappliesACommittedChain(t *testing.T) {
	const size = 8 * BlockSize
	m1, _, _ := newFastMount(t, size, false)
	d, ctx := m1.d, context.Background()
	cs := chainBlockStore{BlockStore: d.cfg.Store, chain: volimg.NewMemStore()}
	d.cfg.Store = cs
	m1.st.Policy.Durability = DurabilityPeer
	if err := m1.writeAt(ctx, fill('A'), 0); err != nil {
		t.Fatal(err)
	}
	if _, err := m1.commitEpoch(ctx, takeEpoch(t, m1)); err != nil {
		t.Fatal(err)
	}
	head1 := m1.BaseRef()
	m1.baseWG.Wait()
	if err := m1.writeAt(ctx, fill('B'), 2*BlockSize); err != nil {
		t.Fatal(err)
	}
	if err := m1.durableFlush(ctx, DurabilityPeer); err != nil {
		t.Fatal(err)
	}
	g1 := m1.st.Generation

	spec2 := replaySpec(t, m1, head1, g1+1, g1, g1)
	m2, err := d.create(ctx, d.mountDir(spec2.MountID, spec2.Generation), spec2)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(m2.closeFiles)
	// Generation 2 overwrites the replayed block and commits.
	if err := m2.writeAt(ctx, fill('Z'), 2*BlockSize); err != nil {
		t.Fatal(err)
	}
	if _, err := m2.commitEpoch(ctx, takeEpoch(t, m2)); err != nil {
		t.Fatal(err)
	}
	head2 := m2.BaseRef()
	m2.baseWG.Wait()
	// The head commit set off the prune of the chain generation 2 sealed, in
	// the background; it writes generation 2's state.json, so it must end
	// before the test's directories are removed.
	waitPruned(t, m2)
	want := deviceImage(t, m2)
	if err := cs.DeleteFlushChain(ctx, m2.org(), m2.st.VolumeID, m2.st.MountID, m2.st.Generation); err != nil {
		t.Fatal(err)
	}

	spec4 := replaySpec(t, m1, head2, g1+3, g1+2, g1)
	m4, err := d.create(ctx, d.mountDir(spec4.MountID, spec4.Generation), spec4)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(m4.closeFiles)
	sameImage(t, "after a committed chain was walked to", deviceImage(t, m4), want)
	if a := m4.ls.Load().active; a != nil && len(a.bm.dirtyBlocks()) != 0 {
		t.Fatalf("the replay laid %d blocks of a chain generation 2 had already committed", len(a.bm.dirtyBlocks()))
	}
}

// waitPruned waits for m's background prune of its sealed chains to end.
func waitPruned(t *testing.T, m *Mount) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for m.pruning.Load() {
		if time.Now().After(deadline) {
			t.Fatal("the sealed chains' prune did not end")
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func TestReplaySourceBounds(t *testing.T) {
	ctx := context.Background()
	cs := volimg.NewMemStore()
	flush, _ := json.Marshal(FlushLink{V: 1, Kind: "flush", Seq: 1})
	if err := cs.PutFlushLink(ctx, "o", "v", "m", 1, 1, flush); err != nil {
		t.Fatal(err)
	}
	// Floor 0 looks at the named generation only (a control plane before floors).
	if _, found, _, err := replaySource(ctx, cs, "o", "v", &FlushReplay{MountID: "m", Generation: 3}, "t"); err != nil || found {
		t.Fatalf("floor 0 walked: found=%v err=%v", found, err)
	}
	if g, found, _, err := replaySource(ctx, cs, "o", "v", &FlushReplay{MountID: "m", Generation: 3, Floor: 1}, "t"); err != nil || !found || g != 1 {
		t.Fatalf("walk to floor 1: g%d found=%v err=%v", g, found, err)
	}
	// A chain pruned down to its seal holds nothing: the walk goes on past it.
	seal, _ := json.Marshal(FlushLink{V: 1, Kind: "seal", Seq: 2})
	if err := cs.PutFlushLink(ctx, "o", "v", "m", 5, 2, seal); err != nil {
		t.Fatal(err)
	}
	if g, found, _, err := replaySource(ctx, cs, "o", "v", &FlushReplay{MountID: "m", Generation: 5, Floor: 1}, "t"); err != nil || !found || g != 1 {
		t.Fatalf("walk past a pruned chain: g%d found=%v err=%v, want g1", g, found, err)
	}
	// Never more than replayWalkMax generations.
	if _, found, _, _ := replaySource(ctx, cs, "o", "v", &FlushReplay{MountID: "m", Generation: replayWalkMax + 1, Floor: 1}, "t"); found {
		t.Fatal("the walk went past replayWalkMax")
	}
}

func (c chainBlockStore) PruneFlushChain(ctx context.Context, org, vol, mount string, gen int, keep int64) error {
	return c.chain.PruneFlushChain(ctx, org, vol, mount, gen, keep)
}
