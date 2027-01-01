//go:build linux

package vold

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/binary"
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

// testRefs makes n refs in packs of per, numbered from first: the same
// arguments give the same refs.
func testRefs(first, n, per int) []ChunkRef {
	out := make([]ChunkRef, n)
	for i := range out {
		k := first + i
		var b [8]byte
		binary.LittleEndian.PutUint64(b[:], uint64(k))
		out[i] = ChunkRef{Sha: Sha(sha256.Sum256(b[:])), Off: uint64(k%per) * 4096, Stored: 4000, FrameRaw: 8192, At: 16, Raw: 4096}
		binary.LittleEndian.PutUint64(out[i].Pack[:], uint64(k/per)+1)
		out[i].Pack[31] = 0xaa
	}
	return out
}

// addPacks hands refs to j a pack at a time, as the uploads do.
func addPacks(j *chunkJournal, refs []ChunkRef) {
	for len(refs) > 0 {
		n := 1
		for n < len(refs) && refs[n].Pack == refs[0].Pack {
			n++
		}
		j.add(refs[:n])
		refs = refs[n:]
	}
}

func knownCount(j *chunkJournal, refs []ChunkRef) int {
	n := 0
	for _, r := range refs {
		if got, ok := j.known(r.Sha); ok {
			if got != r {
				panic("journal answered another ref")
			}
			n++
		}
	}
	return n
}

var testJournalHdr = journalHeader{Org: "org", VolumeID: "vol_fast", CommitID: "vc_1", Epoch: 2}

// writeJournal writes refs to a fresh journal in dir and returns its path.
func writeJournal(t *testing.T, dir string, refs []ChunkRef) string {
	t.Helper()
	j := newChunkJournal(dir, testJournalHdr)
	j.load()
	j.begin()
	addPacks(j, refs)
	j.end()
	j.close()
	return j.path
}

// recordEnds are the offsets at which each record of a journal ends.
func recordEnds(t *testing.T, path string, h journalHeader) (hdr int64, ends []int64) {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	hdr, err = readJournalHeader(bytes.NewReader(b), h)
	if err != nil {
		t.Fatal(err)
	}
	for off := hdr; off < int64(len(b)); {
		off += journalRecHdr + int64(binary.LittleEndian.Uint32(b[off:]))
		ends = append(ends, off)
	}
	return hdr, ends
}

// More than the old in-memory cap: every chunk a failed try stored is
// Known to the next, none stored again.
func TestEpochKnownBeyondCap(t *testing.T) {
	const n = 1<<20 + 50_000
	m, _, _ := newFastMount(t, 4*BlockSize, true)
	m.d.cfg.Store, m.d.cfg.Index = chunkStore{volimg.NewMemStore()}, &fakeIndex{pageBytes: 64}
	m.st.Policy.Format = FormatChunked
	var tries, missing int
	m.d.cfg.Chunks = chunkerFunc(func(ctx context.Context, r ChunkedReq) (ChunkedResult, error) {
		tries++
		if tries == 1 {
			for i := 0; i < n; i += 512 {
				if err := r.OnStored(testRefs(i, min(512, n-i), 512)); err != nil {
					return ChunkedResult{}, err
				}
			}
			return ChunkedResult{}, context.DeadlineExceeded
		}
		for i := 0; i < n; i += 4096 {
			for _, ref := range testRefs(i, min(4096, n-i), 512) {
				if got, ok := r.Known(ref.Sha); !ok || got != ref {
					missing++
				}
			}
		}
		return ChunkedResult{}, nil
	})
	if err := m.writeAt(context.Background(), bytes.Repeat([]byte{7}, 4096), BlockSize); err != nil {
		t.Fatal(err)
	}
	e := takeEpoch(t, m)
	if _, err := m.commitEpoch(context.Background(), e); err == nil {
		t.Fatal("the cut-off try committed")
	}
	if _, err := m.commitEpoch(context.Background(), e); err != nil {
		t.Fatal(err)
	}
	if missing != 0 {
		t.Fatalf("the retry missed %d of the %d chunks the first try stored", missing, n)
	}
	waitJournalGone(t, journalPath(m.dir, e.id))
}

// waitJournalGone waits for a landed commit's journal to be removed. The
// merge into the base retires the epoch in the background, and that removal
// can have taken the journal off the epoch (so the commit's own drop finds
// nothing to do) without having deleted the file yet when commitEpoch returns.
func waitJournalGone(t *testing.T, path string) {
	t.Helper()
	waitUntil(t, "the landed commit's journal to be removed", func() bool {
		_, err := os.Stat(path)
		return os.IsNotExist(err)
	})
}

type chunkerFunc func(context.Context, ChunkedReq) (ChunkedResult, error)

func (f chunkerFunc) WriteChunked(ctx context.Context, r ChunkedReq) (ChunkedResult, error) {
	return f(ctx, r)
}

// claimStore is a MemStore that fails PutPack after ok packs, and counts
// pack PUTs and claims.
type claimStore struct {
	*volimg.MemStore
	ok     atomic.Int64 // <0: no limit
	puts   atomic.Int64
	mu     sync.Mutex
	claims map[volimg.SHA]int
}

func newClaimStore(ms *volimg.MemStore, ok int64) *claimStore {
	s := &claimStore{MemStore: ms, claims: map[volimg.SHA]int{}}
	s.ok.Store(ok)
	return s
}

func (s *claimStore) PutPack(ctx context.Context, org string, sha volimg.SHA, body []byte) error {
	if ok := s.ok.Load(); ok >= 0 && s.puts.Add(1) > ok {
		return errors.New("503 slow down")
	} else if ok < 0 {
		s.puts.Add(1)
	}
	return s.MemStore.PutPack(ctx, org, sha, body)
}

func (s *claimStore) ClaimPack(ctx context.Context, org string, sha volimg.SHA) error {
	s.mu.Lock()
	s.claims[sha]++
	s.mu.Unlock()
	return s.MemStore.ClaimPack(ctx, org, sha)
}

// restartCase is one run of TestEpochKnownSurvivesRestart.
type restartCase struct {
	tear     int64 // bytes cut off the journal's end before the restart
	flipRec  int   // >0: a byte of this record (1-based) is flipped
	capBytes int64 // >0: journalMaxBytes for the first try
}

// runRestart commits 64 MiB of new data: the first try stores some of its
// packs and fails, the daemon "restarts" (the mount is loaded again from
// its directory, and the store has claimed nothing), and the retry lands.
// It returns the journal's chunks from the first try, the chunks the retry
// stored, and what it claimed.
func runRestart(t *testing.T, c restartCase) {
	const size = 72 * BlockSize
	ctx := context.Background()
	m, _, _ := newFastMount(t, size, true)
	ms := volimg.NewMemStore()
	idx := &filesIndex{fakeIndex: fakeIndex{pageBytes: 64}}
	m.d.cfg.Store, m.d.cfg.Index = chunkStore{ms}, idx
	m.st.Policy.Format = FormatChunked
	data := make([]byte, 64*BlockSize)
	rand.New(rand.NewSource(11)).Read(data)
	if err := m.writeAt(ctx, data, 4*BlockSize); err != nil {
		t.Fatal(err)
	}
	idx.files = []FileExtents{{Ino: 12, Extents: []FileExtent{{FileOff: 0, ImageOff: 4 * BlockSize, Len: int64(len(data))}}}}

	// A cold write of the same data, for the total.
	cold := &testChunker{st: volimg.NewMemStore()}
	coldM, _, _ := newFastMount(t, size, true)
	coldM.d.cfg.Store, coldM.d.cfg.Chunks, coldM.d.cfg.Index = chunkStore{cold.st}, cold, idx
	coldM.st.Policy.Format = FormatChunked
	if err := coldM.writeAt(ctx, data, 4*BlockSize); err != nil {
		t.Fatal(err)
	}
	cut := &cutChunker{}
	coldM.d.cfg.Chunks = cut
	cut.testChunker = testChunker{st: cold.st}
	if _, err := coldM.commitEpoch(ctx, takeEpoch(t, coldM)); err == nil {
		t.Fatal("cut chunker committed")
	}
	total := cut.res[0].NewChunks

	if c.capBytes > 0 {
		old := journalMaxBytes
		journalMaxBytes = c.capBytes
		defer func() { journalMaxBytes = old }()
	}
	first := newClaimStore(ms, 3)
	m.d.cfg.Chunks = &testChunker{st: ms, store: first}
	e := takeEpoch(t, m)
	if _, err := m.commitEpoch(ctx, e); err == nil {
		t.Fatal("the first try committed")
	}
	jp := journalPath(m.dir, e.id)
	hdr, ends := recordEnds(t, jp, journalHeader{Org: "org", VolumeID: "vol_fast", CommitID: e.commitID, Epoch: e.id})
	if len(ends) == 0 {
		t.Fatal("the first try journaled nothing")
	}
	if c.capBytes > 0 {
		journalMaxBytes = 1 << 30
		if len(ends) >= 3 {
			t.Fatalf("a journal capped at %d bytes took all %d records", c.capBytes, len(ends))
		}
	}
	perRec := func(k int) int { // chunks in records [0, k)
		if k == 0 {
			return 0
		}
		return int((ends[k-1] - hdr - int64(k)*(journalRecHdr+journalPackHdr)) / journalEntry)
	}
	keep := len(ends)
	if c.tear > 0 {
		st, _ := os.Stat(jp)
		if err := os.Truncate(jp, st.Size()-c.tear); err != nil {
			t.Fatal(err)
		}
		keep--
	}
	if c.flipRec > 0 {
		b, _ := os.ReadFile(jp)
		at := hdr
		if c.flipRec > 1 {
			at = ends[c.flipRec-2]
		}
		b[at+journalRecHdr+50] ^= 0xff
		if err := os.WriteFile(jp, b, 0o600); err != nil {
			t.Fatal(err)
		}
		keep = c.flipRec - 1
	}
	reused := perRec(keep)

	// The restart: the mount comes back from its directory, its store
	// has claimed no pack.
	m.closeFiles()
	if err := writeFileDurable(filepath.Join(m.dir, "base.bin"), m.ls.Load().base.marshal()); err != nil {
		t.Fatal(err)
	}
	got, err := m.d.load(m.dir)
	if err != nil {
		t.Fatal(err)
	}
	defer got.closeFiles()
	var e2 *epoch
	for _, f := range got.ls.Load().frozen {
		if f.id == e.id {
			e2 = f
		}
	}
	if e2 == nil || e2.commitID != e.commitID {
		t.Fatalf("the epoch came back as %+v", e2)
	}
	second := newClaimStore(ms, -1)
	ch := &cutChunker{testChunker: testChunker{st: ms, store: second}}
	ch.res = []ChunkedResult{{}} // no cut
	m.d.cfg.Chunks = ch
	if _, err := got.commitEpoch(ctx, e2); err != nil {
		t.Fatal(err)
	}
	res := ch.res[1]
	if res.NewChunks != total-reused {
		t.Fatalf("the retry stored %d chunks, want %d (%d in all, %d journaled and kept)", res.NewChunks, total-reused, total, reused)
	}
	if res.DedupChunks < reused {
		t.Fatalf("the retry counts %d reused chunks, want at least %d", res.DedupChunks, reused)
	}
	// Every pack the retry reused was claimed by its own store, once.
	if len(second.claims) == 0 && reused > 0 {
		t.Fatal("the retry reused chunks without claiming a pack")
	}
	for p, n := range second.claims {
		if n != 1 {
			t.Fatalf("pack %s claimed %d times", p, n)
		}
	}
	if want := keep; len(second.claims) < want {
		t.Fatalf("%d packs claimed, want every one of the %d the journal kept", len(second.claims), want)
	}
	// It reads back, from the store, as written.
	for _, s := range got.ls.Load().base.Range(0, got.ls.Load().base.NBlocks()) {
		if !s.IsZero() {
			got.d.l1.Evict("org", s.String())
		}
	}
	buf := make([]byte, len(data))
	if err := got.readAt(ctx, buf, 4*BlockSize); err != nil || !bytes.Equal(buf, data) {
		t.Fatalf("read back: %v", err)
	}
	waitJournalGone(t, jp)
	t.Logf("%d chunks; first try journaled %d records, %d chunks kept; retry stored %d, claimed %d packs",
		total, len(ends), reused, res.NewChunks, len(second.claims))
}

// A retry after a restart stores only what no earlier try stored, claims
// each pack it reuses in its own process first, and the data reads back.
func TestEpochKnownSurvivesRestart(t *testing.T) { runRestart(t, restartCase{}) }

// The trust a reuse rests on resets with the process: a replayed ref is
// used only after this process's store claimed its pack (a HEAD, a refresh
// or a restore), so PackTrustedFor + commitCap still bounds it.
func TestCommitCapKeepsTheGCMarginAcrossRestart(t *testing.T) {
	TestCommitCapKeepsTheGCMargin(t)
	runRestart(t, restartCase{})
}

// A torn tail loses only its last record, a bad CRC everything from its
// record on, a capped journal what it did not take; each commit is right.
func TestJournalTornTailCommit(t *testing.T)    { runRestart(t, restartCase{tear: 100}) }
func TestJournalBadCRCCommit(t *testing.T)      { runRestart(t, restartCase{flipRec: 2}) }
func TestJournalCapFallbackCommit(t *testing.T) { runRestart(t, restartCase{capBytes: 25000}) }

func TestJournalTornTail(t *testing.T) {
	dir := t.TempDir()
	refs := testRefs(0, 2000, 100)
	path := writeJournal(t, dir, refs)
	whole, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	hdr, ends := recordEnds(t, path, testJournalHdr)
	rng := rand.New(rand.NewSource(1))
	for i := 0; i < 200; i++ {
		cut := rng.Int63n(int64(len(whole)) + 1)
		if err := os.WriteFile(path, whole[:cut], 0o600); err != nil {
			t.Fatal(err)
		}
		recs, end := 0, hdr
		for _, e := range ends {
			if e <= cut {
				recs, end = recs+1, e
			}
		}
		j := newChunkJournal(dir, testJournalHdr)
		j.load()
		if got := knownCount(j, refs); got != recs*100 {
			t.Fatalf("cut at %d: %d chunks known, want %d", cut, got, recs*100)
		}
		j.close()
		st, err := os.Stat(path)
		switch {
		case cut < hdr:
			if !os.IsNotExist(err) {
				t.Fatalf("cut at %d inside the header: the journal was kept", cut)
			}
		case err != nil || st.Size() != end:
			t.Fatalf("cut at %d: file is %v bytes (%v), want %d", cut, st, err, end)
		}
	}
}

func TestJournalBadCRCMidFile(t *testing.T) {
	dir := t.TempDir()
	refs := testRefs(0, 1000, 100)
	path := writeJournal(t, dir, refs)
	_, ends := recordEnds(t, path, testJournalHdr)
	b, _ := os.ReadFile(path)
	b[ends[3]+journalRecHdr+40+300] ^= 1 // in record 5's entries
	if err := os.WriteFile(path, b, 0o600); err != nil {
		t.Fatal(err)
	}
	j := newChunkJournal(dir, testJournalHdr)
	j.load()
	defer j.close()
	if got := knownCount(j, refs[:400]); got != 400 {
		t.Fatalf("%d of the 400 chunks before the bad record known", got)
	}
	if got := knownCount(j, refs[400:]); got != 0 {
		t.Fatalf("%d chunks from the bad record on known", got)
	}
	if st, _ := os.Stat(path); st.Size() != ends[3] {
		t.Fatalf("file is %d bytes, want it cut to %d", st.Size(), ends[3])
	}
	// What follows goes after the last good record.
	j.begin()
	addPacks(j, refs[400:500])
	j.end()
	j.close()
	j2 := newChunkJournal(dir, testJournalHdr)
	j2.load()
	defer j2.close()
	if got := knownCount(j2, refs[:500]); got != 500 {
		t.Fatalf("after an append: %d of 500 known", got)
	}
}

func TestJournalHeaderMismatch(t *testing.T) {
	refs := testRefs(0, 300, 100)
	other := func(f func(*journalHeader)) journalHeader { h := testJournalHdr; f(&h); return h }
	cases := map[string]func(path string) journalHeader{
		"commit":  func(string) journalHeader { return other(func(h *journalHeader) { h.CommitID = "vc_2" }) },
		"volume":  func(string) journalHeader { return other(func(h *journalHeader) { h.VolumeID = "vol_other" }) },
		"org":     func(string) journalHeader { return other(func(h *journalHeader) { h.Org = "org2" }) },
		"epoch":   func(string) journalHeader { return other(func(h *journalHeader) { h.Epoch = 3 }) },
		"version": func(p string) journalHeader { patch(t, p, 8, 2); return testJournalHdr },
		"garbage": func(p string) journalHeader {
			_ = os.WriteFile(p, bytes.Repeat([]byte("garbage!"), 100), 0o600)
			return testJournalHdr
		},
	}
	for name, mk := range cases {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			path := writeJournal(t, dir, refs)
			h := mk(path)
			j := &chunkJournal{path: path, hdr: h}
			j.load()
			if got := knownCount(j, refs); got != 0 {
				t.Fatalf("%d chunks reused from a journal of another commit", got)
			}
			if _, err := os.Stat(path); !os.IsNotExist(err) {
				t.Fatal("the foreign journal was kept")
			}
			// Its own journal replaces it.
			j.begin()
			addPacks(j, refs[:100])
			j.end()
			j.close()
			j2 := &chunkJournal{path: path, hdr: h}
			j2.load()
			defer j2.close()
			if got := knownCount(j2, refs); got != 100 {
				t.Fatalf("the new journal holds %d of 100", got)
			}
		})
	}
}

func patch(t *testing.T, path string, at int, v byte) {
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	b[at] = v
	if err := os.WriteFile(path, b, 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestJournalCapFallback(t *testing.T) {
	old := journalMaxBytes
	defer func() { journalMaxBytes = old }()
	refs := testRefs(0, 1000, 100)
	rec := int64(journalRecHdr + journalPackHdr + 100*journalEntry)
	hdr := int64(len(testJournalHdr.encode(0)))
	journalMaxBytes = hdr + 3*rec
	dir := t.TempDir()
	j := newChunkJournal(dir, testJournalHdr)
	j.begin()
	addPacks(j, refs)
	j.end()
	defer j.close()
	if got := knownCount(j, refs); got != 300 {
		t.Fatalf("%d known past the cap, want the 300 it took", got)
	}
	if !j.full {
		t.Fatal("the journal did not say it was full")
	}
	if st, _ := os.Stat(j.path); st.Size() != journalMaxBytes {
		t.Fatalf("journal is %d bytes, cap %d", st.Size(), journalMaxBytes)
	}
}

// The journal goes with its epoch: once the commit lands, when the epoch is
// removed, and with a discarded mount; never a later mount's at the same
// path; and a mount open removes those no epoch can use.
func TestJournalLifecycle(t *testing.T) {
	refs := testRefs(0, 200, 100)
	for _, replace := range []bool{false, true} {
		name := "refused-remove"
		if replace {
			name = "refused-samefile"
		}
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			path := writeJournal(t, dir, refs)
			j := newChunkJournal(dir, testJournalHdr)
			j.memory = func(n int64) error { return volimg.ErrWalkBusy }
			if err := j.load(); !errors.Is(err, volimg.ErrWalkBusy) {
				t.Fatalf("replay error %v, want admission refusal", err)
			}
			j.unload()
			if replace {
				if err := os.Remove(path); err != nil {
					t.Fatal(err)
				}
				writeJournal(t, dir, refs[:100])
			}
			j.remove()
			_, err := os.Stat(path)
			if replace && err != nil || !replace && !os.IsNotExist(err) {
				t.Fatalf("refused epoch cleanup: replacement=%v stat=%v", replace, err)
			}
		})
	}
	t.Run("remove", func(t *testing.T) {
		dir := t.TempDir()
		e, err := openEpoch(dir, 2, 4*BlockSize)
		if err != nil {
			t.Fatal(err)
		}
		e.journal = newChunkJournal(dir, testJournalHdr)
		e.journal.begin()
		addPacks(e.journal, refs)
		e.journal.end()
		e.remove(dir)
		if _, err := os.Stat(journalPath(dir, 2)); !os.IsNotExist(err) {
			t.Fatal("the removed epoch kept its journal")
		}
	})
	t.Run("unread", func(t *testing.T) {
		dir := t.TempDir()
		writeJournal(t, dir, refs)
		e, err := openEpoch(dir, 2, 4*BlockSize)
		if err != nil {
			t.Fatal(err)
		}
		e.remove(dir)
		if _, err := os.Stat(journalPath(dir, 2)); !os.IsNotExist(err) {
			t.Fatal("an epoch removed without a try kept the journal it opened with")
		}
	})
	t.Run("samefile", func(t *testing.T) {
		dir := t.TempDir()
		e, err := openEpoch(dir, 2, 4*BlockSize)
		if err != nil {
			t.Fatal(err)
		}
		e.journal = newChunkJournal(dir, testJournalHdr)
		e.journal.begin()
		addPacks(e.journal, refs)
		e.journal.end()
		// A later mount in the same directory made epoch 2 again, and its
		// journal, before the old epoch's deferred removal ran.
		_ = os.Remove(journalPath(dir, 2))
		later := writeJournal(t, dir, refs[:100])
		e.remove(dir)
		if _, err := os.Stat(later); err != nil {
			t.Fatal("an old epoch's removal deleted a later mount's journal")
		}
	})
	t.Run("janitor", func(t *testing.T) {
		dir := t.TempDir()
		writeJournal(t, dir, refs) // epoch 2, vc_1
		h9 := testJournalHdr
		h9.Epoch = 9
		j := newChunkJournal(dir, h9)
		j.begin()
		addPacks(j, refs)
		j.end()
		j.close()
		h4 := testJournalHdr
		h4.Epoch, h4.CommitID = 4, "vc_old"
		j = newChunkJournal(dir, h4)
		j.begin()
		addPacks(j, refs)
		j.end()
		j.close()
		cleanJournals(dir, "org", "vol_fast", []epochRec{{E: 2, State: epFrozen, CommitID: "vc_1"}, {E: 4, State: epFrozen, CommitID: "vc_new"}, {E: 5, State: epActive}})
		for id, want := range map[int]bool{2: true, 4: false, 9: false} {
			_, err := os.Stat(journalPath(dir, id))
			if (err == nil) != want {
				t.Fatalf("epoch-%d.chunks kept = %v, want %v", id, err == nil, want)
			}
		}
	})
	t.Run("discard", func(t *testing.T) {
		m, _, _ := newFastMount(t, 4*BlockSize, true)
		m.d.cfg.Store, m.d.cfg.Index = chunkStore{volimg.NewMemStore()}, &fakeIndex{pageBytes: 64}
		m.d.cfg.Chunks = chunkerFunc(func(_ context.Context, r ChunkedReq) (ChunkedResult, error) {
			if err := r.OnStored(refs[:100]); err != nil {
				return ChunkedResult{}, err
			}
			return ChunkedResult{}, context.DeadlineExceeded
		})
		m.st.Policy.Format = FormatChunked
		if err := m.writeAt(context.Background(), bytes.Repeat([]byte{9}, 8192), BlockSize); err != nil {
			t.Fatal(err)
		}
		e := takeEpoch(t, m)
		if _, err := m.commitEpoch(context.Background(), e); err == nil {
			t.Fatal("the failing try committed")
		}
		jp := journalPath(m.dir, e.id)
		if _, err := os.Stat(jp); err != nil {
			t.Fatalf("the failed try left no journal: %v", err)
		}
		m.startLoop()
		if err := m.Close(context.Background(), CloseOpts{Discard: true}); err != nil {
			t.Fatal(err)
		}
		for i := 0; i < 200; i++ {
			if _, err := os.Stat(jp); os.IsNotExist(err) {
				return
			}
			time.Sleep(10 * time.Millisecond)
		}
		t.Fatal("a discarded mount kept its journal")
	})
}

// A commit that lands on its first try leaves no journal, and one that
// stores nothing never makes one.
func TestSmallCommitNoJournal(t *testing.T) {
	ctx := context.Background()
	m, _, _ := newFastMount(t, 4*BlockSize, true)
	ms := volimg.NewMemStore()
	m.d.cfg.Store, m.d.cfg.Index = chunkStore{ms}, &fakeIndex{pageBytes: 64}
	m.st.Policy.Format = FormatChunked
	noJournal := func(when string) {
		t.Helper()
		if p, _ := filepath.Glob(filepath.Join(m.dir, "*.chunks")); len(p) > 0 {
			t.Fatalf("%s: %v left", when, p)
		}
	}
	m.d.cfg.Chunks = &testChunker{st: ms}
	if err := m.writeAt(ctx, bytes.Repeat([]byte("small "), 3000), BlockSize); err != nil {
		t.Fatal(err)
	}
	if _, err := m.commitEpoch(ctx, takeEpoch(t, m)); err != nil {
		t.Fatal(err)
	}
	noJournal("a first-try commit")
	m.d.cfg.Chunks = chunkerFunc(func(context.Context, ChunkedReq) (ChunkedResult, error) {
		return ChunkedResult{}, errors.New("catalog down")
	})
	if err := m.writeAt(ctx, bytes.Repeat([]byte("other "), 3000), 2*BlockSize); err != nil {
		t.Fatal(err)
	}
	if _, err := m.commitEpoch(ctx, takeEpoch(t, m)); err == nil {
		t.Fatal("the failing writer committed")
	}
	noJournal("a try that stored nothing")
}

// A refused debit is rolled back; allocations and releases use the real
// host pool rather than a test-only byte limit.
func journalPoolMemory(observe func(int64)) func(context.Context, int64) error {
	return func(ctx context.Context, n int64) error {
		if n < 0 {
			volimg.ReleaseHeld(ctx, -n)
		} else if err := volimg.ChargeHeld(ctx, n); err != nil {
			volimg.ReleaseHeld(ctx, n)
			return err
		}
		if observe != nil {
			observe(n)
		}
		return nil
	}
}
func journalPoolHold(ctx context.Context, r HoldReq) (context.Context, func() int64, error) {
	return volimg.WithCommitHold(ctx, r.Since, r.Need, r.Blocks)
}

// epochJournalMem reads the journal under jmu: a background retire can nil it.
func epochJournalMem(e *epoch) int64 {
	e.jmu.Lock()
	j := e.journal
	e.jmu.Unlock()
	if j == nil {
		return 0
	}
	return j.memBytes()
}
func journalPeak(current, peak *atomic.Int64, n int64) {
	u := current.Add(n)
	for old := peak.Load(); u > old && !peak.CompareAndSwap(old, u); old = peak.Load() {
	}
}

// A failed try keeps its physical records, but no journal memory may remain
// when the attempt's hold is released. The complete retry must read back.
func TestJournalHoldAccounting(t *testing.T) {
	ctx := context.Background()
	m, cp, _ := newFastMount(t, 4*BlockSize, true)
	ms := volimg.NewMemStore()
	m.d.cfg.Store, m.d.cfg.Index = chunkStore{ms}, &fakeIndex{pageBytes: 64}
	m.d.cfg.Chunks = &cutChunker{testChunker: testChunker{st: ms}}
	m.st.Policy.Format = FormatChunked
	var current, peak atomic.Int64
	var e *epoch
	m.d.cfg.Hold = func(ctx context.Context, r HoldReq) (context.Context, func() int64, error) {
		hctx, release, err := journalPoolHold(ctx, r)
		return hctx, func() int64 {
			if current.Load() != 0 || epochJournalMem(e) != 0 {
				t.Error("journal still owns memory when hold releases")
			}
			return release()
		}, err
	}
	m.d.cfg.JournalMemory = journalPoolMemory(func(n int64) { journalPeak(&current, &peak, n) })
	data := make([]byte, 2*BlockSize)
	rand.New(rand.NewSource(5)).Read(data)
	if err := m.writeAt(ctx, data, BlockSize); err != nil {
		t.Fatal(err)
	}
	e = takeEpoch(t, m)
	if _, err := m.commitEpoch(ctx, e); err == nil {
		t.Fatal("cut-off try committed")
	}
	if len(cp.reqs) != 0 || current.Load() != 0 || e.journal.memBytes() != 0 {
		t.Fatal("failed try submitted or retained journal memory")
	}
	if _, err := os.Stat(journalPath(m.dir, e.id)); err != nil {
		t.Fatal("failed try lost journal", err)
	}
	if _, err := m.commitEpoch(ctx, e); err != nil {
		t.Fatal(err)
	}
	if peak.Load() < journalFlushBytes || e.holdNeed < peak.Load() {
		t.Fatalf("peak %d not covered by holdNeed %d", peak.Load(), e.holdNeed)
	}
	got := make([]byte, len(data))
	if err := m.readAt(ctx, got, BlockSize); err != nil || !bytes.Equal(got, data) {
		t.Fatalf("readback: %v", err)
	}
}

// Several pending epochs have real CRC journal files. A busy pool must
// refuse replay before large allocations, preserve each file byte-for-byte
// and release partial indexes. A later admitted retry reuses every record.
func TestJournalReplayAdmissionRetainsPendingEpochs(t *testing.T) {
	beforePool := volimg.MaxWalkBytes()
	defer volimg.SetMaxWalkBytes(beforePool)
	const count = 1 << 17
	type pending struct {
		m    *Mount
		e    *epoch
		cp   *fastCP
		hash [32]byte
	}
	var all []pending
	for k := 0; k < 3; k++ {
		m, cp, _ := newFastMount(t, 4*BlockSize, true)
		m.st.Policy.Format = FormatChunked
		m.d.cfg.Store, m.d.cfg.Index = chunkStore{volimg.NewMemStore()}, &fakeIndex{pageBytes: 64}
		if err := m.writeAt(context.Background(), bytes.Repeat([]byte{byte(k + 1)}, 4096), BlockSize); err != nil {
			t.Fatal(err)
		}
		e := takeEpoch(t, m)
		j := m.journal(e)
		j.begin()
		for i := 0; i < count; i += 512 {
			if err := j.add(testRefs(i, min(512, count-i), 512)); err != nil {
				t.Fatal(err)
			}
		}
		j.end()
		j.unload()
		b, err := os.ReadFile(j.path)
		if err != nil {
			t.Fatal(err)
		}
		all = append(all, pending{m, e, cp, sha256.Sum256(b)})
	}
	volimg.SetMaxWalkBytes(16 << 20)
	blockCtx, unblock, err := volimg.WithCommitHold(context.Background(), time.Now().Add(-time.Hour), 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	volimg.KeepHeld(blockCtx, 512<<20)
	defer unblock()
	baseline := volimg.HeldNow()
	var calls, current, peak atomic.Int64
	var wg sync.WaitGroup
	errs := make(chan error, len(all))
	for _, p := range all {
		p.m.d.cfg.Hold = journalPoolHold
		p.m.d.cfg.JournalMemory = journalPoolMemory(func(n int64) { journalPeak(&current, &peak, n) })
		p.m.d.cfg.Chunks = chunkerFunc(func(context.Context, ChunkedReq) (ChunkedResult, error) {
			calls.Add(1)
			return ChunkedResult{}, errors.New("unexpected writer")
		})
		wg.Add(1)
		go func(p pending) { defer wg.Done(); _, err := p.m.commitEpoch(context.Background(), p.e); errs <- err }(p)
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		if !errors.Is(err, volimg.ErrWalkBusy) {
			t.Fatalf("replay error %v, want retryable memory refusal", err)
		}
	}
	if calls.Load() != 0 || current.Load() != 0 || volimg.HeldNow() != baseline {
		t.Fatalf("refused replay reached writer or leaked RAM: calls=%d journal=%d pool=%d", calls.Load(), current.Load(), volimg.HeldNow())
	}
	if peak.Load() >= 16<<20 {
		t.Fatalf("refused replays reserved %d bytes", peak.Load())
	}
	for _, p := range all {
		b, err := os.ReadFile(journalPath(p.m.dir, p.e.id))
		if err != nil || sha256.Sum256(b) != p.hash {
			t.Fatal("refusal changed persisted records", err)
		}
		if p.e.journal.memBytes() != 0 || len(p.cp.reqs) != 0 {
			t.Fatal("refused epoch retained RAM or submitted")
		}
	}
	unblock()
	volimg.SetMaxWalkBytes(beforePool)
	inspected := errors.New("fixture inspected journal; stop before submit")
	for _, p := range all {
		p.m.d.cfg.Chunks = chunkerFunc(func(_ context.Context, r ChunkedReq) (ChunkedResult, error) {
			for i := 0; i < count; i += 512 {
				for _, ref := range testRefs(i, min(512, count-i), 512) {
					if got, ok := r.Known(ref.Sha); !ok || got != ref {
						return ChunkedResult{}, errors.New("persisted chunk missing after admission")
					}
				}
			}
			return ChunkedResult{}, inspected
		})
		if _, err := p.m.commitEpoch(context.Background(), p.e); !errors.Is(err, inspected) {
			t.Fatal("admitted retry lost journal reuse", err)
		}
		if p.e.journal.memBytes() != 0 || current.Load() != 0 {
			t.Fatal("admitted retry retained RAM")
		}
	}
}

// Refusing index growth after buffering a whole pack must keep that record
// on disk, including entries whose index was not yet admitted. This drives
// the real pool's small-commit slack while an older hold owns the pool.
func TestJournalIndexRefusalKeepsBufferedPack(t *testing.T) {
	beforePool := volimg.MaxWalkBytes()
	defer volimg.SetMaxWalkBytes(beforePool)
	volimg.SetMaxWalkBytes(48 << 20)
	blockCtx, unblock, err := volimg.WithCommitHold(context.Background(), time.Now().Add(-time.Hour), 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	volimg.KeepHeld(blockCtx, 512<<20)
	defer unblock()
	hctx, release, err := volimg.WithCommitHold(context.Background(), time.Now(), 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer release()
	j := newChunkJournal(t.TempDir(), testJournalHdr)
	defer j.close()
	j.memory = func(n int64) error { return journalPoolMemory(nil)(hctx, n) }
	attempted := 0
	for first := 0; first < 1<<18; first += 512 {
		attempted = first + 512
		err = j.add(testRefs(first, 512, 512))
		if err != nil {
			break
		}
	}
	if !errors.Is(err, volimg.ErrWalkBusy) {
		t.Fatalf("add error %v, want retryable index refusal", err)
	}
	if j.n >= attempted || j.size == 0 {
		t.Fatalf("refusal did not interrupt index growth: indexed=%d attempted=%d", j.n, attempted)
	}
	j.end()
	_, ends := recordEnds(t, j.path, j.hdr)
	if len(ends)*512 != attempted {
		t.Fatalf("persisted %d entries, want the whole buffered pack through %d", len(ends)*512, attempted)
	}
	j.unload()
	release()
	unblock()
	if j.memBytes() != 0 {
		t.Fatal("journal retained its refused attempt's RAM")
	}
	volimg.SetMaxWalkBytes(beforePool)
	hctx, releaseRetry, err := volimg.WithCommitHold(context.Background(), time.Now(), 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer releaseRetry()
	j.memory = func(n int64) error { return journalPoolMemory(nil)(hctx, n) }
	if err := j.load(); err != nil {
		t.Fatal(err)
	}
	for first := 0; first < attempted; first += 512 {
		refs := testRefs(first, 512, 512)
		if got := knownCount(j, refs); got != len(refs) {
			t.Fatalf("retry reused %d of pack %d's %d chunks", got, first/512, len(refs))
		}
	}
	j.unload()
}

// A memory refusal after an actual pack PUT must reach commitEpoch before
// submit. Restoring capacity allows exactly one complete, readable commit.
func TestJournalMemoryRefusalCannotPublish(t *testing.T) {
	beforePool := volimg.MaxWalkBytes()
	defer volimg.SetMaxWalkBytes(beforePool)
	volimg.SetMaxWalkBytes(4 << 20)
	m, cp, _ := newFastMount(t, 4*BlockSize, true)
	ms := volimg.NewMemStore()
	m.d.cfg.Store, m.d.cfg.Index = chunkStore{ms}, &fakeIndex{pageBytes: 64}
	m.d.cfg.Chunks = &testChunker{st: ms}
	m.st.Policy.Format = FormatChunked
	m.d.cfg.Hold = journalPoolHold
	m.d.cfg.JournalMemory = journalPoolMemory(nil)
	data := make([]byte, 2*BlockSize)
	rand.New(rand.NewSource(72)).Read(data)
	if err := m.writeAt(context.Background(), data, BlockSize); err != nil {
		t.Fatal(err)
	}
	e := takeEpoch(t, m)
	if _, err := m.commitEpoch(context.Background(), e); !errors.Is(err, volimg.ErrWalkBusy) {
		t.Fatalf("write error %v, want memory refusal", err)
	}
	if len(cp.reqs) != 0 || e.journal.memBytes() != 0 {
		t.Fatal("refused write submitted or kept RAM")
	}
	volimg.SetMaxWalkBytes(beforePool)
	if _, err := m.commitEpoch(context.Background(), e); err != nil {
		t.Fatal(err)
	}
	if len(cp.reqs) != 1 {
		t.Fatal("retry did not submit exactly one complete commit")
	}
	for _, s := range m.ls.Load().base.Range(0, m.ls.Load().base.NBlocks()) {
		if !s.IsZero() {
			m.d.l1.Evict("org", s.String())
		}
	}
	got := make([]byte, len(data))
	if err := m.readAt(context.Background(), got, BlockSize); err != nil || !bytes.Equal(got, data) {
		t.Fatalf("retry readback: %v", err)
	}
}

// A landed commit drops its epoch's journal while the epoch's removal,
// which runs once the retired layer sets drain, may drop it too.
func TestJournalDropRacesEpochRemoval(t *testing.T) {
	refs := testRefs(0, 1000, 100)
	for i := 0; i < 20; i++ {
		dir := t.TempDir()
		e, err := openEpoch(dir, 2, 4*BlockSize)
		if err != nil {
			t.Fatal(err)
		}
		e.journal = newChunkJournal(dir, testJournalHdr)
		e.journal.begin()
		addPacks(e.journal, refs)
		e.journal.end()
		start := make(chan struct{})
		var wg sync.WaitGroup
		wg.Add(2)
		go func() { defer wg.Done(); <-start; e.dropJournal(dir) }()
		go func() { defer wg.Done(); <-start; e.remove(dir) }()
		close(start)
		wg.Wait()
		if _, err := os.Stat(journalPath(dir, 2)); !os.IsNotExist(err) {
			t.Fatal("the landed epoch kept its journal")
		}
	}
}

// A drop that finds the journal already taken by the epoch's removal returns
// only once that removal has deleted the file, so a landed commit never
// returns with its journal still on disk.
func TestJournalDropWaitsForConcurrentRemoval(t *testing.T) {
	dir := t.TempDir()
	e, err := openEpoch(dir, 2, 4*BlockSize)
	if err != nil {
		t.Fatal(err)
	}
	e.journal = newChunkJournal(dir, testJournalHdr)
	j := e.journal
	j.begin()
	addPacks(j, testRefs(0, 1000, 100))
	j.end()
	j.mu.Lock() // stalls the first drop inside remove, before it deletes the file
	first := make(chan struct{})
	go func() { defer close(first); e.dropJournal(dir) }()
	for e.jmu.TryLock() { // until the first drop has taken the journal
		e.jmu.Unlock()
		time.Sleep(time.Millisecond)
	}
	second := make(chan struct{})
	go func() { defer close(second); e.dropJournal(dir) }()
	select {
	case <-second:
		j.mu.Unlock()
		t.Fatal("a second drop returned while the first still held the file")
	case <-time.After(50 * time.Millisecond):
	}
	j.mu.Unlock()
	<-first
	<-second
	if _, err := os.Stat(journalPath(dir, 2)); !os.IsNotExist(err) {
		t.Fatal("the dropped journal is still on disk")
	}
}

func waitUntil(t *testing.T, what string, ok func() bool) {
	t.Helper()
	for end := time.Now().Add(10 * time.Second); time.Now().Before(end); time.Sleep(5 * time.Millisecond) {
		if ok() {
			return
		}
	}
	t.Fatalf("timed out waiting for %s", what)
}
