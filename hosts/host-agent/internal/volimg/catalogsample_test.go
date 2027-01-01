package volimg

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"math/rand/v2"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"sync"
	"testing"
	"time"
)

func TestCatalogKeep(t *testing.T) {
	pb := NewPackBuilder()
	for i := 0; i < 200; i++ {
		d := cdcData(uint64(i), 4096)
		pb.Add(Sum(d), d)
	}
	_, _, refs := pb.Finish()
	pb2 := NewPackBuilder()
	d := cdcData(9999, 4096)
	pb2.Add(Sum(d), d)
	_, _, refs2 := pb2.Finish()
	keep := CatalogKeep(append(refs, refs2...))
	got := map[SHA]bool{}
	for _, r := range keep {
		got[r.Sha] = true
	}
	for i, r := range append(refs, refs2...) {
		want := IsCatalogHook(r.Sha) || i == 0 || i == len(refs)
		if got[r.Sha] != want {
			t.Fatalf("chunk %d (%s) kept %v, want %v", i, r.Sha, got[r.Sha], want)
		}
	}
	if !got[refs2[0].Sha] {
		t.Fatal("a pack of one chunk has no anchor")
	}
}

func TestPackFooterFromTail(t *testing.T) {
	for _, n := range []int{1, 300, 2000} { // 2000 entries: a footer longer than one tail read
		pb := NewPackBuilder()
		for i := 0; i < n; i++ {
			d := cdcData(uint64(i+n), 3000)
			pb.Add(Sum(d), d)
		}
		body, sha, refs := pb.Finish()
		tail := body[max(0, len(body)-footerSuffix):]
		got, err := decodeFooterTail(tail)
		if n == 2000 {
			if !errors.Is(err, errFooterShort) {
				t.Fatalf("%d entries: %v, want a short tail", n, err)
			}
			got, err = decodeFooterTail(body)
		}
		if err != nil {
			t.Fatalf("%d entries: %v", n, err)
		}
		if len(got) != len(refs) {
			t.Fatalf("%d entries: footer has %d", n, len(got))
		}
		for i := range got {
			got[i].Pack = sha
			if got[i] != refs[i] {
				t.Fatalf("%d entries: entry %d is %+v, want %+v", n, i, got[i], refs[i])
			}
		}
	}
}

// Two hosts, each with its own cache: what one host stored, the other finds
// through the hooks and anchors the catalog keeps and the footers of the
// packs they name, though the catalog holds a sample of the chunks.
func TestSampledCatalogDedupAcrossHosts(t *testing.T) {
	st, cat := NewMemStore(), newMemCatalog()
	files := make([][]byte, 40)
	for i := range files {
		files[i] = textData(uint64(300+i), 4<<10+i*13_000)
	}
	var res []ChunkedResult
	for host := 0; host < 2; host++ {
		s := newSynth(64, uint64(700+host))
		dirty := map[int64]bool{}
		var changed []*synthFile
		for k := 0; k < host*5; k++ { // other files first on the second host
			changed = append(changed, s.newFile(s.content(s.r.IntN(200<<10)), dirty))
		}
		for _, f := range files {
			changed = append(changed, s.newFile(f, dirty))
		}
		c := &synthCommit{t: t, st: st, cat: NewCatalogCache(100_000, time.Hour).Wrap(cat, st), org: "org", shas: map[int64]SHA{}}
		c.commit(s, dirty, changed)
		res = append(res, c.lastRes)
	}
	cat.mu.Lock()
	rows := len(cat.rows)
	cat.mu.Unlock()
	t.Logf("host 0: %d new, host 1: %d new %d dedup; catalog rows %d", res[0].NewChunks, res[1].NewChunks, res[1].DedupChunks, rows)
	if rows*8 > res[0].NewChunks+res[1].NewChunks {
		t.Fatalf("the catalog holds %d rows of %d chunks stored: not a sample", rows, res[0].NewChunks+res[1].NewChunks)
	}
	shared := 0
	for _, f := range files {
		shared += len(NewChunker(FileCDC).Split(f))
	}
	if res[1].DedupChunks < shared*9/10 {
		t.Fatalf("host 1 found %d of the %d shared chunks", res[1].DedupChunks, shared)
	}
}

// Writers on different hosts that commit the same content at the same
// moment still store it about once: a chunk whose claim's hook is pending
// waits for that hook's pack.
func TestSampledCatalogConcurrentWriters(t *testing.T) {
	st, cat := NewMemStore(), newMemCatalog()
	data := make([][]byte, 12)
	for i := range data {
		data[i] = textData(uint64(100+i), 200<<10+i*1000)
	}
	var wg sync.WaitGroup
	results := make([]ChunkedResult, 4)
	for w := 0; w < 4; w++ {
		wg.Add(1)
		go func(w int) {
			defer wg.Done()
			s := newSynth(16, uint64(500+w))
			dirty := map[int64]bool{}
			var changed []*synthFile
			for _, i := range s.r.Perm(len(data)) {
				changed = append(changed, s.newFile(data[i], dirty))
			}
			c := &synthCommit{t: t, st: st, cat: NewCatalogCache(100_000, time.Hour).Wrap(cat, st), org: "org", shas: map[int64]SHA{}, pendingWait: 5 * time.Minute,
				fail: func(f string, a ...any) { t.Errorf(f, a...); runtime.Goexit() }}
			c.commit(s, dirty, changed)
			results[w] = c.lastRes
		}(w)
	}
	wg.Wait()
	var stored, shared int
	for _, r := range results {
		stored += r.NewChunks
		shared += r.DedupChunks
	}
	one := 0
	for _, d := range data {
		one += len(NewChunker(FileCDC).Split(d))
	}
	t.Logf("4 writers stored %d chunks (one copy is %d), found %d stored", stored, one, shared)
	if stored > 2*one {
		t.Fatalf("4 concurrent writers stored %d chunks of %d", stored, one)
	}
}

// sweptStore is a MemStore under a model of the sweep: it remembers when
// each pack was last written or claimed (the object's mtime), in sweep
// epochs.
type sweptStore struct {
	*MemStore
	mu      sync.Mutex
	epoch   int
	touched map[SHA]int // pack -> epoch of its last PUT or claim
	nTrash  int         // packs the sweep took, in all
	nPurge  int
	trashed map[SHA]int // pack -> epoch it went to the trash
	footers int
	// intents: the epoch each commit in flight began at. The sweep takes
	// nothing touched at or after the oldest (the control plane's commit
	// intents, oldestIntentMs).
	intents map[*synthCommit]int
}

func (s *sweptStore) begin(c *synthCommit) {
	s.mu.Lock()
	s.intents[c] = s.epoch
	s.mu.Unlock()
}

func (s *sweptStore) end(c *synthCommit) {
	s.mu.Lock()
	delete(s.intents, c)
	s.mu.Unlock()
}

func (s *sweptStore) touch(p SHA) {
	s.mu.Lock()
	s.touched[p] = s.epoch
	delete(s.trashed, p)
	s.mu.Unlock()
}

func (s *sweptStore) PutPack(ctx context.Context, org string, sha SHA, body []byte) error {
	if err := s.MemStore.PutPack(ctx, org, sha, body); err != nil {
		return err
	}
	s.touch(sha)
	return nil
}

func (s *sweptStore) ClaimPack(ctx context.Context, org string, sha SHA) error {
	// The claim and the sweep's delete do not interleave inside one call
	// (the store's mtime check is atomic per object).
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.MemStore.ClaimPack(ctx, org, sha); err != nil {
		return err
	}
	s.touched[sha] = s.epoch
	delete(s.trashed, sha)
	return nil
}

func (s *sweptStore) PackFooter(ctx context.Context, org string, sha SHA) ([]ChunkRef, error) {
	s.mu.Lock()
	s.footers++
	s.mu.Unlock()
	return s.MemStore.PackFooter(ctx, org, sha)
}

// sweep is the block sweep's rule for packs: a pack no live recipe names
// whose mtime is older than the window goes to the trash (unless a claim
// moved its mtime since the listing), and a pack in the trash for longer
// than the window is deleted for good. live is read before any pack is
// judged, as the real sweep walks every root before a shard deletes.
func (s *sweptStore) sweep(org string, live func() map[SHA]bool, window int) (trashed, purged int) {
	s.mu.Lock()
	s.epoch++
	now := s.epoch
	s.mu.Unlock()
	keep := live()
	s.mu.Lock()
	defer s.mu.Unlock()
	oldest := now
	for _, e := range s.intents {
		oldest = min(oldest, e)
	}
	for p, at := range s.touched {
		if keep[p] || now-at <= window || at >= oldest {
			continue
		}
		if _, in := s.trashed[p]; in {
			continue
		}
		key := ObjectKey(org, KindPacks, p.String())
		b, ok := s.MemStore.get(key)
		if !ok {
			continue
		}
		s.MemStore.set(TrashKey(org, KindPacks, p.String()), b)
		s.MemStore.Delete(key)
		s.trashed[p] = now
		s.nTrash++
		trashed++
	}
	for p, at := range s.trashed {
		if now-at > window && !keep[p] {
			s.MemStore.Delete(TrashKey(org, KindPacks, p.String()))
			delete(s.trashed, p)
			delete(s.touched, p)
			s.nPurge++
			purged++
		}
	}
	return trashed, purged
}

// The sweep never deletes a chunk a live volume needs, whatever the sampled
// catalog and the footers sent a writer to: random volumes on two hosts
// write files from a shared pool, are deleted at random, and a model of the
// sweep runs between commits and during them. After every round every block
// of every live volume reads back.
func TestSampledCatalogSweepNeverDeletesLive(t *testing.T) {
	for seed := uint64(1); seed <= 4; seed++ {
		t.Run(fmt.Sprint(seed), func(t *testing.T) { sweepModelRun(t, seed) })
	}
}

func sweepModelRun(t *testing.T, seed uint64) {
	r := rand.New(rand.NewPCG(seed, 99))
	st := &sweptStore{MemStore: NewMemStore(), touched: map[SHA]int{}, trashed: map[SHA]int{}, intents: map[*synthCommit]int{}}
	cat := newMemCatalog()
	hosts := []*CatalogCache{NewCatalogCache(5_000, time.Hour), NewCatalogCache(5_000, time.Hour)}
	pool := make([][]byte, 30)
	for i := range pool {
		pool[i] = textData(seed*1000+uint64(i), 2<<10+r.IntN(300<<10))
	}
	type vol struct {
		s     *synthImage
		c     *synthCommit
		host  int
		heads map[int64]SHA // the volume's committed head, as the sweep reads it
	}
	var mu sync.Mutex
	var vols []*vol
	live := func() map[SHA]bool {
		mu.Lock()
		defer mu.Unlock()
		out := map[SHA]bool{}
		for _, v := range vols {
			for _, sha := range v.heads {
				if sha.IsZero() {
					continue
				}
				rec, err := st.GetRecipe(context.Background(), "org", sha.String())
				if err != nil {
					continue // stored whole
				}
				for _, p := range rec.Packs() {
					out[p] = true
				}
			}
		}
		return out
	}
	const window = 40 // sweeps: a pack dies, waits, goes to the trash and is purged within one write or a few
	stop := make(chan struct{})
	var bg sync.WaitGroup
	bg.Add(1)
	go func() { // the sweep, during the writes too
		defer bg.Done()
		for {
			select {
			case <-stop:
				return
			case <-time.After(time.Millisecond):
			}
			st.sweep("org", live, window)
		}
	}()
	var dedup, stored int
	files := map[*vol][]*synthFile{}
	for round := 0; round < 14; round++ {
		if len(vols) < 5 || r.IntN(3) > 0 {
			s := newSynth(48, r.Uint64())
			v := &vol{s: s, host: r.IntN(2)}
			v.c = &synthCommit{t: t, st: st.MemStore, store: st, org: "org", shas: map[int64]SHA{}, pendingWait: 300 * time.Millisecond}
			mu.Lock()
			vols = append(vols, v)
			mu.Unlock()
		}
		for len(vols) > 3 && r.IntN(3) > 0 {
			k := r.IntN(len(vols))
			mu.Lock()
			vols = append(vols[:k], vols[k+1:]...)
			mu.Unlock()
		}
		mu.Lock()
		now := append([]*vol(nil), vols...)
		mu.Unlock()
		for _, v := range now {
			dirty := map[int64]bool{}
			var changed []*synthFile
			data := func() []byte {
				if r.IntN(4) == 0 {
					return v.s.content(r.IntN(100<<10) + 1)
				}
				return pool[r.IntN(len(pool))]
			}
			for k := 0; k < 1+r.IntN(4); k++ {
				// Overwrite a file of the volume (its old blocks die with the
				// next head) or add one while the image has room.
				if fs := files[v]; len(fs) > 0 && (r.IntN(2) == 0 || len(fs) > 12) {
					f := fs[r.IntN(len(fs))]
					v.s.writeFile(f, data(), dirty)
					changed = append(changed, f)
					continue
				}
				f := v.s.newFile(data(), dirty)
				files[v] = append(files[v], f)
				changed = append(changed, f)
			}
			v.c.cat = hosts[v.host].Wrap(cat, st)
			// commit reads back every block of the volume after its write.
			st.begin(v.c)
			v.c.commit(v.s, dirty, changed)
			heads := make(map[int64]SHA, len(v.c.shas))
			for b, sha := range v.c.shas {
				heads[b] = sha
			}
			mu.Lock()
			v.heads = heads
			mu.Unlock()
			st.end(v.c)
			dedup += v.c.lastRes.DedupChunks
			stored += v.c.lastRes.NewChunks
		}
		// Every live volume, not only the one just written: the sweep ran
		// meanwhile.
		for _, v := range now {
			mu.Lock()
			alive := false
			for _, w := range vols {
				alive = alive || w == v
			}
			mu.Unlock()
			if !alive {
				continue
			}
			for blk, sha := range v.heads {
				if sha.IsZero() {
					continue
				}
				if _, err := st.MemStore.Get(context.Background(), "org", sha.String()); err != nil {
					t.Fatalf("round %d: block %d of a live volume: %v", round, blk, err)
				}
			}
		}
	}
	close(stop)
	bg.Wait()
	st.mu.Lock()
	footers, trashed, purged := st.footers, st.nTrash, st.nPurge
	st.mu.Unlock()
	t.Logf("seed %d: %d chunks stored, %d deduplicated, %d footers read, %d packs swept to the trash, %d deleted for good", seed, stored, dedup, footers, trashed, purged)
	if dedup == 0 || footers == 0 || purged == 0 {
		t.Fatal("the run never deduplicated through a footer, or never deleted a pack: it tests nothing")
	}
}

// The catalog's rows hold a sample: a report keeps hooks and each pack's first chunk.
func TestSampledCatalogRowsPerChunk(t *testing.T) {
	st, cat := NewMemStore(), newMemCatalog()
	s := newSynth(256, 4242)
	dirty := map[int64]bool{}
	var changed []*synthFile
	for i := 0; i < 20; i++ {
		changed = append(changed, s.newFile(cdcData(uint64(i), 3<<20), dirty))
	}
	c := &synthCommit{t: t, st: st, cat: NewCatalogCache(100_000, time.Hour).Wrap(cat, st), org: "org", shas: map[int64]SHA{}}
	c.commit(s, dirty, changed)
	cat.mu.Lock()
	rows := len(cat.rows)
	var stored int
	for _, row := range cat.rows {
		if row.state == CatalogStored {
			stored++
		}
	}
	cat.mu.Unlock()
	n := c.lastRes.NewChunks
	t.Logf("%d chunks in %d packs: %d catalog rows (%d stored), %.1f chunks a row", n, c.lastRes.Packs, rows, stored, float64(n)/float64(max(rows, 1)))
	if want := n/64 + c.lastRes.Packs; stored > 2*want {
		t.Fatalf("%d stored rows for %d chunks in %d packs (want about %d)", stored, n, c.lastRes.Packs, want)
	}
}

// studyCatalog is the control plane's catalog as the study needs it: rows by
// sha, the first report wins, no claims held.
type studyCatalog struct {
	mu   sync.Mutex
	rows map[SHA]ChunkRef
}

func (c *studyCatalog) Claim(_ context.Context, _, _, _ string, chunks []CatalogChunk, _ []SHA) ([]CatalogEntry, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	out := make([]CatalogEntry, 0, len(chunks))
	for _, ch := range chunks {
		if r, ok := c.rows[ch.Sha]; ok {
			out = append(out, CatalogEntry{Sha: ch.Sha, State: CatalogStored, Ref: r})
		} else {
			out = append(out, CatalogEntry{Sha: ch.Sha, State: CatalogMine})
		}
	}
	return out, nil
}

func (c *studyCatalog) Stored(_ context.Context, _, _, _ string, refs []ChunkRef) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	for _, r := range refs {
		if _, ok := c.rows[r.Sha]; !ok {
			c.rows[r.Sha] = r
		}
	}
	return nil
}

// footerMap reads the footers of packs the study stored (their bodies are not kept).
type footerMap struct {
	mu sync.Mutex
	m  map[SHA][]ChunkRef
	n  int
}

func (f *footerMap) PackFooter(_ context.Context, _ string, sha SHA) ([]ChunkRef, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.n++
	r, ok := f.m[sha]
	if !ok {
		return nil, ErrNotFound
	}
	return append([]ChunkRef(nil), r...), nil
}

// TestSampledCatalogStudy measures the dedup a sampled catalog keeps against
// the one-row-per-chunk catalog, on real files: PT_CATALOG_STUDY names a
// directory whose subdirectories ws1, ws2, ... are written in order, each as
// one commit from a host of its own (a fresh catalog cache: the worst case
// for the sample, which a host's own repeats never reach). Each file is cut
// with FileCDC, a commit's new chunks are claimed 256 at a time and packed 8
// MiB to a pack; the report gives the raw bytes each catalog lets the org
// store and its rows.
func TestSampledCatalogStudy(t *testing.T) {
	dir := os.Getenv("PT_CATALOG_STUDY")
	if dir == "" {
		t.Skip("PT_CATALOG_STUDY is not set")
	}
	wss, _ := filepath.Glob(filepath.Join(dir, "ws*"))
	sort.Strings(wss)
	if v, err := strconv.Atoi(os.Getenv("PT_CATALOG_HOOKBYTE")); err == nil {
		defer func(old byte) { catalogHookByte = old }(catalogHookByte)
		catalogHookByte = byte(v)
	}
	t.Logf("hooks 1 in %d", 256/int(catalogHookByte))
	type side struct {
		name     string
		cat      *studyCatalog
		footers  *footerMap
		stored   int64
		chunks   int
		claimed  int
		perWs    []int64
		claimDur time.Duration
		storedIn map[SHA]int // the workspace a chunk was first stored in
		again    map[SHA]int // times a chunk was stored
	}
	sides := []*side{{name: "exact"}, {name: "sampled"}}
	for _, s := range sides {
		s.cat = &studyCatalog{rows: map[SHA]ChunkRef{}}
		s.footers = &footerMap{m: map[SHA][]ChunkRef{}}
		s.storedIn, s.again = map[SHA]int{}, map[SHA]int{}
	}
	var logical int64
	ck := NewChunker(FileCDC)
	ctx := context.Background()
	for wi, ws := range wss {
		// One pass over the files feeds both sides the same chunks in the same order.
		type ch struct {
			sha SHA
			raw []byte
		}
		var batch []ch
		seen := map[SHA]bool{}
		type writer struct {
			cat     ChunkCatalog
			pb      *PackBuilder
			before  int64
			pending []ch // answered pending: polled after the next claim, stored at the end if still not found
		}
		ws1 := make([]*writer, len(sides))
		for i, s := range sides {
			var packs PackFooterReader
			if s.name == "sampled" {
				packs = s.footers
			}
			ws1[i] = &writer{cat: NewCatalogCache(100_000, time.Hour).Wrap(s.cat, packs), pb: NewPackBuilder(), before: s.stored}
		}
		seal := func(i int) {
			w, s := ws1[i], sides[i]
			if w.pb.Count() == 0 {
				return
			}
			_, sha, refs := w.pb.FinishAt(1)
			s.footers.mu.Lock()
			s.footers.m[sha] = refs
			s.footers.mu.Unlock()
			if err := w.cat.Stored(ctx, "org", "vol", fmt.Sprint("ws", wi), refs); err != nil {
				t.Fatal(err)
			}
			w.pb = NewPackBuilder()
		}
		// claim asks about cs; final: a chunk still pending is the writer's.
		claim := func(i int, cs []ch, final bool) {
			s, w := sides[i], ws1[i]
			if len(cs) == 0 {
				return
			}
			req := make([]CatalogChunk, len(cs))
			for k, c := range cs {
				req[k] = CatalogChunk{Sha: c.sha, Raw: uint32(len(c.raw))}
			}
			t0 := time.Now()
			got, err := w.cat.Claim(ctx, "org", "vol", fmt.Sprint("ws", wi), req, nil)
			s.claimDur += time.Since(t0)
			if err != nil {
				t.Fatal(err)
			}
			state := map[SHA]string{}
			for _, e := range got {
				state[e.Sha] = e.State
			}
			for _, c := range cs {
				switch {
				case state[c.sha] == CatalogStored:
					continue
				case state[c.sha] == CatalogPending && !final:
					w.pending = append(w.pending, c)
					continue
				}
				w.pb.Add(c.sha, c.raw)
				s.stored += int64(len(c.raw))
				s.chunks++
				if _, ok := s.storedIn[c.sha]; !ok {
					s.storedIn[c.sha] = wi
				}
				s.again[c.sha]++
				if w.pb.Len() >= PackTarget {
					seal(i)
				}
			}
		}
		flush := func() {
			for i := range sides {
				polled := ws1[i].pending
				ws1[i].pending = nil
				claim(i, batch, false)
				claim(i, polled, true) // a poll after the next claim; once polled, a miss is the writer's
			}
			batch = batch[:0]
		}
		err := filepath.WalkDir(ws, func(path string, d fs.DirEntry, err error) error {
			if err != nil || !d.Type().IsRegular() {
				return nil
			}
			f, err := os.Open(path)
			if err != nil {
				return nil
			}
			defer f.Close()
			return ck.Stream(f, func(c []byte) error {
				logical += int64(len(c))
				sha := Sum(c)
				if seen[sha] {
					return nil
				}
				seen[sha] = true
				batch = append(batch, ch{sha, append([]byte(nil), c...)})
				if len(batch) == catalogClaimMax {
					flush()
				}
				return nil
			})
		})
		if err != nil {
			t.Fatal(err)
		}
		flush()
		for i, s := range sides {
			polled := ws1[i].pending
			ws1[i].pending = nil
			claim(i, polled, true)
			seal(i)
			s.perWs = append(s.perWs, s.stored-ws1[i].before)
		}
	}
	// Where the sample's misses are: chunks it stored again that the exact
	// catalog found, by their place in the pack that first held them.
	if sa := sides[1]; true {
		where := map[SHA][2]int{} // sha -> index in the pack that first held it, that pack's first hook
		for _, refs := range sa.footers.m {
			first := len(refs)
			for i, r := range refs {
				if IsCatalogHook(r.Sha) {
					first = i
					break
				}
			}
			for i, r := range refs {
				if p, ok := where[r.Sha]; !ok || i < p[0] {
					where[r.Sha] = [2]int{i, first}
				}
			}
		}
		var head, other int
		var headB, otherB int64
		var sizes []int
		for _, refs := range sa.footers.m {
			sizes = append(sizes, len(refs))
			for _, r := range refs {
				if sa.again[r.Sha] < 2 {
					continue
				}
				if p := where[r.Sha]; p[0] < p[1] {
					head++
					headB += int64(r.Raw)
				} else {
					other++
					otherB += int64(r.Raw)
				}
			}
		}
		sort.Ints(sizes)
		t.Logf("misses (chunk copies past the first): ahead of their first pack's first hook %d (%s), elsewhere %d (%s); chunks a pack p50 %d", head, mb(headB), other, mb(otherB), sizes[len(sizes)/2])
	}
	for _, s := range sides {
		t.Logf("%-8s logical %s, stored raw %s (dedup %.2fx), %d chunks stored, %d catalog rows (%.1f chunks a row), %d footers read, claims %s; per workspace %v",
			s.name, mb(logical), mb(s.stored), float64(logical)/float64(s.stored), s.chunks, len(s.cat.rows), float64(s.chunks)/float64(len(s.cat.rows)), s.footers.n, s.claimDur.Round(time.Millisecond), s.perWs)
	}
}
