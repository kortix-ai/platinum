//go:build linux

package vold

import (
	"bytes"
	"context"
	"errors"
	"math/rand"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// behindHoldChunker is a chunk writer whose behind writes of the commits hold names
// wait for the test, and which can be made to fail.
type behindHoldChunker struct {
	testChunker
	mu      sync.Mutex
	holdIDs map[string]bool
	release chan struct{}
	failAll atomic.Bool
	// failWith fails every write with this error.
	failWith atomic.Pointer[error]
	calls    atomic.Int32
	uploaded atomic.Int64 // by the last behind write
}

func (c *behindHoldChunker) WriteChunked(ctx context.Context, r ChunkedReq) (ChunkedResult, error) {
	c.calls.Add(1)
	c.mu.Lock()
	hold, rel := c.holdIDs[r.CommitID] && r.ClaimBase, c.release // the behind write only
	c.mu.Unlock()
	if hold {
		select {
		case <-rel:
		case <-ctx.Done():
			return ChunkedResult{}, ctx.Err()
		}
	}
	if e := c.failWith.Load(); e != nil {
		return ChunkedResult{}, *e
	}
	if c.failAll.Load() {
		return ChunkedResult{}, errors.New("the object store is away")
	}
	res, err := c.testChunker.WriteChunked(ctx, r)
	if r.ClaimBase {
		c.uploaded.Store(res.UploadedBytes)
	}
	return res, err
}

func (c *behindHoldChunker) hold(id string) {
	c.mu.Lock()
	if c.release == nil {
		c.release, c.holdIDs = make(chan struct{}), map[string]bool{}
	}
	c.holdIDs[id] = true
	c.mu.Unlock()
}

func (c *behindHoldChunker) letGo() {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.release != nil {
		close(c.release)
		c.release, c.holdIDs = nil, nil
	}
}

// behindFailL2 is a regional cache that refuses every write.
type behindFailL2 struct{ memL2 }

func (l *behindFailL2) Put(context.Context, string, []byte) error { return errors.New("l2 down") }
func (l *behindFailL2) PutProducer(context.Context, string, []byte) error {
	return errors.New("l2 down")
}

type behindRig struct {
	m   *Mount
	cp  *fastCP
	ms  *volimg.MemStore
	l2  *memL2
	ch  *behindHoldChunker
	idx *filesIndex
}

// behindRigCP, when set, wraps the control plane of the next rigs.
var behindRigCP func(*fastCP) CPClient

// newBehindRig is a format 2 mount with fast ack on, a regional cache and a
// chunk writer.
func newBehindRig(t *testing.T, size int64) *behindRig {
	t.Helper()
	m, cp, _ := newFastMount(t, size, true)
	l2 := &memL2{m: map[string][]byte{}}
	m.d.cfg.L2 = l2
	m.d.l2 = newL2Tier(m.d.ctx, l2)
	ms := volimg.NewMemStore()
	ch := &behindHoldChunker{testChunker: testChunker{st: ms}}
	idx := &filesIndex{fakeIndex: fakeIndex{pageBytes: 64}}
	m.d.cfg.Store, m.d.cfg.Chunks, m.d.cfg.Index = chunkStore{ms}, ch, idx
	m.st.Policy.Format = FormatChunked
	m.st.Policy.L2, m.st.Policy.FastAck = true, true
	if behindRigCP != nil {
		m.d.cfg.CP = behindRigCP(cp)
	}
	goLoop(t, m.d, m.d.flushedLoop)
	goLoop(t, m.d, m.d.fastAckLoop)
	return &behindRig{m: m, cp: cp, ms: ms, l2: l2, ch: ch, idx: idx}
}

func (r *behindRig) waitIdle(t *testing.T) {
	t.Helper()
	deadline := time.Now().Add(20 * time.Second)
	for {
		n, b := r.m.d.BehindBacklog()
		if n == 0 && b == 0 {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("behind jobs never finished: %d commits, %d bytes", n, b)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func (r *behindRig) waitFlushed(t *testing.T, commit string, want int) {
	t.Helper()
	deadline := time.Now().Add(20 * time.Second)
	for {
		r.cp.mu.Lock()
		n := len(r.cp.blocks[commit])
		r.cp.mu.Unlock()
		if n >= want {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("commit %s: %d of %d blocks reported flushed", commit, n, want)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func (r *behindRig) hasRecipe(sha string) bool {
	_, err := r.ms.GetRecipe(context.Background(), "org", sha)
	return err == nil
}

func behindTextBytes(rng *rand.Rand, n int) []byte {
	var b bytes.Buffer
	for b.Len() < n {
		b.WriteString("token")
		b.WriteByte(byte('a' + rng.Intn(26)))
		b.WriteByte(' ')
	}
	return b.Bytes()[:n]
}

func behindEvictBase(m *Mount) {
	for _, s := range m.ls.Load().base.Range(0, m.ls.Load().base.NBlocks()) {
		if !s.IsZero() {
			m.d.l1.Evict("org", s.String())
		}
	}
}

// The commit is acknowledged with its chunk write still to do: the control
// plane has the changed blocks pending, a marker and a job file are on disk,
// and another host that reads the commit meanwhile gets every block from the
// L2 (no recipe exists yet). When the write ends the recipes are in the store,
// the blocks are reported flushed, the pins and the files are gone, and the
// image reads back as written.
func TestBehindAckThenChunkWrite(t *testing.T) {
	const size = 12 * BlockSize
	ctx := context.Background()
	r := newBehindRig(t, size)
	m := r.m
	rng := rand.New(rand.NewSource(11))
	model := make([]byte, size)
	data := behindTextBytes(rng, 3*BlockSize+5000)
	if err := m.writeAt(ctx, data, 2*BlockSize); err != nil {
		t.Fatal(err)
	}
	copy(model[2*BlockSize:], data)
	r.idx.files = []FileExtents{{Ino: 12, Extents: []FileExtent{{FileOff: 0, ImageOff: 2 * BlockSize, Len: int64(len(data)+4095) &^ 4095}}}}
	e := takeEpoch(t, m)
	r.ch.hold(e.commitID)
	res, err := m.commitEpoch(ctx, e)
	if err != nil {
		t.Fatal(err)
	}
	if res.Outcome != "fast" || len(r.cp.reqs) != 1 {
		t.Fatalf("outcome %q, %d submits", res.Outcome, len(r.cp.reqs))
	}
	req := r.cp.reqs[0]
	if len(req.PendingBlocks) != 4 {
		t.Fatalf("pending blocks %d, want the 4 changed ones", len(req.PendingBlocks))
	}
	if req.Stats.UploadedBlocks != 4 {
		t.Fatalf("stats count %d uploaded blocks", req.Stats.UploadedBlocks)
	}
	for _, p := range []string{m.d.markerPath(e.commitID), m.d.behindJobPath(e.commitID), m.d.behindFilesPath(e.commitID)} {
		if _, err := os.Stat(p); err != nil {
			t.Fatalf("after the ack: %v", err)
		}
	}
	if n, b := m.d.BehindBacklog(); n != 1 || b != 4*BlockSize || m.behind.bytes.Load() != 4*BlockSize {
		t.Fatalf("backlog %d commits %d bytes, mount %d", n, b, m.behind.bytes.Load())
	}
	// The chunk write has not run, so nothing is in the store as a recipe,
	// and a reader on another host finds each block on the L2.
	for _, sha := range req.PendingBlocks {
		if r.hasRecipe(sha) {
			t.Fatalf("block %s has a recipe before the chunk write", sha)
		}
		b, err := m.d.fetch(ctx, "org", sha, true)
		if err != nil || sum(b).String() != sha {
			t.Fatalf("another host reads pending block %s: %v", sha, err)
		}
	}
	if m.d.l1.PinnedBytes() != 4*BlockSize {
		t.Fatalf("pinned %d bytes", m.d.l1.PinnedBytes())
	}
	r.ch.letGo()
	r.waitIdle(t)
	r.waitFlushed(t, e.commitID, 4)
	for _, sha := range req.PendingBlocks {
		if !r.hasRecipe(sha) {
			t.Fatalf("block %s has no recipe after the chunk write", sha)
		}
	}
	for _, p := range []string{m.d.markerPath(e.commitID), m.d.behindJobPath(e.commitID), m.d.behindFilesPath(e.commitID)} {
		if _, err := os.Stat(p); !os.IsNotExist(err) {
			t.Fatalf("%s left behind: %v", filepath.Base(p), err)
		}
	}
	if m.d.l1.PinnedBytes() != 0 || m.behind.bytes.Load() != 0 {
		t.Fatalf("pinned %d bytes, mount backlog %d", m.d.l1.PinnedBytes(), m.behind.bytes.Load())
	}
	behindEvictBase(m)
	got := make([]byte, size)
	if err := m.readAt(ctx, got, 0); err != nil || !bytes.Equal(got, model) {
		t.Fatalf("read back after the chunk write: %v", err)
	}
}

// A daemon that stops between the ack and the chunk write leaves its marker
// and job file; the next one pins the blocks again and runs the job from the
// committed image and L1.
func TestBehindCrashRestartRunsTheJob(t *testing.T) {
	const size = 8 * BlockSize
	ctx := context.Background()
	r := newBehindRig(t, size)
	m := r.m
	m.d.behindS.manual = true
	rng := rand.New(rand.NewSource(12))
	model := make([]byte, size)
	data := behindTextBytes(rng, 2*BlockSize)
	if err := m.writeAt(ctx, data, BlockSize); err != nil {
		t.Fatal(err)
	}
	copy(model[BlockSize:], data)
	e := takeEpoch(t, m)
	if _, err := m.commitEpoch(ctx, e); err != nil {
		t.Fatal(err)
	}
	pending := r.cp.reqs[0].PendingBlocks
	if len(pending) != 2 || r.ch.calls.Load() != 0 {
		t.Fatalf("pending %d, chunk writes %d", len(pending), r.ch.calls.Load())
	}
	// The restart: the marker pins what it names, the books are empty.
	if pins := pendingPins(m.d.cfg.DataDir); len(pins) != 2 {
		t.Fatalf("pins from the marker: %v", pins)
	}
	m.d.behindS.mu.Lock()
	m.d.behindS.runs, m.d.behindS.bytes, m.d.behindS.manual = nil, 0, false
	m.d.behindS.mu.Unlock()
	m.d.requeueFastAck()
	r.waitIdle(t)
	r.waitFlushed(t, e.commitID, 2)
	for _, sha := range pending {
		if !r.hasRecipe(sha) {
			t.Fatalf("block %s has no recipe after the restart", sha)
		}
	}
	if _, err := os.Stat(m.d.markerPath(e.commitID)); !os.IsNotExist(err) {
		t.Fatalf("marker left: %v", err)
	}
	behindEvictBase(m)
	got := make([]byte, size)
	if err := m.readAt(ctx, got, 0); err != nil || !bytes.Equal(got, model) {
		t.Fatalf("read back after the restart: %v", err)
	}
}

// A new daemon over the data and L1 directories the old one left, with an
// empty regional cache: the job reads the committed image from disk and every
// block from the L1 the marker pinned again, and stores the recipes.
func TestBehindFreshDaemonRecoversFromDisk(t *testing.T) {
	const size = 8 * BlockSize
	ctx := context.Background()
	r := newBehindRig(t, size)
	m := r.m
	m.d.behindS.manual = true
	rng := rand.New(rand.NewSource(19))
	model := make([]byte, size)
	data := behindTextBytes(rng, 2*BlockSize+777)
	if err := m.writeAt(ctx, data, 3*BlockSize); err != nil {
		t.Fatal(err)
	}
	copy(model[3*BlockSize:], data)
	e := takeEpoch(t, m)
	if _, err := m.commitEpoch(ctx, e); err != nil {
		t.Fatal(err)
	}
	pending := r.cp.reqs[0].PendingBlocks
	m.d.cancel() // the old process is gone
	rebootHost(t, m.d.l1.dir)
	l1 := openL1(t, filepath.Join(m.d.cfg.DataDir, "l1"), 0, pendingPins(m.d.cfg.DataDir)...)
	cfg := m.d.cfg
	cfg.L2 = nil
	d2 := &Daemon{cfg: cfg, l1: l1, mounts: map[string]*Mount{}, raSem: make(chan struct{}, 8), s3Queue: make(chan fastAckPut, 8)}
	d2.ctx, d2.cancel = context.WithCancel(context.Background())
	t.Cleanup(d2.cancel)
	empty := &memL2{m: map[string][]byte{}}
	d2.cfg.L2 = empty
	d2.l2 = newL2Tier(d2.ctx, empty)
	go d2.flushedLoop()
	go d2.fastAckLoop()
	pinned := func() int {
		l1.mu.Lock()
		defer l1.mu.Unlock()
		return len(l1.pinned)
	}
	if pinned() != len(pending) {
		t.Fatalf("the new L1 pins %d blocks, want %d", pinned(), len(pending))
	}
	d2.requeueFastAck()
	deadline := time.Now().Add(20 * time.Second)
	for {
		n, b := d2.BehindBacklog()
		if n == 0 && b == 0 && pinned() == 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("the recovered job never finished: %d commits, %d bytes, %d pinned", n, b, pinned())
		}
		time.Sleep(10 * time.Millisecond)
	}
	r.waitFlushed(t, e.commitID, len(pending))
	for _, sha := range pending {
		if !r.hasRecipe(sha) {
			t.Fatalf("block %s has no recipe after the recovery", sha)
		}
	}
	for _, s := range m.ls.Load().base.Range(0, m.ls.Load().base.NBlocks()) {
		if !s.IsZero() {
			l1.Evict("org", s.String())
		}
	}
	got := make([]byte, size)
	if err := m.readAt(ctx, got, 0); err != nil || !bytes.Equal(got, model) {
		t.Fatalf("read back after the recovery: %v", err)
	}
}

// A job file that is torn or gone costs dedup, never data: the restart stores
// the pending blocks whole, from L1.
func TestBehindRestartWithoutJobFileStoresBlocksWhole(t *testing.T) {
	const size = 6 * BlockSize
	ctx := context.Background()
	r := newBehindRig(t, size)
	m := r.m
	m.d.behindS.manual = true
	data := behindTextBytes(rand.New(rand.NewSource(13)), BlockSize+100)
	if err := m.writeAt(ctx, data, 2*BlockSize); err != nil {
		t.Fatal(err)
	}
	e := takeEpoch(t, m)
	if _, err := m.commitEpoch(ctx, e); err != nil {
		t.Fatal(err)
	}
	pending := r.cp.reqs[0].PendingBlocks
	if err := os.WriteFile(m.d.behindJobPath(e.commitID), []byte("{torn"), 0o600); err != nil {
		t.Fatal(err)
	}
	m.d.behindS.mu.Lock()
	m.d.behindS.runs, m.d.behindS.bytes, m.d.behindS.manual = nil, 0, false
	m.d.behindS.mu.Unlock()
	m.d.requeueFastAck()
	r.waitFlushed(t, e.commitID, len(pending))
	for _, sha := range pending {
		if ok, _ := r.ms.Has(ctx, "org", sha); !ok {
			t.Fatalf("block %s is not in the store", sha)
		}
	}
	if r.ch.calls.Load() != 0 {
		t.Fatalf("the chunk writer ran %d times without a job file", r.ch.calls.Load())
	}
}

// A chunk write that keeps failing ends with the blocks stored whole, from
// L1, and reported flushed: a pending block always reaches S3.
func TestBehindFailingChunkWriteStoresWhole(t *testing.T) {
	const size = 6 * BlockSize
	ctx := context.Background()
	old, oldRetry := behindTries, behindRetry
	behindTries, behindRetry = 2, time.Millisecond
	t.Cleanup(func() { behindTries, behindRetry = old, oldRetry })
	r := newBehindRig(t, size)
	r.ch.failAll.Store(true)
	data := behindTextBytes(rand.New(rand.NewSource(14)), BlockSize+100)
	if err := r.m.writeAt(ctx, data, BlockSize); err != nil {
		t.Fatal(err)
	}
	e := takeEpoch(t, r.m)
	if _, err := r.m.commitEpoch(ctx, e); err != nil {
		t.Fatal(err)
	}
	pending := r.cp.reqs[0].PendingBlocks
	if len(pending) == 0 {
		t.Fatal("not acknowledged before the chunk write")
	}
	r.waitIdle(t)
	r.waitFlushed(t, e.commitID, len(pending))
	if got := r.ch.calls.Load(); got != 2 {
		t.Fatalf("%d chunk write attempts, want 2", got)
	}
	for _, sha := range pending {
		if ok, _ := r.ms.Has(ctx, "org", sha); !ok {
			t.Fatalf("block %s not stored whole", sha)
		}
	}
	if r.m.d.l1.PinnedBytes() != 0 {
		t.Fatalf("still %d bytes pinned", r.m.d.l1.PinnedBytes())
	}
}

// A commit that would take a mount over its bound of unsaved bytes puts
// what fits behind the ack and stores the rest before it. Past the bound
// it commits the old way: the ack waits for the recipes. The jobs already
// behind go on, and the bound frees up.
func TestBehindMountGateBoundsUnsavedBytes(t *testing.T) {
	const size = 16 * BlockSize
	ctx := context.Background()
	old := behindMountMax
	behindMountMax = 4 * BlockSize
	t.Cleanup(func() { behindMountMax = old })
	r := newBehindRig(t, size)
	m := r.m
	rng := rand.New(rand.NewSource(15))
	if err := m.writeAt(ctx, behindTextBytes(rng, 3*BlockSize), 0); err != nil {
		t.Fatal(err)
	}
	e1 := takeEpoch(t, m)
	r.ch.hold(e1.commitID)
	if _, err := m.commitEpoch(ctx, e1); err != nil {
		t.Fatal(err)
	}
	if len(r.cp.reqs[0].PendingBlocks) != 3 || m.behind.bytes.Load() != 3*BlockSize {
		t.Fatalf("first commit: %d pending, mount %d", len(r.cp.reqs[0].PendingBlocks), m.behind.bytes.Load())
	}
	// Three more blocks would make 6 > 4: one goes behind, two are stored
	// before the ack.
	if err := m.writeAt(ctx, behindTextBytes(rng, 3*BlockSize), 8*BlockSize); err != nil {
		t.Fatal(err)
	}
	e2 := takeEpoch(t, m)
	r.ch.hold(e2.commitID)
	if _, err := m.commitEpoch(ctx, e2); err != nil {
		t.Fatal(err)
	}
	if p := r.cp.reqs[1].PendingBlocks; len(p) != 1 || p[0] != m.ls.Load().base.At(8).String() || m.behind.bytes.Load() != 4*BlockSize {
		t.Fatalf("second commit: pending %v, mount %d", p, m.behind.bytes.Load())
	}
	for blk := int64(9); blk < 11; blk++ {
		if !r.hasRecipe(m.ls.Load().base.At(blk).String()) {
			t.Fatalf("block %d has no recipe at the ack of a commit over the bound", blk)
		}
	}
	// At the bound: the next commit stores everything before its ack.
	if err := m.writeAt(ctx, behindTextBytes(rng, BlockSize), 12*BlockSize); err != nil {
		t.Fatal(err)
	}
	if _, err := m.commitEpoch(ctx, takeEpoch(t, m)); err != nil {
		t.Fatal(err)
	}
	if len(r.cp.reqs[2].PendingBlocks) != 0 || !r.hasRecipe(m.ls.Load().base.At(12).String()) {
		t.Fatalf("a commit at the bound went behind with %d pending", len(r.cp.reqs[2].PendingBlocks))
	}
	r.ch.letGo()
	r.waitIdle(t)
	if m.behind.bytes.Load() != 0 {
		t.Fatalf("mount backlog %d after the job", m.behind.bytes.Load())
	}
	// Under the bound again: back behind the ack.
	if err := m.writeAt(ctx, behindTextBytes(rng, BlockSize), 14*BlockSize); err != nil {
		t.Fatal(err)
	}
	if _, err := m.commitEpoch(ctx, takeEpoch(t, m)); err != nil {
		t.Fatal(err)
	}
	if len(r.cp.reqs[3].PendingBlocks) != 1 {
		t.Fatalf("fourth commit pending %d", len(r.cp.reqs[3].PendingBlocks))
	}
	r.waitIdle(t)
}

// A block the L2 will not take cannot be acknowledged: the commit stores
// before it acks, and nothing stays pinned.
func TestBehindL2RefusalKeepsTheCommitSynchronous(t *testing.T) {
	const size = 6 * BlockSize
	ctx := context.Background()
	r := newBehindRig(t, size)
	bad := &behindFailL2{memL2{m: map[string][]byte{}}}
	r.m.d.cfg.L2 = bad
	r.m.d.l2 = newL2Tier(r.m.d.ctx, bad)
	data := behindTextBytes(rand.New(rand.NewSource(16)), 2*BlockSize)
	if err := r.m.writeAt(ctx, data, BlockSize); err != nil {
		t.Fatal(err)
	}
	if _, err := r.m.commitEpoch(ctx, takeEpoch(t, r.m)); err != nil {
		t.Fatal(err)
	}
	if len(r.cp.reqs[0].PendingBlocks) != 0 {
		t.Fatalf("acknowledged %d blocks the L2 refused", len(r.cp.reqs[0].PendingBlocks))
	}
	for blk := int64(1); blk < 3; blk++ {
		if !r.hasRecipe(r.m.ls.Load().base.At(blk).String()) {
			t.Fatalf("block %d has no recipe", blk)
		}
	}
	if n, _ := r.m.d.BehindBacklog(); n != 0 || r.m.d.l1.PinnedBytes() != 0 {
		t.Fatalf("backlog %d, pinned %d", n, r.m.d.l1.PinnedBytes())
	}
}

// Rewrites of the same blocks across commits that overlap their chunk writes,
// with chunk writes of different lengths: whatever order the jobs finish in,
// every block reads back as the guest wrote it from the store alone, every
// pending block is reported flushed once, and no pin or file is left.
func TestBehindOverlappingCommitsRoundTrip(t *testing.T) {
	const size = 10 * BlockSize
	ctx := context.Background()
	r := newBehindRig(t, size)
	m := r.m
	rng := rand.New(rand.NewSource(17))
	model := make([]byte, size)
	var commits []string
	for round := 0; round < 6; round++ {
		for i := 0; i < 1+rng.Intn(4); i++ {
			off := int64(rng.Intn(size - 70000))
			b := behindTextBytes(rng, 1+rng.Intn(60000))
			if err := m.writeAt(ctx, b, off); err != nil {
				t.Fatal(err)
			}
			copy(model[off:], b)
		}
		e := takeEpoch(t, m)
		if round%2 == 0 {
			r.ch.hold(e.commitID)
		}
		if _, err := m.commitEpoch(ctx, e); err != nil {
			t.Fatalf("round %d: %v", round, err)
		}
		commits = append(commits, e.commitID)
		if round%2 == 1 {
			r.ch.letGo()
		}
	}
	r.ch.letGo()
	r.waitIdle(t)
	want := map[string]int{}
	for _, q := range r.cp.reqs {
		want[q.CommitID] = len(q.PendingBlocks)
	}
	for _, id := range commits {
		r.waitFlushed(t, id, want[id])
		r.cp.mu.Lock()
		seen := map[string]int{}
		for _, s := range r.cp.blocks[id] {
			seen[s]++
		}
		r.cp.mu.Unlock()
		for s, n := range seen {
			if n != 1 {
				t.Fatalf("commit %s reported block %s flushed %d times", id, s, n)
			}
		}
	}
	if m.d.l1.PinnedBytes() != 0 {
		t.Fatalf("%d bytes still pinned", m.d.l1.PinnedBytes())
	}
	ents, _ := os.ReadDir(m.d.behindDir())
	if len(ents) != 0 {
		t.Fatalf("%d job files left", len(ents))
	}
	behindEvictBase(m)
	got := make([]byte, size)
	if err := m.readAt(ctx, got, 0); err != nil || !bytes.Equal(got, model) {
		t.Fatalf("read back: %v", err)
	}
}

// behindOrderStore records, per commit write, the packs stored or claimed, and
// fails any recipe that names a pack neither stored nor claimed: the sweep
// fence is that every pack a recipe reaches was touched by the writer that
// stored the recipe, before it.
type behindOrderStore struct {
	*volimg.MemStore
	mu      sync.Mutex
	touched map[volimg.SHA]bool
	bad     []string
	claims  int
}

func (o *behindOrderStore) PutPack(ctx context.Context, org string, sha volimg.SHA, body []byte) error {
	o.mu.Lock()
	o.touched[sha] = true
	o.mu.Unlock()
	return o.MemStore.PutPack(ctx, org, sha, body)
}

func (o *behindOrderStore) ClaimPack(ctx context.Context, org string, sha volimg.SHA) error {
	if err := o.MemStore.ClaimPack(ctx, org, sha); err != nil {
		return err
	}
	o.mu.Lock()
	o.touched[sha] = true
	o.claims++
	o.mu.Unlock()
	return nil
}

func (o *behindOrderStore) PutRecipe(ctx context.Context, org, sha string, rec *volimg.Recipe) error {
	o.mu.Lock()
	for _, p := range rec.Packs() {
		if !o.touched[p] {
			o.bad = append(o.bad, sha+" names pack "+p.String())
		}
	}
	o.mu.Unlock()
	return o.MemStore.PutRecipe(ctx, org, sha, rec)
}

// The sweep's fence holds for a write that runs behind the ack: a second
// commit that changes one unit of a block keeps the base block's chunks, which
// sit in the first commit's packs, and the job claims those packs before it
// stores the recipe that reaches them. A pack the sweep takes between the
// ack and the job is found missing by that claim, so no recipe names it.
func TestBehindRecipesNameOnlyPacksTheJobTouched(t *testing.T) {
	const size = 6 * BlockSize
	ctx := context.Background()
	r := newBehindRig(t, size)
	m := r.m
	ord := &behindOrderStore{MemStore: r.ms, touched: map[volimg.SHA]bool{}}
	r.ch.testChunker.store = ord
	rng := rand.New(rand.NewSource(18))
	if err := m.writeAt(ctx, behindTextBytes(rng, 2*BlockSize), BlockSize); err != nil {
		t.Fatal(err)
	}
	if _, err := m.commitEpoch(ctx, takeEpoch(t, m)); err != nil {
		t.Fatal(err)
	}
	r.waitIdle(t)
	// One unit of block 1 changes: the rest of its chunks are the base's.
	if err := m.writeAt(ctx, behindTextBytes(rng, 4096), BlockSize+8*4096); err != nil {
		t.Fatal(err)
	}
	ord.mu.Lock()
	ord.touched = map[volimg.SHA]bool{} // a new job: nothing touched yet
	before := ord.claims
	ord.mu.Unlock()
	if _, err := m.commitEpoch(ctx, takeEpoch(t, m)); err != nil {
		t.Fatal(err)
	}
	r.waitIdle(t)
	ord.mu.Lock()
	defer ord.mu.Unlock()
	if len(ord.bad) != 0 {
		t.Fatalf("recipes stored over packs the job never stored or claimed: %v", ord.bad)
	}
	if ord.claims == before {
		t.Fatal("the job reused the base block's chunks without claiming their packs")
	}
}

// A job file whose marker never got written (a crash between the two) goes
// at the next start, once it is old; one with a marker, or a young one, stays.
func TestBehindPrunesOrphanJobFiles(t *testing.T) {
	m := newTestMount(t, 2*BlockSize)
	d := m.d
	if err := os.MkdirAll(filepath.Join(d.cfg.DataDir, "s3pending"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(d.behindDir(), 0o700); err != nil {
		t.Fatal(err)
	}
	mk := func(id string, age time.Duration, marker bool) string {
		p := d.behindJobPath(id)
		if err := os.WriteFile(p, []byte("{}"), 0o600); err != nil {
			t.Fatal(err)
		}
		old := time.Now().Add(-age)
		if err := os.Chtimes(p, old, old); err != nil {
			t.Fatal(err)
		}
		if marker {
			if err := os.WriteFile(d.markerPath(id), []byte("{}"), 0o600); err != nil {
				t.Fatal(err)
			}
		}
		return p
	}
	orphan := mk("vc_01M6N8000000000000000000AA", 2*time.Hour, false)
	young := mk("vc_01M6N8000000000000000000AB", time.Minute, false)
	marked := mk("vc_01M6N8000000000000000000AC", 2*time.Hour, true)
	d.pruneBehindFiles()
	if _, err := os.Stat(orphan); !os.IsNotExist(err) {
		t.Fatalf("the old orphan stays: %v", err)
	}
	for _, p := range []string{young, marked} {
		if _, err := os.Stat(p); err != nil {
			t.Fatalf("%s was removed: %v", filepath.Base(p), err)
		}
	}
}

// The behind write is the commit's: a pack it trusts (volimg.PackTrustedFor
// after its claim) plus the attempt's deadline stays inside the trash floor,
// so a recipe it stores never names a pack the sweep may have dropped.
func TestBehindTryKeepsTheGCMargin(t *testing.T) {
	for _, c := range []struct {
		name string
		d    time.Duration
	}{{"attempt", behindTryCap}, {"commit cap", commitCap}} {
		if sum := volimg.PackTrustedFor + c.d; sum >= gcTrashFloor {
			t.Fatalf("a pack trusted for %s plus a %s of %s is %s, not inside the %s trash window", volimg.PackTrustedFor, c.name, c.d, sum, gcTrashFloor)
		}
	}
}

// pageSeenObjects closes seen when the first index page reaches the store.
type pageSeenObjects struct {
	*memObjects
	seen chan struct{}
	once sync.Once
}

func (o *pageSeenObjects) PutIdx(ctx context.Context, org string, raw []byte) error {
	o.once.Do(func() { close(o.seen) })
	return o.memObjects.PutIdx(ctx, org, raw)
}

// pageGateL2 takes no write before the commit's first index page is stored.
type pageGateL2 struct {
	memL2
	seen <-chan struct{}
}

func (l *pageGateL2) Put(ctx context.Context, key string, b []byte) error {
	return l.PutProducer(ctx, key, b)
}

func (l *pageGateL2) PutProducer(ctx context.Context, key string, b []byte) error {
	select {
	case <-l.seen:
		return l.memL2.PutProducer(ctx, key, b)
	case <-ctx.Done():
		return ctx.Err()
	}
}

// A commit going behind the ack stores its index pages beside its pins, not
// after them: pins that wait for the first page still make the ack. Awaited
// in turn, the pins run out their budget and the save goes before the ack.
func TestBehindIndexPagesUploadBesideThePins(t *testing.T) {
	ctx := context.Background()
	r := newBehindRig(t, 8*BlockSize)
	m := r.m
	m.st.Policy.InlineMeta = false
	objs := &pageSeenObjects{memObjects: m.d.cfg.Objects.(*memObjects), seen: make(chan struct{})}
	m.d.cfg.Objects = objs
	l2 := &pageGateL2{memL2: memL2{m: map[string][]byte{}}, seen: objs.seen}
	m.d.cfg.L2, m.d.l2 = l2, newL2Tier(m.d.ctx, l2)
	data := behindTextBytes(rand.New(rand.NewSource(7)), 2*BlockSize)
	if err := m.writeAt(ctx, data, BlockSize); err != nil {
		t.Fatal(err)
	}
	res, err := m.commitEpoch(ctx, takeEpoch(t, m))
	if err != nil {
		t.Fatal(err)
	}
	if res.Outcome != "fast" || len(r.cp.reqs) != 1 {
		t.Fatalf("outcome %q, %d submits", res.Outcome, len(r.cp.reqs))
	}
	if n := len(r.cp.reqs[0].PendingBlocks); n != 2 {
		t.Fatalf("%d blocks behind the ack, want both: the pins waited for the pages' turn", n)
	}
	// The two blocks still upload behind the ack. Let them finish, or they
	// write into the rig's maps dir while the test's TempDir is removed
	// ("unlinkat .../maps: directory not empty", Dev deploy-hosts 11-18).
	r.waitIdle(t)
}

// A mount opened before the operator turned fast ack on follows the flag from
// the commit whose answer carries it: that commit is stored before its ack,
// the next goes behind it. The flag turned off again takes the mount back.
func TestLiveMountFollowsTheAckPolicy(t *testing.T) {
	ctx := context.Background()
	r := newBehindRig(t, 8*BlockSize)
	m := r.m
	m.st.Policy.L2, m.st.Policy.FastAck = false, false
	r.cp.ack = &AckPolicy{L2: true, FastAck: true}
	rng := rand.New(rand.NewSource(3))
	commit := func(off int64) []string {
		t.Helper()
		if err := m.writeAt(ctx, behindTextBytes(rng, 2*BlockSize), off); err != nil {
			t.Fatal(err)
		}
		if _, err := m.commitEpoch(ctx, takeEpoch(t, m)); err != nil {
			t.Fatal(err)
		}
		r.waitIdle(t)
		return r.cp.reqs[len(r.cp.reqs)-1].PendingBlocks
	}
	if p := commit(0); len(p) != 0 {
		t.Fatalf("the commit that learns the flag went behind its ack: %d pending", len(p))
	}
	if p := commit(2 * BlockSize); len(p) != 2 {
		t.Fatalf("after the flag: %d blocks behind the ack, want 2", len(p))
	}
	r.cp.ack = &AckPolicy{L2: true, FastAck: false}
	commit(4 * BlockSize) // learns it
	if p := commit(6 * BlockSize); len(p) != 0 {
		t.Fatalf("after the flag went off: %d blocks behind the ack", len(p))
	}
}
