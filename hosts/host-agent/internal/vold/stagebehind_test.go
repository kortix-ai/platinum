//go:build linux

package vold

import (
	"bytes"
	"context"
	"errors"
	"math/rand"
	"path/filepath"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/regionalcache"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// stageRig is a behind rig whose write-behind stages (scanned by the test).
func newStageRig(t *testing.T, size int64) *behindRig {
	t.Helper()
	r := newBehindRig(t, size)
	r.m.d.wb = &writeBehind{d: r.m.d, enabled: true, sem: make(chan struct{}, 4), idle: 0}
	// Staging needs a node with holder pins and extend.
	l2 := newPinL2()
	r.m.d.cfg.L2 = l2
	r.m.d.l2 = newL2Tier(r.m.d.ctx, l2)
	r.l2 = &l2.memL2
	return r
}

// stageIdle runs the write-behind over the mount's idle blocks until it is
// done with them.
func stageIdle(t *testing.T, m *Mount) {
	t.Helper()
	for i := 0; i < 2; i++ { // the first scan sees the blocks, the second takes them
		m.d.wb.scan(m)
		waitWB(t, m)
	}
}

func stagedCount(m *Mount) int {
	m.wb.mu.Lock()
	defer m.wb.mu.Unlock()
	return len(m.wb.pins)
}

// The idle blocks of a format 2 mount are staged on L1 and the L2 and
// nothing reaches the store; the commit takes them as they are (no compose,
// no second pin), acknowledges them behind, and its job stores the recipes.
func TestStagedBlocksAckWithoutComposing(t *testing.T) {
	const size = 48 * BlockSize
	ctx := context.Background()
	r := newStageRig(t, size)
	m := r.m
	rng := rand.New(rand.NewSource(31))
	model := make([]byte, size)
	data := behindTextBytes(rng, 36*BlockSize)
	if err := m.writeAt(ctx, data, 4*BlockSize); err != nil {
		t.Fatal(err)
	}
	copy(model[4*BlockSize:], data)
	r.idx.files = []FileExtents{{Ino: 12, Extents: []FileExtent{{FileOff: 0, ImageOff: 4 * BlockSize, Len: int64(len(data))}}}}
	stageIdle(t, m)
	if n := stagedCount(m); n != 36 || m.d.stagedBytes.Load() != 36*BlockSize {
		t.Fatalf("staged %d (%d bytes), want 36", n, m.d.stagedBytes.Load())
	}
	if m.d.l1.PinnedBytes() != 36*BlockSize || len(r.l2.m) != 36 {
		t.Fatalf("pinned %d bytes, %d on the L2", m.d.l1.PinnedBytes(), len(r.l2.m))
	}
	if r.ms.Puts != 0 {
		t.Fatalf("staging stored %d objects", r.ms.Puts)
	}
	e := takeEpoch(t, m)
	r.ch.hold(e.commitID)
	if _, err := m.commitEpoch(ctx, e); err != nil {
		t.Fatal(err)
	}
	req := r.cp.reqs[0]
	if len(req.PendingBlocks) != 36 || m.d.wb.reused.Load() != 36 {
		t.Fatalf("pending %d, reused %d", len(req.PendingBlocks), m.d.wb.reused.Load())
	}
	// The commit's pins are the staged ones: no block is pinned twice.
	if m.d.l1.PinnedBytes() != 36*BlockSize || stagedCount(m) != 0 || m.d.stagedBytes.Load() != 0 {
		t.Fatalf("after the ack: pinned %d, staged %d (%d bytes)", m.d.l1.PinnedBytes(), stagedCount(m), m.d.stagedBytes.Load())
	}
	m.d.l1.mu.Lock()
	for k, n := range m.d.l1.pinned {
		if n != 1 {
			t.Errorf("%s pinned %d times", k, n)
		}
	}
	m.d.l1.mu.Unlock()
	r.ch.letGo()
	r.waitIdle(t)
	r.waitFlushed(t, e.commitID, 36)
	for _, sha := range req.PendingBlocks {
		if !r.hasRecipe(sha) {
			t.Fatalf("block %s has no recipe", sha)
		}
	}
	if m.d.l1.PinnedBytes() != 0 {
		t.Fatalf("pinned %d after the job", m.d.l1.PinnedBytes())
	}
	behindEvictBase(m)
	got := make([]byte, size)
	if err := m.readAt(ctx, got, 0); err != nil || !bytes.Equal(got, model) {
		t.Fatalf("read back: %v", err)
	}
}

// A staged block the guest writes again before the commit is not taken: the
// commit composes it, pins what it composed, and the stale stage is let go.
// What reads back is the last write, from the store alone.
func TestStagedBlockRewrittenBeforeTheCommit(t *testing.T) {
	const size = 48 * BlockSize
	ctx := context.Background()
	r := newStageRig(t, size)
	m := r.m
	rng := rand.New(rand.NewSource(32))
	model := make([]byte, size)
	data := behindTextBytes(rng, 34*BlockSize)
	if err := m.writeAt(ctx, data, 0); err != nil {
		t.Fatal(err)
	}
	copy(model, data)
	stageIdle(t, m)
	if stagedCount(m) != 34 {
		t.Fatalf("staged %d", stagedCount(m))
	}
	stale := m.wb.recs[5].sha.String()
	again := behindTextBytes(rng, 9000)
	if err := m.writeAt(ctx, again, 5*BlockSize+4096); err != nil {
		t.Fatal(err)
	}
	copy(model[5*BlockSize+4096:], again)
	e := takeEpoch(t, m)
	if _, err := m.commitEpoch(ctx, e); err != nil {
		t.Fatal(err)
	}
	pending := r.cp.reqs[0].PendingBlocks
	if len(pending) != 34 || m.d.wb.reused.Load() != 33 {
		t.Fatalf("pending %d, reused %d", len(pending), m.d.wb.reused.Load())
	}
	for _, p := range pending {
		if p == stale {
			t.Fatal("the commit acknowledged the stale stage of a rewritten block")
		}
	}
	r.waitIdle(t)
	if m.d.l1.PinnedBytes() != 0 || stagedCount(m) != 0 || m.d.stagedBytes.Load() != 0 {
		t.Fatalf("left pinned %d, staged %d", m.d.l1.PinnedBytes(), stagedCount(m))
	}
	behindEvictBase(m)
	got := make([]byte, size)
	if err := m.readAt(ctx, got, 0); err != nil || !bytes.Equal(got, model) {
		t.Fatalf("read back: %v", err)
	}
}

// Staging is bounded by the mount's unsaved bound: past it nothing more is
// staged, and the commit puts the staged blocks behind the ack and stores
// the rest before it.
func TestStagingStopsAtTheBound(t *testing.T) {
	const size = 48 * BlockSize
	ctx := context.Background()
	old := behindMountMax
	behindMountMax = 8 * BlockSize
	t.Cleanup(func() { behindMountMax = old })
	r := newStageRig(t, size)
	m := r.m
	rng := rand.New(rand.NewSource(33))
	model := make([]byte, size)
	data := behindTextBytes(rng, 40*BlockSize)
	if err := m.writeAt(ctx, data, 0); err != nil {
		t.Fatal(err)
	}
	copy(model, data)
	stageIdle(t, m)
	if n := stagedCount(m); n != 8 {
		t.Fatalf("staged %d, the bound is 8", n)
	}
	staged := map[string]bool{}
	for k := range m.wb.pins {
		staged[k] = true
	}
	e := takeEpoch(t, m)
	r.ch.hold(e.commitID)
	if _, err := m.commitEpoch(ctx, e); err != nil {
		t.Fatal(err)
	}
	pending := r.cp.reqs[0].PendingBlocks
	if len(pending) != 8 {
		t.Fatalf("pending %d, want the 8 staged", len(pending))
	}
	for _, p := range pending {
		if !staged[p] {
			t.Fatalf("pending %s was not staged", p)
		}
	}
	held := 0
	for blk := int64(0); blk < 40; blk++ {
		sha := blockAt(t, m.ls.Load().base, int64(blk)).String()
		if staged[sha] {
			continue
		}
		if !r.hasRecipe(sha) {
			t.Fatalf("block %d (not staged) has no recipe at the ack", blk)
		}
		held++
	}
	if held != 32 {
		t.Fatalf("%d blocks stored before the ack", held)
	}
	r.ch.letGo()
	r.waitIdle(t)
	behindEvictBase(m)
	got := make([]byte, size)
	if err := m.readAt(ctx, got, 0); err != nil || !bytes.Equal(got, model) {
		t.Fatalf("read back: %v", err)
	}
}

// Staged blocks no commit takes leave nothing behind: no object in the
// store, and their pins go with the mount. A daemon that dies with blocks
// staged pins nothing at its restart (no marker names them).
func TestStagedNeverCommittedLeavesNothing(t *testing.T) {
	const size = 40 * BlockSize
	ctx := context.Background()
	r := newStageRig(t, size)
	m := r.m
	if err := m.writeAt(ctx, behindTextBytes(rand.New(rand.NewSource(34)), 33*BlockSize), 0); err != nil {
		t.Fatal(err)
	}
	stageIdle(t, m)
	if stagedCount(m) != 33 {
		t.Fatalf("staged %d", stagedCount(m))
	}
	if pins := pendingPins(m.d.cfg.DataDir); len(pins) != 0 {
		t.Fatalf("a restart would pin %d staged blocks", len(pins))
	}
	l1, err := newL1(filepath.Join(m.d.cfg.DataDir, "l1"), 0, pendingPins(m.d.cfg.DataDir))
	if err != nil {
		t.Fatal(err)
	}
	if l1.PinnedBytes() != 0 {
		t.Fatalf("a fresh L1 pins %d bytes", l1.PinnedBytes())
	}
	if r.ms.Puts != 0 {
		t.Fatalf("staging stored %d objects", r.ms.Puts)
	}
	m.d.retire(m)
	if m.d.l1.PinnedBytes() != 0 || m.d.stagedBytes.Load() != 0 {
		t.Fatalf("after the mount went: pinned %d, staged %d bytes", m.d.l1.PinnedBytes(), m.d.stagedBytes.Load())
	}
}

// A commit of staged blocks survives a restart between its ack and its
// chunk write: the job reads the staged blocks from L1, which the marker
// pinned again.
func TestStagedCommitRecoversAfterRestart(t *testing.T) {
	const size = 40 * BlockSize
	ctx := context.Background()
	r := newStageRig(t, size)
	m := r.m
	m.d.behindS.manual = true
	model := make([]byte, size)
	data := behindTextBytes(rand.New(rand.NewSource(35)), 33*BlockSize)
	if err := m.writeAt(ctx, data, BlockSize); err != nil {
		t.Fatal(err)
	}
	copy(model[BlockSize:], data)
	stageIdle(t, m)
	e := takeEpoch(t, m)
	if _, err := m.commitEpoch(ctx, e); err != nil {
		t.Fatal(err)
	}
	pending := r.cp.reqs[0].PendingBlocks
	if len(pending) != 33 || m.d.wb.reused.Load() != 33 {
		t.Fatalf("pending %d, reused %d", len(pending), m.d.wb.reused.Load())
	}
	if pins := pendingPins(m.d.cfg.DataDir); len(pins) != 33 {
		t.Fatalf("the marker pins %d", len(pins))
	}
	m.d.behindS.mu.Lock()
	m.d.behindS.runs, m.d.behindS.bytes, m.d.behindS.manual = nil, 0, false
	m.d.behindS.mu.Unlock()
	m.behind.bytes.Store(0)
	m.d.requeueFastAck()
	r.waitIdle(t)
	r.waitFlushed(t, e.commitID, 33)
	for _, sha := range pending {
		if !r.hasRecipe(sha) {
			t.Fatalf("block %s has no recipe after the restart", sha)
		}
	}
	behindEvictBase(m)
	got := make([]byte, size)
	if err := m.readAt(ctx, got, 0); err != nil || !bytes.Equal(got, model) {
		t.Fatalf("read back: %v", err)
	}
}

// halfL2 refuses the writes of keys that start with a digit.
type halfL2 struct{ memL2 }

func (l *halfL2) refuses(key string) bool { return key[0] >= '0' && key[0] <= '9' }
func (l *halfL2) Put(ctx context.Context, key string, b []byte) error {
	return l.PutProducer(ctx, key, b)
}
func (l *halfL2) PutProducer(ctx context.Context, key string, b []byte) error {
	if l.refuses(key) {
		return errors.New("l2 full")
	}
	return l.memL2.PutProducer(ctx, key, b)
}

// Blocks the L2 refuses are stored before the ack; the others still go
// behind it.
func TestBehindL2RefusesSomeBlocks(t *testing.T) {
	const size = 24 * BlockSize
	ctx := context.Background()
	r := newBehindRig(t, size)
	l2 := &halfL2{memL2{m: map[string][]byte{}}}
	r.m.d.cfg.L2 = l2
	r.m.d.l2 = newL2Tier(r.m.d.ctx, l2)
	m := r.m
	model := make([]byte, size)
	data := behindTextBytes(rand.New(rand.NewSource(36)), 6*BlockSize)
	if err := m.writeAt(ctx, data, 2*BlockSize); err != nil {
		t.Fatal(err)
	}
	copy(model[2*BlockSize:], data)
	e := takeEpoch(t, m)
	r.ch.hold(e.commitID)
	if _, err := m.commitEpoch(ctx, e); err != nil {
		t.Fatal(err)
	}
	pending := map[string]bool{}
	for _, p := range r.cp.reqs[0].PendingBlocks {
		pending[p] = true
	}
	var refused, behind int
	for blk := int64(2); blk < 8; blk++ {
		sha := blockAt(t, m.ls.Load().base, int64(blk)).String()
		if l2.refuses(regionalcache.VolKey("org", sha)) {
			refused++
			if pending[sha] || !r.hasRecipe(sha) {
				t.Fatalf("refused block %d: pending %v, recipe %v", blk, pending[sha], r.hasRecipe(sha))
			}
		} else {
			behind++
			if !pending[sha] || r.hasRecipe(sha) {
				t.Fatalf("pinned block %d: pending %v, recipe at the ack %v", blk, pending[sha], r.hasRecipe(sha))
			}
		}
	}
	if refused == 0 || behind == 0 {
		t.Skipf("the shas did not split (%d refused, %d behind)", refused, behind)
	}
	r.ch.letGo()
	r.waitIdle(t)
	if m.d.l1.PinnedBytes() != 0 {
		t.Fatalf("pinned %d", m.d.l1.PinnedBytes())
	}
	behindEvictBase(m)
	got := make([]byte, size)
	if err := m.readAt(ctx, got, 0); err != nil || !bytes.Equal(got, model) {
		t.Fatalf("read back: %v", err)
	}
}

// The unsaved bounds follow L1's size limit between a floor and a ceiling;
// the fixed knobs win.
func TestBehindBoundsFollowL1(t *testing.T) {
	m := newTestMount(t, BlockSize)
	for _, c := range []struct{ l1, mount, host int64 }{
		{0, 2 << 30, 4 << 30},
		{4 << 30, 2 << 30, 4 << 30},
		{20 << 30, 5 << 30, 10 << 30},
		{200 << 30, 16 << 30, 32 << 30},
	} {
		m.d.l1.SetMax(c.l1)
		if mount, host := m.d.behindBounds(); mount != c.mount || host != c.host {
			t.Errorf("L1 %d GiB: bounds %d/%d MiB, want %d/%d", c.l1>>30, mount>>20, host>>20, c.mount>>20, c.host>>20)
		}
	}
	old := behindMountMax
	behindMountMax = 64 << 20
	t.Cleanup(func() { behindMountMax = old })
	if mount, host := m.d.behindBounds(); mount != 64<<20 || host != 32<<30 {
		t.Errorf("fixed mount bound: %d/%d MiB", mount>>20, host>>20)
	}
}

// The L2 envelope keeps incompressible blocks bare and compresses the rest;
// every one decodes back, bare bytes that look like an envelope included.
func TestEnvelopeSkipsIncompressible(t *testing.T) {
	rng := rand.New(rand.NewSource(37))
	rnd := make([]byte, BlockSize)
	rng.Read(rnd)
	text := behindTextBytes(rng, BlockSize)
	magic := append(append([]byte(nil), envelopeMagic[:]...), rnd[4:]...)
	for name, raw := range map[string][]byte{"random": rnd, "text": text, "magic": magic} {
		env := EncodeEnvelope(raw)
		switch name {
		case "random":
			if !bytes.Equal(env, raw) {
				t.Errorf("random block wrapped (%d bytes)", len(env))
			}
		default:
			if !bytes.HasPrefix(env, envelopeMagic[:]) {
				t.Errorf("%s block left bare", name)
			}
		}
		got, err := DecodeVerify(sum(raw).String(), env)
		if err != nil || !bytes.Equal(got, raw) {
			t.Errorf("%s: decode: %v", name, err)
		}
	}
}

// seedRig stages new data and runs one seed over it.
func seedRig(t *testing.T, blocks int, seed int64) (*behindRig, []byte) {
	t.Helper()
	old := seedMin
	seedMin = 8
	t.Cleanup(func() { seedMin = old })
	const size = 48 * BlockSize
	r := newStageRig(t, size)
	model := make([]byte, size)
	data := behindTextBytes(rand.New(rand.NewSource(seed)), blocks*BlockSize)
	if err := r.m.writeAt(context.Background(), data, 2*BlockSize); err != nil {
		t.Fatal(err)
	}
	copy(model[2*BlockSize:], data)
	r.idx.files = []FileExtents{{Ino: 40, Extents: []FileExtent{{FileOff: 0, ImageOff: 2 * BlockSize, Len: int64(len(data))}}}}
	stageIdle(t, r.m)
	r.m.d.wb.seedStaged(r.m)
	for r.m.d.wb.seedBusy.Load() {
		time.Sleep(time.Millisecond)
	}
	return r, model
}

// seedPacks are the packs the kept seed recipes name.
func seedPacks(t *testing.T, m *Mount) map[volimg.SHA]bool {
	t.Helper()
	out := map[volimg.SHA]bool{}
	m.wb.mu.Lock()
	defer m.wb.mu.Unlock()
	for _, p := range m.wb.pins {
		if p.recipe == nil {
			t.Fatalf("staged block %d has no seed recipe", p.blk)
		}
		rec, err := volimg.DecodeRecipe(p.recipe)
		if err != nil {
			t.Fatal(err)
		}
		for _, pk := range rec.Packs() {
			out[pk] = true
		}
	}
	return out
}

func seedReadBack(t *testing.T, r *behindRig, model []byte) {
	t.Helper()
	behindEvictBase(r.m)
	got := make([]byte, len(model))
	if err := r.m.readAt(context.Background(), got, 0); err != nil || !bytes.Equal(got, model) {
		t.Fatalf("read back: %v", err)
	}
}

// A seed stores packs and no recipe: until a commit names its blocks,
// nothing references what it stored. The commit's job stores the seed's
// recipes after claiming their packs and plans nothing.
func TestSeedRecipesAreStoredOnlyByTheCommit(t *testing.T) {
	r, model := seedRig(t, 34, 41)
	m := r.m
	packs := seedPacks(t, m)
	if len(packs) == 0 {
		t.Fatal("the seed stored no pack")
	}
	m.wb.mu.Lock()
	for key := range m.wb.pins {
		if r.hasRecipe(key) {
			t.Errorf("staged block %s has a recipe before any commit", key)
		}
	}
	m.wb.mu.Unlock()
	e := takeEpoch(t, m)
	if _, err := m.commitEpoch(context.Background(), e); err != nil {
		t.Fatal(err)
	}
	r.waitIdle(t)
	r.ch.mu.Lock()
	last := r.ch.reqs[len(r.ch.reqs)-1]
	r.ch.mu.Unlock()
	if last.CommitID != e.commitID || len(last.Prepared) != 34 {
		t.Fatalf("the job got %d seed recipes (commit %s)", len(last.Prepared), last.CommitID)
	}
	for _, sha := range r.cp.reqs[0].PendingBlocks {
		rec, err := r.ms.GetRecipe(context.Background(), "org", sha)
		if err != nil {
			t.Fatalf("block %s: %v", sha, err)
		}
		for _, pk := range rec.Packs() {
			if !packs[pk] {
				t.Fatalf("block %s names pack %s the seed did not store", sha, pk)
			}
		}
	}
	seedReadBack(t, r, model)
}

// The sweep took a seed's packs before the commit (a seed older than its
// window): their claims fail, the job plans those blocks itself, and every
// recipe it stores names a pack that is there.
func TestSeedPackSweptBeforeTheCommit(t *testing.T) {
	r, model := seedRig(t, 20, 42)
	m := r.m
	packs := seedPacks(t, m)
	for pk := range packs {
		r.ms.Delete(volimg.ObjectKey("org", volimg.KindPacks, pk.String()))
	}
	e := takeEpoch(t, m)
	if _, err := m.commitEpoch(context.Background(), e); err != nil {
		t.Fatal(err)
	}
	r.waitIdle(t)
	r.waitFlushed(t, e.commitID, 20)
	for _, sha := range r.cp.reqs[0].PendingBlocks {
		rec, err := r.ms.GetRecipe(context.Background(), "org", sha)
		if err != nil {
			t.Fatalf("block %s: %v", sha, err)
		}
		for _, pk := range rec.Packs() {
			if packs[pk] {
				t.Fatalf("block %s names swept pack %s", sha, pk)
			}
		}
	}
	seedReadBack(t, r, model)
}

// A block written again after its seed has another sha: the seed's recipe
// for the old content is never stored, and the commit stores the new one.
func TestSeedBlockRewrittenAfterTheSeed(t *testing.T) {
	r, model := seedRig(t, 20, 43)
	m := r.m
	stale := m.wb.recs[7].sha.String()
	again := behindTextBytes(rand.New(rand.NewSource(44)), 5000)
	if err := m.writeAt(context.Background(), again, 7*BlockSize+8192); err != nil {
		t.Fatal(err)
	}
	copy(model[7*BlockSize+8192:], again)
	e := takeEpoch(t, m)
	if _, err := m.commitEpoch(context.Background(), e); err != nil {
		t.Fatal(err)
	}
	r.waitIdle(t)
	if r.hasRecipe(stale) {
		t.Fatal("the seed recipe of overwritten content was stored")
	}
	if !r.hasRecipe(blockAt(t, m.ls.Load().base, 7).String()) {
		t.Fatal("the rewritten block has no recipe")
	}
	seedReadBack(t, r, model)
}

// A daemon that stops between a seed and the commit loses the seed's
// recipes (they live in memory): the commit plans its blocks, and the
// seed's packs are referenced by nothing.
func TestSeedLostBeforeTheCommit(t *testing.T) {
	r, model := seedRig(t, 20, 45)
	m := r.m
	packs := seedPacks(t, m)
	m.releaseStaged(0, true) // what a restart leaves of the stage
	e := takeEpoch(t, m)
	if _, err := m.commitEpoch(context.Background(), e); err != nil {
		t.Fatal(err)
	}
	r.waitIdle(t)
	for blk := int64(2); blk < 22; blk++ {
		rec, err := r.ms.GetRecipe(context.Background(), "org", blockAt(t, m.ls.Load().base, int64(blk)).String())
		if err != nil {
			t.Fatalf("block %d: %v", blk, err)
		}
		for _, pk := range rec.Packs() {
			if packs[pk] {
				t.Fatalf("block %d names seed pack %s without a seed recipe", blk, pk)
			}
		}
	}
	seedReadBack(t, r, model)
}
