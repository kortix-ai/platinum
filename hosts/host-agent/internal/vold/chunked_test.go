//go:build linux

package vold

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"math/rand"
	"os"
	"path/filepath"
	"sort"
	"sync"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// chunkStore is a vold BlockStore over a volimg MemStore, so the daemon's
// reads assemble format 2 blocks the way host-agent's store does.
type chunkStore struct{ st *volimg.MemStore }

func (c chunkStore) Get(ctx context.Context, org, sha string) ([]byte, error) {
	return c.st.Get(ctx, org, sha)
}
func (c chunkStore) Put(ctx context.Context, org string, raw []byte) (string, bool, error) {
	return c.st.Put(ctx, org, raw)
}
func (c chunkStore) Has(ctx context.Context, org, sha string) (bool, error) {
	return c.st.Has(ctx, org, sha)
}
func (c chunkStore) GetRecipe(ctx context.Context, org, sha string) (*volimg.Recipe, error) {
	return c.st.GetRecipe(ctx, org, sha)
}

// testChunker is cmd/host-agent's volChunker in miniature: volimg.WriteChunked
// over the same MemStore, no catalog.
type testChunker struct {
	st *volimg.MemStore
	// store, when set, is what the writer stores to (a wrapper over st).
	store volimg.ChunkWriteStore
	mu    sync.Mutex
	reqs  []ChunkedReq
}

func (c *testChunker) WriteChunked(ctx context.Context, r ChunkedReq) (ChunkedResult, error) {
	c.mu.Lock()
	c.reqs = append(c.reqs, r)
	c.mu.Unlock()
	st := c.store
	if st == nil {
		st = c.st
	}
	// As cmd/host-agent's volChunker: seed recipes first, after their claims.
	var prepared map[volimg.SHA]bool
	if len(r.Prepared) > 0 {
		raw := map[volimg.SHA][]byte{}
		for _, s := range r.Blocks {
			if b, ok := r.Prepared[s]; ok {
				raw[volimg.SHA(s)] = b
			}
		}
		var err error
		if prepared, err = volimg.StorePreparedEncoded(ctx, st, r.Org, raw, 4); err != nil {
			return ChunkedResult{}, err
		}
	}
	shas := map[int64]volimg.SHA{}
	var blocks []int64
	for b, s := range r.Blocks {
		if prepared[volimg.SHA(s)] {
			continue
		}
		shas[b] = volimg.SHA(s)
		blocks = append(blocks, b)
	}
	if len(blocks) == 0 {
		return ChunkedResult{Recipes: len(prepared), Prepared: len(prepared)}, nil
	}
	sort.Slice(blocks, func(i, j int) bool { return blocks[i] < blocks[j] })
	var files []volimg.FileExtents
	for _, f := range r.Files {
		fe := volimg.FileExtents{Ino: f.Ino}
		for _, x := range f.Extents {
			fe.Extents = append(fe.Extents, volimg.Extent{FileOff: uint64(x.FileOff), ImageOff: uint64(x.ImageOff), Len: uint64(x.Len)})
		}
		files = append(files, fe)
	}
	var known func(volimg.SHA) (volimg.ChunkRef, bool)
	if r.Known != nil {
		known = func(s volimg.SHA) (volimg.ChunkRef, bool) {
			k, ok := r.Known(Sha(s))
			return volimg.ChunkRef{Sha: volimg.SHA(k.Sha), Pack: volimg.SHA(k.Pack), Off: k.Off, Stored: k.Stored, FrameRaw: k.FrameRaw, At: k.At, Raw: k.Raw}, ok
		}
	}
	var onStored func([]volimg.ChunkRef) error
	if r.OnStored != nil {
		onStored = func(refs []volimg.ChunkRef) error {
			out := make([]ChunkRef, len(refs))
			for i, k := range refs {
				out[i] = ChunkRef{Sha: Sha(k.Sha), Pack: Sha(k.Pack), Off: k.Off, Stored: k.Stored, FrameRaw: k.FrameRaw, At: k.At, Raw: k.Raw}
			}
			return r.OnStored(out)
		}
	}
	var prefetch []volimg.SHA
	for _, p := range r.Prefetch {
		prefetch = append(prefetch, volimg.SHA(p))
	}
	res, err := volimg.WriteChunked(ctx, volimg.ChunkedWrite{Org: r.Org, VolumeID: r.VolumeID, Upload: r.CommitID, Store: st, Shas: shas, Known: known,
		OnStored: onStored, Prefetch: prefetch, Keep: r.Seed,
		Plan: volimg.ChunkPlanIn{Blocks: blocks, Files: files, Dirty: r.Dirty,
			Read: func(off int64, p []byte) error { return r.Image.ReadAt(ctx, p, off) },
			Base: func(blk int64) (*volimg.Recipe, error) {
				if r.Base[blk].IsZero() {
					return nil, nil
				}
				rec, err := c.st.GetRecipe(ctx, r.Org, r.Base[blk].String())
				if errors.Is(err, volimg.ErrNotFound) {
					return nil, nil
				}
				if err == nil && r.ClaimBase {
					for _, p := range rec.Packs() {
						if cerr := st.ClaimPack(ctx, r.Org, p); cerr != nil {
							return nil, nil
						}
					}
				}
				return rec, err
			}}})
	out := ChunkedResult{Recipes: res.Recipes + len(prepared), Prepared: len(prepared), RawBlocks: res.RawBlocks, Packs: res.Packs, NewChunks: res.NewChunks,
		DedupChunks: res.DedupChunks, NewBytes: res.NewBytes, UploadedBytes: res.UploadedBytes}
	if res.Kept != nil {
		out.Seeded = map[int64][]byte{}
		for blk, rec := range res.Kept {
			out.Seeded[blk] = volimg.EncodeRecipe(rec)
		}
	}
	return out, err
}

// cutChunker fails its first write after the uploads, as a try that runs
// out of time before its recipes does.
type cutChunker struct {
	testChunker
	res []ChunkedResult
}

func (c *cutChunker) WriteChunked(ctx context.Context, r ChunkedReq) (ChunkedResult, error) {
	res, err := c.testChunker.WriteChunked(ctx, r)
	c.res = append(c.res, res)
	if err == nil && len(c.res) == 1 {
		err = context.DeadlineExceeded
	}
	return res, err
}

// filesIndex reports the files the test wrote, as pt-volfs would.
type filesIndex struct {
	fakeIndex
	mu    sync.Mutex
	files []FileExtents
}

func (x *filesIndex) Build(ctx context.Context, r IndexReq) (IndexResult, error) {
	res, err := x.fakeIndex.Build(ctx, r)
	if r.Files {
		x.mu.Lock()
		res.Files = append([]FileExtents(nil), x.files...)
		x.mu.Unlock()
	}
	return res, err
}

// A format 2 mount commits its changed blocks as recipes: none goes up
// whole, every block reads back (from the store, L1 emptied) as the guest
// wrote it, over several commits that change parts of blocks and files.
func TestChunkedCommitReadsBack(t *testing.T) {
	const size = 12 * BlockSize
	ctx := context.Background()
	m, cp, _ := newFastMount(t, size, true)
	ms := volimg.NewMemStore()
	ch := &testChunker{st: ms}
	idx := &filesIndex{fakeIndex: fakeIndex{pageBytes: 64}}
	m.d.cfg.Store, m.d.cfg.Chunks, m.d.cfg.Index = chunkStore{ms}, ch, idx
	m.st.Policy.Format = FormatChunked
	model := make([]byte, size)
	rng := rand.New(rand.NewSource(3))
	write := func(off int64, b []byte) {
		if err := m.writeAt(ctx, b, off); err != nil {
			t.Fatal(err)
		}
		copy(model[off:], b)
	}
	text := func(n int) []byte {
		var b bytes.Buffer
		for b.Len() < n {
			b.WriteString("token")
			b.WriteByte(byte('a' + rng.Intn(26)))
			b.WriteByte(' ')
		}
		return b.Bytes()[:n]
	}
	commit := func(round int) {
		t.Helper()
		e := takeEpoch(t, m)
		if _, err := m.commitEpoch(ctx, e); err != nil {
			t.Fatalf("round %d: %v", round, err)
		}
		last := cp.reqs[len(cp.reqs)-1]
		if last.Stats.UploadedBlocks == 0 && round == 0 {
			t.Fatalf("round %d stored nothing", round)
		}
		// Nothing went up whole: no format 1 block in the store.
		for _, blk := range m.ls.Load().base.Blocks {
			if blk.IsZero() {
				continue
			}
			if _, err := ms.GetRecipe(ctx, "org", blk.String()); err != nil {
				t.Fatalf("round %d: block %s has no recipe: %v", round, blk, err)
			}
		}
		// Read the whole image back with L1 empty: every block assembles.
		for _, s := range m.ls.Load().base.Blocks {
			if !s.IsZero() {
				m.d.l1.Evict("org", s.String())
			}
		}
		got := make([]byte, size)
		if err := m.readAt(ctx, got, 0); err != nil {
			t.Fatalf("round %d: read back: %v", round, err)
		}
		if !bytes.Equal(got, model) {
			for i := range got {
				if got[i] != model[i] {
					t.Fatalf("round %d: first difference at %d (block %d)", round, i, i/BlockSize)
				}
			}
		}
	}
	// Round 0: two files (one spanning blocks 2..4), and metadata in block 0.
	f1 := text(2*BlockSize + 12345)
	write(2*BlockSize, f1)
	f2 := text(70000)
	write(7*BlockSize+8192, f2)
	write(4096, text(3*4096))
	idx.files = []FileExtents{
		{Ino: 12, Extents: []FileExtent{{FileOff: 0, ImageOff: 2 * BlockSize, Len: int64(len(f1)+4095) &^ 4095}}},
		{Ino: 13, Extents: []FileExtent{{FileOff: 0, ImageOff: 7*BlockSize + 8192, Len: int64(len(f2)+4095) &^ 4095}}},
	}
	commit(0)
	// Round 1: an edit in the middle of f1 (one unit), a new copy of f2 in
	// another block (dedups to f2's chunks), a discard.
	write(3*BlockSize+4096*7, text(4096))
	write(10*BlockSize, f2)
	if err := m.zeroRange(ctx, 4096, 4096); err != nil {
		t.Fatal(err)
	}
	clear(model[4096 : 2*4096])
	idx.files = []FileExtents{
		{Ino: 12, Extents: []FileExtent{{FileOff: 0, ImageOff: 2 * BlockSize, Len: int64(len(f1)+4095) &^ 4095}}},
		{Ino: 14, Extents: []FileExtent{{FileOff: 0, ImageOff: 10 * BlockSize, Len: int64(len(f2)+4095) &^ 4095}}},
	}
	before := len(ch.reqs)
	commit(1)
	if len(ch.reqs) != before+1 {
		t.Fatal("the commit did not go through the chunk writer")
	}
	// Round 2: random small writes anywhere, no files reported.
	idx.files = nil
	for i := 0; i < 20; i++ {
		off := int64(rng.Intn(size - 8192))
		write(off, text(1+rng.Intn(8192)))
	}
	commit(2)
}

// A commit retried after a try that stored its chunks and then failed stores
// none of them again: the epoch keeps what each try stored.
func TestChunkedRetryReusesStoredChunks(t *testing.T) {
	const size = 4 * BlockSize
	ctx := context.Background()
	m, _, _ := newFastMount(t, size, true)
	ms := volimg.NewMemStore()
	ch := &cutChunker{testChunker: testChunker{st: ms}}
	m.d.cfg.Store, m.d.cfg.Chunks, m.d.cfg.Index = chunkStore{ms}, ch, &fakeIndex{pageBytes: 64}
	m.st.Policy.Format = FormatChunked
	data := make([]byte, 2*BlockSize)
	rand.New(rand.NewSource(5)).Read(data)
	if err := m.writeAt(ctx, data, BlockSize); err != nil {
		t.Fatal(err)
	}
	e := takeEpoch(t, m)
	if _, err := m.commitEpoch(ctx, e); err == nil {
		t.Fatal("the cut-off try committed")
	}
	if _, err := m.commitEpoch(ctx, e); err != nil {
		t.Fatal(err)
	}
	first, second := ch.res[0], ch.res[1]
	if first.NewChunks == 0 {
		t.Fatalf("first try %+v", first)
	}
	if second.NewChunks != 0 || second.DedupChunks < first.NewChunks {
		t.Fatalf("retry stored %d chunks again (first stored %d)", second.NewChunks, first.NewChunks)
	}
	got := make([]byte, len(data))
	if err := m.readAt(ctx, got, BlockSize); err != nil || !bytes.Equal(got, data) {
		t.Fatalf("read back: %v", err)
	}
}

// Without a chunk writer (a host that only reads format 2) the same mount
// commits whole blocks, and they read back too.
func TestChunkedPolicyWithoutWriter(t *testing.T) {
	const size = 4 * BlockSize
	ctx := context.Background()
	m, _, _ := newFastMount(t, size, true)
	ms := volimg.NewMemStore()
	m.d.cfg.Store = chunkStore{ms}
	m.st.Policy.Format = FormatChunked
	data := bytes.Repeat([]byte("whole "), 50000)
	if err := m.writeAt(ctx, data, BlockSize); err != nil {
		t.Fatal(err)
	}
	e := takeEpoch(t, m)
	if _, err := m.commitEpoch(ctx, e); err != nil {
		t.Fatal(err)
	}
	blk := m.ls.Load().base.Blocks[1]
	if ok, _ := ms.Has(ctx, "org", blk.String()); !ok {
		t.Fatal("a mount without a chunk writer did not store the block whole")
	}
}

// A format 1 mount moved to format 2 live (Mount.SetFormat): what it committed
// before stays whole, the next commit writes recipes, everything reads back,
// and the move is in state.json. It waits for a commit in flight, and never
// lowers or skips to format 3.
func TestSetFormatMovesALiveMount(t *testing.T) {
	const size = 6 * BlockSize
	ctx := context.Background()
	m, _, _ := newFastMount(t, size, true)
	ms := volimg.NewMemStore()
	ch := &testChunker{st: ms}
	m.d.cfg.Store, m.d.cfg.Chunks, m.d.cfg.Index = chunkStore{ms}, ch, &fakeIndex{pageBytes: 64}
	m.st.Policy.WriteBehind = true
	rng := rand.New(rand.NewSource(7))
	model := make([]byte, size)
	write := func(off int64, n int) {
		b := make([]byte, n)
		rng.Read(b)
		if err := m.writeAt(ctx, b, off); err != nil {
			t.Fatal(err)
		}
		copy(model[off:], b)
	}
	commit := func() {
		t.Helper()
		if _, err := m.commitEpoch(ctx, takeEpoch(t, m)); err != nil {
			t.Fatal(err)
		}
	}
	write(BlockSize, BlockSize)
	commit()
	old := m.ls.Load().base.Blocks[1]
	if ok, _ := ms.Has(ctx, "org", old.String()); !ok || len(ch.reqs) != 0 {
		t.Fatal("format 1 did not store its block whole")
	}

	// A commit in flight holds the move back; the caller's deadline ends the wait.
	m.commitMu.Lock()
	short, cancel := context.WithTimeout(ctx, 50*time.Millisecond)
	if _, err := m.SetFormat(short, FormatChunked, true); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("with a commit in flight: %v, want the deadline", err)
	}
	cancel()
	m.commitMu.Unlock()
	if m.st.Policy.Format != 0 {
		t.Fatal("a move that did not happen changed the policy")
	}
	if _, err := m.SetFormat(ctx, FormatPacked, false); err == nil {
		t.Fatal("format 3 set live")
	}
	if f, err := m.SetFormat(ctx, FormatChunked, true); err != nil || f != FormatChunked {
		t.Fatalf("SetFormat: %d %v", f, err)
	}
	if f, err := m.SetFormat(ctx, FormatChunked, false); err != nil || f != FormatChunked || !m.st.Policy.DenseRecipes {
		t.Fatalf("again: %d %v (idempotent, policy kept)", f, err)
	}
	if p := m.st.Policy; p.Format != FormatChunked || !p.DenseRecipes || p.WriteBehind {
		t.Fatalf("policy %+v", p)
	}
	var saved mountState
	if b, err := os.ReadFile(filepath.Join(m.dir, "state.json")); err != nil || json.Unmarshal(b, &saved) != nil || saved.Policy.Format != FormatChunked {
		t.Fatalf("state.json: format %d %v", saved.Policy.Format, err)
	}

	write(3*BlockSize+4096, 3*BlockSize/2)
	commit()
	if len(ch.reqs) == 0 {
		t.Fatal("the commit after the move did not go through the chunk writer")
	}
	for _, blk := range []int64{3, 4} {
		if _, err := ms.GetRecipe(ctx, "org", m.ls.Load().base.Blocks[blk].String()); err != nil {
			t.Fatalf("block %d after the move: %v", blk, err)
		}
	}
	if m.ls.Load().base.Blocks[1] != old {
		t.Fatal("an untouched whole block changed")
	}
	for _, s := range m.ls.Load().base.Blocks {
		if !s.IsZero() {
			m.d.l1.Evict("org", s.String())
		}
	}
	got := make([]byte, size)
	if err := m.readAt(ctx, got, 0); err != nil || !bytes.Equal(got, model) {
		t.Fatalf("read back across formats: %v", err)
	}
}

// A move to format 2 races nothing: guest reads, the write-behind's choice
// and commits run beside it (go test -race).
func TestSetFormatBesideReadsAndCommits(t *testing.T) {
	const size = 8 * BlockSize
	ctx := context.Background()
	m, _, _ := newFastMount(t, size, true)
	ms := volimg.NewMemStore()
	m.d.cfg.Store, m.d.cfg.Chunks, m.d.cfg.Index = chunkStore{ms}, &testChunker{st: ms}, &fakeIndex{pageBytes: 64}
	data := make([]byte, size)
	rand.New(rand.NewSource(9)).Read(data)
	if err := m.writeAt(ctx, data, 0); err != nil {
		t.Fatal(err)
	}
	stop := make(chan struct{})
	var wg sync.WaitGroup
	wg.Add(2)
	go func() { // guest reads
		defer wg.Done()
		buf := make([]byte, 4096)
		for i := 0; ; i++ {
			select {
			case <-stop:
				return
			default:
			}
			if err := m.readAt(ctx, buf, int64(i%(size/4096))*4096); err != nil {
				t.Error(err)
				return
			}
		}
	}()
	go func() { // the write-behind loop's look at the policy
		defer wg.Done()
		for {
			select {
			case <-stop:
				return
			default:
			}
			p := m.policy()
			_ = m.stageOK(p) || p.WriteBehind
		}
	}()
	for i := 0; i < 3; i++ {
		if err := m.writeAt(ctx, data[:4096], int64(i)*BlockSize); err != nil {
			t.Fatal(err)
		}
		if _, err := m.commitEpoch(ctx, takeEpoch(t, m)); err != nil {
			t.Fatal(err)
		}
		if i == 1 {
			if _, err := m.SetFormat(ctx, FormatChunked, false); err != nil {
				t.Fatal(err)
			}
		}
	}
	close(stop)
	wg.Wait()
	if m.policy().Format != FormatChunked {
		t.Fatal("the published policy does not show the move")
	}
}
