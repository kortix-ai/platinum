//go:build linux

package vold

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold/ublk"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// chainedStore is the test store plus a flush chain, as S3Store has both.
type chainedStore struct {
	*flushingStore
	chain *volimg.MemStore
}

func (c chainedStore) PutFlushLink(ctx context.Context, org, vol, mount string, gen int, seq int64, b []byte) error {
	return c.chain.PutFlushLink(ctx, org, vol, mount, gen, seq, b)
}
func (c chainedStore) ListFlushLinks(ctx context.Context, org, vol, mount string, gen int) ([]int64, error) {
	return c.chain.ListFlushLinks(ctx, org, vol, mount, gen)
}
func (c chainedStore) GetFlushLink(ctx context.Context, org, vol, mount string, gen int, seq int64) ([]byte, error) {
	return c.chain.GetFlushLink(ctx, org, vol, mount, gen, seq)
}
func (c chainedStore) PutFlushCommit(ctx context.Context, org, vol, mount string, gen int, id string, b []byte) error {
	return c.chain.PutFlushCommit(ctx, org, vol, mount, gen, id, b)
}
func (c chainedStore) GetFlushCommit(ctx context.Context, org, vol, mount string, gen int, id string) ([]byte, error) {
	return c.chain.GetFlushCommit(ctx, org, vol, mount, gen, id)
}
func (c chainedStore) DeleteFlushChain(ctx context.Context, org, vol, mount string, gen int) error {
	return c.chain.DeleteFlushChain(ctx, org, vol, mount, gen)
}

func writeAndFlush(t *testing.T, q *fakeQueue, off int64, b byte) int32 {
	t.Helper()
	p := make([]byte, 4096)
	for i := range p {
		p[i] = b
	}
	if v := <-q.submit(ublk.OpWrite, 0, off, p, len(p)); v < 0 {
		t.Fatalf("write at %d: %d", off, v)
	}
	return q.flush()
}

// Every `peer` flush leaves a link in the store; a replay seals the chain,
// gets the same manifests the host would have rebuilt from, and the old
// host's next flush then fails (EIO), so it never acknowledges an fsync the
// replay did not see.
func TestFlushChainReplaySealsTheOldWriter(t *testing.T) {
	const size = 8 * BlockSize
	m, l2, st := newDurMount(t, size, DurabilityPeer)
	cs := chainedStore{flushingStore: st, chain: volimg.NewMemStore()}
	m.d.cfg.Store = cs
	q := newFakeQueue(m)
	defer q.wait()
	ctx, org := context.Background(), m.org()

	for i := 0; i < 3; i++ {
		if rc := writeAndFlush(t, q, int64(i)*BlockSize, byte('a'+i)); rc != 0 {
			t.Fatalf("flush %d: %d", i, rc)
		}
	}
	seqs, _ := cs.ListFlushLinks(ctx, org, m.st.VolumeID, m.st.MountID, m.st.Generation)
	if len(seqs) != 3 || seqs[0] != 1 || seqs[2] != 3 {
		t.Fatalf("chain links %v, want [1 2 3]", seqs)
	}
	localHead := headOf(t, m)

	get := func(sha string) ([]byte, error) {
		if b, err := l2.get(org, sha); err == nil {
			return b, nil
		}
		return st.Get(ctx, org, sha)
	}
	mfs, err := ReplayFlushChain(ctx, cs, get, org, m.st.VolumeID, m.st.MountID, m.st.Generation, "host_new/g2")
	if err != nil {
		t.Fatal(err)
	}
	if len(mfs) != 3 || mfs[2].Seq != localHead.Seq {
		t.Fatalf("replay found %d manifests (last %d), the host's head is seq %d", len(mfs), mfs[len(mfs)-1].Seq, localHead.Seq)
	}
	// The replayed chain rebuilds exactly what the device holds.
	if got, want := rebuilt(t, m, l2, EmptyImage(size), 0, false), deviceImage(t, m); string(got) != string(want) {
		t.Fatal("the replayed chain does not rebuild the device")
	}

	// The old host flushes again after the seal: refused.
	if rc := writeAndFlush(t, q, 4*BlockSize, 'z'); rc == 0 {
		t.Fatal("a flush after the seal was acknowledged")
	}
	seqs, _ = cs.ListFlushLinks(ctx, org, m.st.VolumeID, m.st.MountID, m.st.Generation)
	raw, _ := cs.GetFlushLink(ctx, org, m.st.VolumeID, m.st.MountID, m.st.Generation, seqs[len(seqs)-1])
	var top FlushLink
	_ = json.Unmarshal(raw, &top)
	if len(seqs) != 4 || top.Kind != linkSeal || top.By != "host_new/g2" {
		t.Fatalf("chain after the refused flush: %v, top %+v", seqs, top)
	}

	// Sealing again (a retried replay) returns the same last flush.
	last, err := SealFlushChain(ctx, cs, org, m.st.VolumeID, m.st.MountID, m.st.Generation, "host_new/g2")
	if err != nil || last == nil || last.Seq != 3 || last.Head != localHead.Head {
		t.Fatalf("second seal: %+v %v", last, err)
	}
}

// A generation that never flushed at `peer` replays to nothing, and is
// sealed all the same: its first flush afterwards is refused.
func TestFlushChainSealOfAnEmptyChain(t *testing.T) {
	const size = 4 * BlockSize
	m, _, st := newDurMount(t, size, DurabilityPeer)
	cs := chainedStore{flushingStore: st, chain: volimg.NewMemStore()}
	m.d.cfg.Store = cs
	q := newFakeQueue(m)
	defer q.wait()
	mfs, err := ReplayFlushChain(context.Background(), cs, func(sha string) ([]byte, error) { return st.Get(context.Background(), m.org(), sha) }, m.org(), m.st.VolumeID, m.st.MountID, m.st.Generation, "host_new/g2")
	if err != nil || len(mfs) != 0 {
		t.Fatalf("replay of an empty chain: %d manifests, %v", len(mfs), err)
	}
	if rc := writeAndFlush(t, q, 0, 'x'); rc == 0 {
		t.Fatal("the first flush of a sealed generation was acknowledged")
	}
}

// A store without chains (an older store, the L2-only test setups) keeps
// today's behaviour: the flush is acknowledged with only the local head.
func TestFlushWithoutChainStoreUnchanged(t *testing.T) {
	m, _, st := newDurMount(t, 4*BlockSize, DurabilityPeer)
	m.d.cfg.Store = st
	q := newFakeQueue(m)
	defer q.wait()
	if rc := writeAndFlush(t, q, 0, 'x'); rc != 0 {
		t.Fatalf("flush %d", rc)
	}
}

// A flush whose link is published but whose local head file cannot be
// written fails, and the mount's next flush still succeeds: it goes on at
// the next seq instead of colliding with its own earlier link.
func TestFlushAfterAFailedLocalHeadWrite(t *testing.T) {
	m, _, st := newDurMount(t, 8*BlockSize, DurabilityPeer)
	cs := chainedStore{flushingStore: st, chain: volimg.NewMemStore()}
	m.d.cfg.Store = cs
	q := newFakeQueue(m)
	defer q.wait()
	if rc := writeAndFlush(t, q, 0, 'a'); rc != 0 {
		t.Fatalf("flush 1: %d", rc)
	}
	// the head path is a non-empty dir: the head file write fails
	p := m.d.flushHeadPath(m.st.MountID, m.st.Generation)
	if err := os.Remove(p); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(p, "x"), 0o700); err != nil {
		t.Fatal(err)
	}
	if rc := writeAndFlush(t, q, BlockSize, 'b'); rc == 0 {
		t.Fatal("flush 2 was acknowledged though its head file was not written")
	}
	if err := os.RemoveAll(p); err != nil {
		t.Fatal(err)
	}
	if rc := writeAndFlush(t, q, 2*BlockSize, 'c'); rc != 0 {
		t.Fatalf("flush 3 after the local write recovered: %d", rc)
	}
	seqs, _ := cs.ListFlushLinks(context.Background(), m.org(), m.st.VolumeID, m.st.MountID, m.st.Generation)
	if len(seqs) != 3 || seqs[2] != 3 {
		t.Fatalf("chain links %v, want [1 2 3]", seqs)
	}
	if h := headOf(t, m); h.Seq != 3 {
		t.Fatalf("local head at seq %d, want 3", h.Seq)
	}
}

func (c chainedStore) PruneFlushChain(ctx context.Context, org, vol, mount string, gen int, keep int64) error {
	return c.chain.PruneFlushChain(ctx, org, vol, mount, gen, keep)
}
