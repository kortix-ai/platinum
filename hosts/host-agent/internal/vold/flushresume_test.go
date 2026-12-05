//go:build linux

package vold

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/regionalcache"
)

// takeOver is a Mount of m's generation over the same overlays with no
// flush state, as a daemon restart, a host-agent roll or a reopen makes.
func takeOver(m *Mount) *Mount {
	n := m.d.newMount(m.dir)
	n.st = m.st
	n.ls.Store(m.ls.Load())
	return n
}

func writeBlock(t *testing.T, m *Mount, blk int64, b byte) {
	t.Helper()
	if err := m.writeAt(context.Background(), bytes.Repeat([]byte{b}, UnitSize), blk*BlockSize); err != nil {
		t.Fatal(err)
	}
	m.markFlushDirty(blk, blk)
}

// A Mount that takes a generation over on this host continues its flush
// chain: from the head file, or from the chain's newest link when the head
// file missed it. Its flushes are acknowledged, and the chain still rebuilds
// the device.
func TestFlushChainResumesAfterRestart(t *testing.T) {
	const size = 8 * BlockSize
	m, l2, _ := newDurMount(t, size, DurabilityPeer)
	ctx := context.Background()
	for i := int64(0); i < 3; i++ {
		writeBlock(t, m, i, byte('a'+i))
		if err := m.durableFlush(ctx, DurabilityPeer); err != nil {
			t.Fatalf("flush %d: %v", i, err)
		}
	}

	m2 := takeOver(m)
	writeBlock(t, m2, 4, 'r')
	if err := m2.durableFlush(ctx, DurabilityPeer); err != nil {
		t.Fatalf("the first flush after a restart: %v", err)
	}
	if h := headOf(t, m2); h.Seq != 4 {
		t.Fatalf("head seq %d after the restart, want 4", h.Seq)
	}
	if got := rebuilt(t, m2, l2, EmptyImage(size), 0, true); !bytes.Equal(got, deviceImage(t, m2)) {
		t.Fatal("the resumed chain does not rebuild the device")
	}

	// The link of the newest flush landed, its head file did not.
	if err := os.Remove(m.d.flushHeadPath(m.st.MountID, m.st.Generation)); err != nil {
		t.Fatal(err)
	}
	m3 := takeOver(m2)
	writeBlock(t, m3, 5, 's')
	if err := m3.durableFlush(ctx, DurabilityPeer); err != nil {
		t.Fatalf("flush after a restart without a head file: %v", err)
	}
	if h := headOf(t, m3); h.Seq != 5 {
		t.Fatalf("head seq %d, want 5", h.Seq)
	}
	if got := rebuilt(t, m3, l2, EmptyImage(size), 0, true); !bytes.Equal(got, deviceImage(t, m3)) {
		t.Fatal("the chain resumed from its link does not rebuild the device")
	}

	// A chain sealed by a replay elsewhere still refuses the resumed Mount.
	cs := m.d.cfg.Store.(chainedStore)
	if _, err := SealFlushChain(ctx, cs, m.org(), m.st.VolumeID, m.st.MountID, m.st.Generation, "host_new/g2"); err != nil {
		t.Fatal(err)
	}
	m4 := takeOver(m3)
	writeBlock(t, m4, 6, 't')
	if err := m4.durableFlush(ctx, DurabilityPeer); err == nil {
		t.Fatal("a resumed Mount acknowledged a flush on a sealed chain")
	}
}

// A replay over a commit reads only the manifests of newer epochs: the ones
// the commit holds may be gone from the L2.
func TestFlushReplaySkipsCommittedManifests(t *testing.T) {
	const size = 8 * BlockSize
	m, l2, _ := newDurMount(t, size, DurabilityPeer)
	ctx, org := context.Background(), m.org()
	var early []string
	for i := int64(0); i < 2; i++ {
		writeBlock(t, m, i, byte('a'+i))
		if err := m.durableFlush(ctx, DurabilityPeer); err != nil {
			t.Fatal(err)
		}
		early = append(early, headOf(t, m).Head)
	}
	if _, err := m.switchEpoch(false); err != nil {
		t.Fatal(err)
	}
	writeBlock(t, m, 2, 'c')
	if err := m.durableFlush(ctx, DurabilityPeer); err != nil {
		t.Fatal(err)
	}
	baseEpoch := committedEpoch(t, m)
	base := m.ls.Load().base
	writeBlock(t, m, 0, 'd')
	if err := m.durableFlush(ctx, DurabilityPeer); err != nil {
		t.Fatal(err)
	}

	// The L2 evicts the manifests of the committed epoch.
	l2.mu.Lock()
	for _, sha := range early {
		delete(l2.m, regionalcache.VolKey(org, sha))
	}
	l2.mu.Unlock()
	get := func(sha string) ([]byte, error) {
		if b, err := m.d.l2.getObject(ctx, org, sha); err == nil {
			return b, nil
		}
		return m.d.cfg.Store.Get(ctx, org, sha)
	}
	cs := m.d.cfg.Store.(chainedStore)
	if _, err := ReplayFlushChain(ctx, cs, get, org, m.st.VolumeID, m.st.MountID, m.st.Generation, "host_new/g2"); err == nil {
		t.Fatal("the whole chain loaded without its evicted manifests")
	}
	mfs, err := replayFlushChain(ctx, cs, get, org, m.st.VolumeID, m.st.MountID, m.st.Generation, "host_new/g2", baseEpoch)
	if err != nil {
		t.Fatalf("replay over the commit: %v", err)
	}
	if len(mfs) != 2 || mfs[0].Seq != 3 || mfs[0].PrevEpoch != baseEpoch {
		t.Fatalf("replay over epoch %d read %d manifests (first %+v)", baseEpoch, len(mfs), mfs[0])
	}
	img, err := RebuildFromFlushes(base, baseEpoch, mfs)
	if err != nil {
		t.Fatal(err)
	}
	got := make([]byte, size)
	for blk, sha := range img.Range(0, img.NBlocks()) {
		if sha.IsZero() {
			continue
		}
		raw, err := get(sha.String())
		if err != nil {
			t.Fatalf("block %d: %v", blk, err)
		}
		copy(got[int64(blk)*BlockSize:], raw)
	}
	if !bytes.Equal(got, deviceImage(t, m)) {
		t.Fatal("the replay over the commit does not rebuild the device")
	}
	// A last flush of an epoch the commit holds needs no manifest at all.
	if mfs, err := replayFlushChain(ctx, cs, get, org, m.st.VolumeID, m.st.MountID, m.st.Generation, "host_new/g2", baseEpoch+1); err != nil || len(mfs) != 0 {
		t.Fatalf("replay over the newest epoch: %d manifests, %v", len(mfs), err)
	}
}

// keepDue makes every keep record of m due (as if half its pin had passed)
// and runs one keep pass, with no timer. It fails the test with the copy's
// error when a record is left.
func keepDue(t *testing.T, m *Mount) {
	t.Helper()
	f := m.fdur.Load()
	f.keepMu.Lock()
	n := len(f.keep)
	for _, r := range f.keep {
		r.at = time.Now().Add(-time.Duration(flushKeepAfter.Load()))
	}
	f.keepMu.Unlock()
	if n == 0 {
		t.Fatal("no keep records")
	}
	m.keepFlushes(f)
	f.keepMu.Lock()
	left := append([]*flushRecord(nil), f.keep...)
	f.keepMu.Unlock()
	if len(left) > 0 {
		t.Fatalf("%d of %d records left after a keep pass: %v", len(left), n, m.storeFlushRecord(context.Background(), left[0]))
	}
}

// slowKeep keeps every keep timer of the test from firing: the test runs
// the passes itself.
func slowKeep(t *testing.T) {
	old := flushKeepAfter.Load()
	flushKeepAfter.Store(int64(time.Hour))
	t.Cleanup(func() { flushKeepAfter.Store(old) })
}

// A flush the L2 alone took is copied to the store before its pin runs out,
// so the chain rebuilds the device once the L2 has dropped everything.
func TestFlushKeptInStoreBeforePinRunsOut(t *testing.T) {
	slowKeep(t)
	const size = 8 * BlockSize
	m, l2, st := newDurMount(t, size, DurabilityPeer)
	ctx, org := context.Background(), m.org()
	for i := int64(0); i < 3; i++ {
		writeBlock(t, m, i, byte('k'+i))
		if err := m.durableFlush(ctx, DurabilityPeer); err != nil {
			t.Fatal(err)
		}
	}
	if st.count() != 0 {
		t.Fatalf("%d objects in the store with the L2 up", st.count())
	}
	keepDue(t, m)
	if _, err := st.Get(ctx, org, headOf(t, m).Head); err != nil {
		t.Fatalf("the head manifest is not in the store: %v", err)
	}
	l2.mu.Lock()
	clear(l2.m)
	l2.mu.Unlock()
	if got := rebuilt(t, m, l2, EmptyImage(size), 0, false); !bytes.Equal(got, deviceImage(t, m)) {
		t.Fatal("the store's copy does not rebuild the device")
	}
}

// A head file one flush behind (the crash fell between a flush's link and
// its head file), on a chain a replay elsewhere sealed and then pruned down
// to its seal: the resume must not probe into the pruned gap, recreate the
// lost link and acknowledge a flush on a generation another host took over.
func TestFlushChainResumeOnAPrunedSealedChain(t *testing.T) {
	const size = 8 * BlockSize
	m, _, _ := newDurMount(t, size, DurabilityPeer)
	ctx, org := context.Background(), m.org()
	headPath := m.d.flushHeadPath(m.st.MountID, m.st.Generation)
	var behind []byte
	for i := int64(0); i < 3; i++ {
		writeBlock(t, m, i, byte('a'+i))
		if err := m.durableFlush(ctx, DurabilityPeer); err != nil {
			t.Fatal(err)
		}
		if i == 1 {
			b, err := os.ReadFile(headPath)
			if err != nil {
				t.Fatal(err)
			}
			behind = b
		}
	}
	if err := os.WriteFile(headPath, behind, 0o600); err != nil {
		t.Fatal(err)
	}
	cs := m.d.cfg.Store.(chainedStore)
	vol, mnt, gen := m.st.VolumeID, m.st.MountID, m.st.Generation
	_, seal, err := sealFlushChain(ctx, cs, org, vol, mnt, gen, "host_new/g2")
	if err != nil || seal != 4 {
		t.Fatalf("seal at %d: %v", seal, err)
	}
	if err := cs.PruneFlushChain(ctx, org, vol, mnt, gen, seal); err != nil {
		t.Fatal(err)
	}

	m2 := takeOver(m)
	writeBlock(t, m2, 5, 'z')
	if err := m2.durableFlush(ctx, DurabilityPeer); !errors.Is(err, errFlushSealed) {
		t.Fatalf("flush on a pruned sealed chain: %v, want errFlushSealed", err)
	}
	if err := m2.durableFlush(ctx, DurabilityPeer); err == nil {
		t.Fatal("a later flush on the sealed chain was acknowledged")
	}
	if seqs, _ := cs.ListFlushLinks(ctx, org, vol, mnt, gen); len(seqs) != 1 || seqs[0] != 4 {
		t.Fatalf("chain links %v, want only the seal [4]", seqs)
	}
}

// countingChain is a chainedStore that counts its chain listings and link
// reads, and can fail the reads.
type countingChain struct {
	chainedStore
	lists, gets atomic.Int64
	failGets    atomic.Bool
}

func (c *countingChain) ListFlushLinks(ctx context.Context, org, vol, mount string, gen int) ([]int64, error) {
	c.lists.Add(1)
	return c.chainedStore.ListFlushLinks(ctx, org, vol, mount, gen)
}

func (c *countingChain) GetFlushLink(ctx context.Context, org, vol, mount string, gen int, seq int64) ([]byte, error) {
	c.gets.Add(1)
	if c.failGets.Load() {
		return nil, errors.New("store down")
	}
	return c.chainedStore.GetFlushLink(ctx, org, vol, mount, gen, seq)
}

// A resume with a head file never lists the chain (a busy generation's has
// a link per flush): it reads the links after the head, one GET each. A
// resume that fails is not tried again by every fsync at once.
func TestFlushChainResumeReadsForwardFromTheHead(t *testing.T) {
	const size = 8 * BlockSize
	m, l2, _ := newDurMount(t, size, DurabilityPeer)
	cc := &countingChain{chainedStore: m.d.cfg.Store.(chainedStore)}
	m.d.cfg.Store = cc
	ctx := context.Background()
	for i := int64(0); i < 50; i++ {
		writeBlock(t, m, i%8, byte(i))
		if err := m.durableFlush(ctx, DurabilityPeer); err != nil {
			t.Fatal(err)
		}
	}

	m2 := takeOver(m)
	cc.lists.Store(0)
	cc.gets.Store(0)
	cc.failGets.Store(true)
	writeBlock(t, m2, 1, 'x')
	if err := m2.durableFlush(ctx, DurabilityPeer); err == nil {
		t.Fatal("a flush whose resume failed was acknowledged")
	}
	gets := cc.gets.Load()
	if err := m2.durableFlush(ctx, DurabilityPeer); err == nil || cc.gets.Load() != gets {
		t.Fatalf("a second flush right after a failed resume: %v, %d reads (was %d)", err, cc.gets.Load(), gets)
	}
	cc.failGets.Store(false)
	f := m2.fdur.Load()
	f.mu.Lock()
	f.resumeAt = time.Time{}
	f.mu.Unlock()
	if err := m2.durableFlush(ctx, DurabilityPeer); err != nil {
		t.Fatalf("flush once the store is back: %v", err)
	}
	if n := cc.lists.Load(); n != 0 {
		t.Fatalf("the resume listed the chain %d times", n)
	}
	if h := headOf(t, m2); h.Seq != 51 {
		t.Fatalf("head seq %d, want 51", h.Seq)
	}
	if got := rebuilt(t, m2, l2, EmptyImage(size), 0, true); !bytes.Equal(got, deviceImage(t, m2)) {
		t.Fatal("the resumed chain does not rebuild the device")
	}
}

// After a restart with commits stalled and a guest that never fsyncs again,
// the recovered Mount still copies the previous process's L2-only flushes,
// blocks included, to the store before their pins run out.
func TestFlushRecoveredIdleMountKeepsItsFlushes(t *testing.T) {
	slowKeep(t)
	const size = 8 * BlockSize
	m, l2, st := newDurMount(t, size, DurabilityPeer)
	ctx, org := context.Background(), m.org()
	for i := int64(0); i < 3; i++ {
		writeBlock(t, m, i, byte('p'+i))
		if err := m.durableFlush(ctx, DurabilityPeer); err != nil {
			t.Fatal(err)
		}
	}
	if st.count() != 0 {
		t.Fatalf("%d objects in the store with the L2 up", st.count())
	}

	// The restart: the old process's records are gone with it.
	m2 := takeOver(m)
	m2.resumeFlushChainSoon()
	// Resume and recall run in the background without timers; wait for them.
	deadline := time.Now().Add(time.Minute)
	for {
		f := m2.fdur.Load()
		f.mu.Lock()
		resumed := f.resumed
		f.mu.Unlock()
		f.keepMu.Lock()
		n := len(f.keep)
		f.keepMu.Unlock()
		if resumed && n == 3 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("the recovered Mount did not recall its chain (resumed %v, %d records)", resumed, n)
		}
		time.Sleep(5 * time.Millisecond)
	}
	keepDue(t, m2)
	if _, err := st.Get(ctx, org, headOf(t, m).Head); err != nil {
		t.Fatalf("the head manifest is not in the store: %v", err)
	}
	l2.mu.Lock()
	clear(l2.m)
	l2.mu.Unlock()
	if got := rebuilt(t, m2, l2, EmptyImage(size), 0, false); !bytes.Equal(got, deviceImage(t, m2)) {
		t.Fatal("the store's copy does not rebuild the device")
	}
}

// A copy that fails past the record's pin (the store down, not the L2
// object lost) keeps the record, and the next pass stores it.
func TestFlushKeepRetriesPastThePin(t *testing.T) {
	slowKeep(t)
	m, _, st := newDurMount(t, 8*BlockSize, DurabilityPeer)
	ctx, org := context.Background(), m.org()
	writeBlock(t, m, 0, 'q')
	if err := m.durableFlush(ctx, DurabilityPeer); err != nil {
		t.Fatal(err)
	}
	f := m.fdur.Load()
	records := func() int {
		f.keepMu.Lock()
		defer f.keepMu.Unlock()
		return len(f.keep)
	}
	f.keepMu.Lock()
	for _, r := range f.keep {
		r.at = time.Now().Add(-fastAckPinFor - time.Minute)
	}
	f.keepMu.Unlock()
	st.fail.Store(true)
	m.keepFlushes(f)
	if n := records(); n != 1 {
		t.Fatalf("%d records after a failed copy past the pin, want 1 kept for retry", n)
	}
	st.fail.Store(false)
	m.keepFlushes(f)
	if n := records(); n != 0 {
		t.Fatalf("%d records left once the store is back", n)
	}
	if _, err := st.Get(ctx, org, headOf(t, m).Head); err != nil {
		t.Fatalf("the head manifest is not in the store: %v", err)
	}
}

// A recall that cannot read a manifest of the chain for a while goes on
// from it once it can: every manifest above the newest commit is recorded.
func TestFlushRecallRetriesAnUnreadableManifest(t *testing.T) {
	slowKeep(t)
	old := flushRecallRetry
	flushRecallRetry = 10 * time.Millisecond
	t.Cleanup(func() { flushRecallRetry = old })
	m, l2, _ := newDurMount(t, 8*BlockSize, DurabilityPeer)
	ctx, org := context.Background(), m.org()
	for i := int64(0); i < 3; i++ {
		writeBlock(t, m, i, byte('r'+i))
		if err := m.durableFlush(ctx, DurabilityPeer); err != nil {
			t.Fatal(err)
		}
	}
	// the middle manifest is unreadable (in neither the L2 nor the store)
	raw, err := l2.get(org, headOf(t, m).Head)
	if err != nil {
		t.Fatal(err)
	}
	var top FlushManifest
	if err := json.Unmarshal(raw, &top); err != nil || top.Prev == "" {
		t.Fatalf("head manifest: %v (prev %q)", err, top.Prev)
	}
	key := regionalcache.VolKey(org, top.Prev)
	l2.mu.Lock()
	mid := l2.m[key]
	delete(l2.m, key)
	l2.mu.Unlock()

	m2 := takeOver(m)
	m2.resumeFlushChainSoon()
	records := func() int {
		f := m2.fdur.Load()
		f.keepMu.Lock()
		defer f.keepMu.Unlock()
		return len(f.keep)
	}
	deadline := time.Now().Add(time.Minute)
	for records() != 1 {
		if time.Now().After(deadline) {
			t.Fatalf("%d records before the unreadable manifest, want 1", records())
		}
		time.Sleep(5 * time.Millisecond)
	}
	l2.mu.Lock()
	l2.m[key] = mid
	l2.mu.Unlock()
	for records() != 3 {
		if time.Now().After(deadline) {
			t.Fatalf("%d records once the manifest is readable again, want 3", records())
		}
		time.Sleep(5 * time.Millisecond)
	}
}
