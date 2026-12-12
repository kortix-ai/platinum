//go:build linux

package vold

import (
	"context"
	"errors"
	"math/rand"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// crIndex is the index of a chunked root disk's test: it names the files the
// test wrote, answers the late index's build, and fails while fail is set (a
// tree too large to index).
type crIndex struct {
	filesIndex
	fail   atomic.Bool
	hang   atomic.Bool // the build runs until its context ends
	builds atomic.Int32
	inline atomic.Int32
}

func (x *crIndex) Build(ctx context.Context, r IndexReq) (IndexResult, error) {
	x.builds.Add(1)
	if r.Files {
		x.inline.Add(1)
	}
	if x.hang.Load() {
		<-ctx.Done()
		return IndexResult{}, ctx.Err()
	}
	if x.fail.Load() {
		return IndexResult{}, errors.New("delta: volimg: the volume's tree is too large to index: over 1 GiB of paths")
	}
	return x.filesIndex.Build(ctx, r)
}

// newChunkedRootMount is a format 2 root disk: "/" with the async index on,
// as the control plane's policy sends it for a chunked root.
func newChunkedRootMount(t *testing.T, fastAck bool) (*Mount, *idxCP, *crIndex, *chunkedRootRig) {
	t.Helper()
	var m *Mount
	var cp *idxCP
	idx := &crIndex{filesIndex: filesIndex{fakeIndex: fakeIndex{pageBytes: 64}}}
	rig := &chunkedRootRig{}
	if fastAck {
		br := newBehindRig(t, 12*BlockSize)
		m = br.m
		cp = &idxCP{fastCP: br.cp, indexed: map[string]IndexReport{}}
		rig.behind = br
		rig.ch = br.ch
		rig.ms = br.ms
	} else {
		var fcp *fastCP
		m, fcp, _ = newFastMount(t, 12*BlockSize, true)
		cp = &idxCP{fastCP: fcp, indexed: map[string]IndexReport{}}
		rig.ms = volimg.NewMemStore()
		rig.plain = &testChunker{st: rig.ms}
		m.d.cfg.Store, m.d.cfg.Chunks = chunkStore{rig.ms}, rig.plain
		m.st.Policy.Format = FormatChunked
	}
	m.d.cfg.CP, m.d.cfg.Index = cp, idx
	m.st.MountPath = "/"
	m.st.Policy.AsyncIndex = true
	m.d.idxManual = true
	return m, cp, idx, rig
}

type chunkedRootRig struct {
	behind *behindRig
	ch     *behindHoldChunker
	plain  *testChunker
	ms     *volimg.MemStore
}

// chunkReqs are the chunk writes the rig's writer saw.
func (r *chunkedRootRig) chunkReqs() []ChunkedReq {
	if r.behind != nil {
		r.ch.mu.Lock()
		defer r.ch.mu.Unlock()
		return append([]ChunkedReq(nil), r.ch.testChunker.reqs...)
	}
	r.plain.mu.Lock()
	defer r.plain.mu.Unlock()
	return append([]ChunkedReq(nil), r.plain.reqs...)
}

func (r *chunkedRootRig) waitIdle(t *testing.T) {
	if r.behind != nil {
		r.behind.waitIdle(t)
	}
}

func writeRootFile(t *testing.T, m *Mount, idx *crIndex, rng *rand.Rand, at int64, n int) []byte {
	t.Helper()
	data := behindTextBytes(rng, n)
	if err := m.writeAt(context.Background(), data, at); err != nil {
		t.Fatal(err)
	}
	idx.mu.Lock()
	idx.files = []FileExtents{{Ino: 12, Extents: []FileExtent{{FileOff: 0, ImageOff: at, Len: int64(n+4095) &^ 4095}}}}
	idx.mu.Unlock()
	return data
}

// A chunked root disk whose index cannot be built is saved all the same, as a
// format 1 root is (TestAsyncIndexSavesWhileTheIndexFails): the commit goes
// without its index, its blocks are chunked without file extents, and the
// late index lands once it can be built. Run for both save paths of a chunked
// mount: the chunk write before the ack, and behind it (fast ack).
func TestChunkedRootSavesWhileTheIndexFails(t *testing.T) {
	for _, tc := range []struct {
		name    string
		fastAck bool
	}{{"sync chunk write", false}, {"fast ack", true}} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := context.Background()
			m, cp, idx, rig := newChunkedRootMount(t, tc.fastAck)
			rng := rand.New(rand.NewSource(7))
			idx.fail.Store(true)
			data := writeRootFile(t, m, idx, rng, 2*BlockSize, 2*BlockSize+300)
			res, err := m.commitEpoch(ctx, takeEpoch(t, m))
			if err != nil {
				t.Fatalf("the save failed with the index: %v", err)
			}
			if res.Outcome != "fast" || m.tooLarge.Load() || m.lastErr.Load() != nil {
				t.Fatalf("outcome=%s degraded=%v err=%v", res.Outcome, m.tooLarge.Load(), m.lastErr.Load())
			}
			req := cp.reqs[len(cp.reqs)-1]
			if !req.IndexPending || req.IndexSha != "" {
				t.Fatalf("commit sent indexPending=%v indexSha=%q", req.IndexPending, req.IndexSha)
			}
			rig.waitIdle(t)
			reqs := rig.chunkReqs()
			if len(reqs) != 1 || len(reqs[0].Files) != 0 || len(reqs[0].Blocks) != 3 {
				t.Fatalf("chunk writes %d (files %d, blocks %d), want one of the 3 blocks without file extents", len(reqs), len(reqs[0].Files), len(reqs[0].Blocks))
			}
			// The index keeps failing, then recovers: it lands from the committed image.
			drainIndex(t, m.d)
			if _, ok := cp.report(res.CommitID); ok {
				t.Fatal("a failed index was reported")
			}
			idx.fail.Store(false)
			m.d.idxQ().mu.Lock()
			m.d.idxQ().retryAt = map[string]time.Time{}
			m.d.idxQ().mu.Unlock()
			drainIndex(t, m.d)
			rep, ok := cp.report(res.CommitID)
			if !ok || rep.IndexSha == "" {
				t.Fatalf("the late index never landed: %+v", rep)
			}
			// What the guest wrote reads back, the blocks being recipes.
			got := make([]byte, len(data))
			if err := m.readAt(ctx, got, 2*BlockSize); err != nil || string(got) != string(data) {
				t.Fatalf("read back: %v", err)
			}
		})
	}
}

// With the index built, a chunked root is saved as a chunked data volume is:
// the index inline, its files handed to the chunk plan, no late index.
func TestChunkedRootKeepsItsInlineIndexWhenItBuilds(t *testing.T) {
	for _, tc := range []struct {
		name    string
		fastAck bool
	}{{"sync chunk write", false}, {"fast ack", true}} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := context.Background()
			m, cp, idx, rig := newChunkedRootMount(t, tc.fastAck)
			rng := rand.New(rand.NewSource(8))
			writeRootFile(t, m, idx, rng, 3*BlockSize, BlockSize+7000)
			res, err := m.commitEpoch(ctx, takeEpoch(t, m))
			if err != nil {
				t.Fatal(err)
			}
			req := cp.reqs[len(cp.reqs)-1]
			if req.IndexPending || req.IndexSha == "" {
				t.Fatalf("commit sent indexPending=%v indexSha=%q, want the index inline", req.IndexPending, req.IndexSha)
			}
			rig.waitIdle(t)
			reqs := rig.chunkReqs()
			if len(reqs) != 1 || len(reqs[0].Files) != 1 {
				t.Fatalf("chunk writes %d, want one with the index's file", len(reqs))
			}
			if n := m.d.IndexBacklog()["vol_fast"]; n != 0 {
				t.Fatalf("late index backlog %d after an inline index", n)
			}
			_ = res
		})
	}
}

// A data volume (no async index) still fails its save with its index: the
// soft index is a single writer's.
func TestChunkedDataVolumeStillFailsWithItsIndex(t *testing.T) {
	ctx := context.Background()
	m, _, idx, _ := newChunkedRootMount(t, false)
	m.st.Policy.AsyncIndex = false
	m.st.MountPath = "/data"
	idx.fail.Store(true)
	writeRootFile(t, m, idx, rand.New(rand.NewSource(9)), BlockSize, 4000)
	if _, err := m.commitEpoch(ctx, takeEpoch(t, m)); err == nil {
		t.Fatal("a chunked data volume saved without its index")
	}
}

// Only a chunked root disk's reads carry the seed hint: its image is a template
// seed's blocks (whole, under _platform) plus what the guest wrote since. A
// format 1 root and a chunked data volume read as before.
func TestReadCtxSeedHintIsAChunkedRootsOnly(t *testing.T) {
	m, _, _ := newFastMount(t, 4*BlockSize, true)
	var tagged atomic.Int32
	m.d.cfg.Seed = func(ctx context.Context) context.Context { tagged.Add(1); return ctx }
	for _, c := range []struct {
		path   string
		format int
		want   int32
	}{{"/", FormatChunked, 1}, {"/", 0, 0}, {"/data", FormatChunked, 0}, {"/data", 0, 0}} {
		tagged.Store(0)
		m.st.MountPath, m.st.Policy.Format = c.path, c.format
		m.readCtx(context.Background())
		if got := tagged.Load(); got != c.want {
			t.Errorf("mount %q format %d: seed hint applied %d times, want %d", c.path, c.format, got, c.want)
		}
	}
}

// An inline index past its budget does not hold the save, and the mount stops
// trying: every later commit goes without one and the late index follows.
func TestSoftIndexPastItsBudgetLeavesTheSavePath(t *testing.T) {
	old := softIndexBudget
	softIndexBudget = 50 * time.Millisecond
	t.Cleanup(func() { softIndexBudget = old })
	ctx := context.Background()
	m, cp, idx, _ := newChunkedRootMount(t, false)
	idx.hang.Store(true)
	save := func(off int64) {
		t.Helper()
		if err := m.writeAt(ctx, []byte("data"), off); err != nil {
			t.Fatal(err)
		}
		if _, err := m.commitEpoch(ctx, takeEpoch(t, m)); err != nil {
			t.Fatalf("the save failed with its index: %v", err)
		}
	}
	save(0)
	save(BlockSize)
	if n := idx.inline.Load(); n != 1 {
		t.Fatalf("%d inline builds, want 1: the second save should not try", n)
	}
	for i, r := range cp.reqs {
		if !r.IndexPending || r.IndexSha != "" {
			t.Fatalf("commit %d: pending %v, index %q", i, r.IndexPending, r.IndexSha)
		}
	}
}
