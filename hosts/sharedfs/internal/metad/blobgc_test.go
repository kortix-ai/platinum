package metad

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math/rand"
	"os"
	"strconv"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/clist"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// fakeChunks: n chunk names derived from seed (list entries only: nothing
// reads their bytes).
func fakeChunks(seed string, n int) []string {
	out := make([]string, n)
	for i := range out {
		h := sha256.Sum256([]byte(fmt.Sprintf("%s/%d", seed, i)))
		out[i] = hex.EncodeToString(h[:])
	}
	return out
}

// pubList publishes a chunked version of ino naming chunks.
func pubList(c *tc, ino uint64, chunks []string) *wire2.Resp {
	return c.do(wire2.Req{Op: wire2.OPublish, Ino: ino, Size: int64(len(chunks)) * wire2.ChunkSize, Chunks: chunks})
}

// headOf: the volume's head stamp (a cutoff that collects all history).
func headOf(t *testing.T, e *tenv, vol string) []byte {
	t.Helper()
	k := existingKeys(e.kv, e.prefix, vol)
	h, err := e.kv.Read(func(tx Tx) (any, error) { return must(tx.SnapGet(k.head())), nil })
	if err != nil {
		t.Fatal(err)
	}
	return h.([]byte)
}

func gcAll(t *testing.T, e *tenv, vol string) {
	t.Helper()
	if _, err := GC(e.kv, e.prefix, vol, headOf(t, e, vol), false); err != nil {
		t.Fatal(err)
	}
}

func rowExists(t *testing.T, kv KV, key []byte) bool {
	t.Helper()
	r, err := kv.Read(func(tx Tx) (any, error) { return must(tx.Get(key)), nil })
	if err != nil {
		t.Fatal(err)
	}
	return r.([]byte) != nil
}

func dropLBCache(s *Server) {
	s.lbc.mu.Lock()
	s.lbc.m, s.lbc.bytes = nil, 0
	s.lbc.mu.Unlock()
}

// listOK: the chunk list of ino's current version reads back as want.
func listOK(c *tc, ino uint64, want []string) error {
	g := c.do(wire2.Req{Op: wire2.OGetattr, Ino: ino})
	if g.Errno != 0 || g.Inode == nil {
		return fmt.Errorf("getattr %d: %d %s", ino, g.Errno, g.Detail)
	}
	r := c.do(wire2.Req{Op: wire2.OGetChunks, Ino: ino, Ver: g.Inode.Ver, Limit: len(want) + 1})
	if r.Errno != 0 {
		return fmt.Errorf("getchunks %d: %d %s", ino, r.Errno, r.Detail)
	}
	if fmt.Sprint(r.Chunks) != fmt.Sprint(want) {
		return fmt.Errorf("getchunks %d: %v, want %v", ino, r.Chunks, want)
	}
	return nil
}

// A small-file blob row found garbage by the mark and named again (deduped)
// before the delete: the claim keeps it; without claims the sweep deletes a
// live file's bytes.
func TestSweepDedupeRaceBlob(t *testing.T) {
	for _, claims := range []bool{false, true} {
		t.Run(fmt.Sprint("claims=", claims), func(t *testing.T) {
			e := newEnv(t, nil)
			c := e.dial("race", "A", false, "")
			x, y := fmt.Sprintf("%0300d", 1), fmt.Sprintf("%0300d", 2)
			f := c.ok(create(root, "f")).Inode.Ino
			pub(c, f, x)
			pub(c, f, y)
			gcAll(t, e, "race") // x's version is gone: its blob is garbage
			e.s.claims = claims
			g := c.ok(create(root, "g")).Inode.Ino
			st, err := SweepChunkRows(e.kv, e.prefix, SweepOpts{afterMark: func() {
				pub(c, g, x) // dedupes onto the blob the mark found unnamed
			}})
			if err != nil {
				t.Fatal(err)
			}
			got := c.look(root, "g")
			lost := got == nil || string(got.Inline) != x
			t.Logf("claims=%v: %+v lost=%v", claims, st, lost)
			if claims && lost {
				t.Fatal("the sweep deleted a blob a write named during the pass")
			}
			if !claims && !lost {
				t.Fatal("without claims the race should lose the blob (the test no longer reaches it)")
			}
			if claims && st.Claimed != 1 {
				t.Fatalf("claimed %d, want 1", st.Claimed)
			}
		})
	}
}

// The same for a list block: putBlocks finds it present and does not write
// it again.
func TestSweepDedupeRaceListBlock(t *testing.T) {
	for _, claims := range []bool{false, true} {
		t.Run(fmt.Sprint("claims=", claims), func(t *testing.T) {
			e := newEnv(t, nil)
			c := e.dial("race", "A", false, "")
			a, b := fakeChunks("a", 3), fakeChunks("b", 3)
			leaf, _ := clist.Build(mustHashes(t, a))
			f := c.ok(create(root, "f")).Inode.Ino
			if r := pubList(c, f, a); r.Errno != 0 {
				t.Fatal(r.Detail)
			}
			if r := pubList(c, f, b); r.Errno != 0 {
				t.Fatal(r.Detail)
			}
			gcAll(t, e, "race")
			e.s.claims = claims
			g := c.ok(create(root, "g")).Inode.Ino
			st, err := SweepChunkRows(e.kv, e.prefix, SweepOpts{afterMark: func() {
				if r := pubList(c, g, a); r.Errno != 0 {
					t.Error(r.Detail)
				}
			}})
			if err != nil {
				t.Fatal(err)
			}
			dropLBCache(e.s)
			lost := !rowExists(t, e.kv, e.s.lbKey(leaf)) || listOK(c, g, a) != nil
			t.Logf("claims=%v: %+v lost=%v", claims, st, lost)
			if claims && lost {
				t.Fatal("the sweep deleted a list block a write named during the pass")
			}
			if !claims && !lost {
				t.Fatal("without claims the race should lose the block (the test no longer reaches it)")
			}
		})
	}
}

func mustHashes(t *testing.T, l []string) []clist.Hash {
	hs, err := parseList(l)
	if err != nil {
		t.Fatal(err)
	}
	return hs
}

// A version a snapshot retains keeps its blob and list blocks; garbage of
// versions nothing retains goes.
func TestSweepKeepsRetained(t *testing.T) {
	e := newEnv(t, nil)
	c := e.dial("ret", "A", false, "")
	v1, v2, v3 := fmt.Sprintf("%0500d", 1), fmt.Sprintf("%0500d", 2), fmt.Sprintf("%0500d", 3)
	f := c.ok(create(root, "f")).Inode.Ino
	l := c.ok(create(root, "l")).Inode.Ino
	a, b, d := fakeChunks("ra", 2000), fakeChunks("rb", 2000), fakeChunks("rd", 2000) // two leaves and a node
	pub(c, f, v1)
	pubList(c, l, a)
	if s := c.doL(wire2.ReqL{Req: wire2.Req{Op: wire2.OSnapshot, Name: "s1"}}); s.Errno != 0 {
		t.Fatal(s.Detail)
	}
	pub(c, f, v2) // superseded, retained by nothing
	pubList(c, l, d)
	pub(c, f, v3)
	pubList(c, l, b)
	gcAll(t, e, "ret")
	st, err := SweepChunkRows(e.kv, e.prefix, SweepOpts{})
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("%+v", st)
	if st.Deleted < 1+3 { // v2's blob, d's two leaves and root
		t.Fatalf("deleted %d rows, want v2's blob and d's tree", st.Deleted)
	}
	dropLBCache(e.s)
	s := e.dialAt("ret", "", "s1")
	if in := s.look(root, "f"); in == nil || string(in.Inline) != v1 {
		t.Fatalf("snapshot s1 lost its small file: %+v", in)
	}
	if err := listOK(s, l, a); err != nil {
		t.Fatalf("snapshot s1 lost its list: %v", err)
	}
	if in := c.look(root, "f"); in == nil || string(in.Inline) != v3 {
		t.Fatal("head lost its small file")
	}
	if err := listOK(c, l, b); err != nil {
		t.Fatal(err)
	}
	raw, _ := hex.DecodeString(shaHex([]byte(v2)))
	if rowExists(t, e.kv, e.s.blobKey(raw)) {
		t.Fatal("v2's blob was not collected")
	}
}

// A volume keyed by its name (made before short ids; not in the registry)
// is marked too: the sweep finds volumes by their keys, not the registry.
func TestSweepSeesNameKeyedVolume(t *testing.T) {
	e := newEnv(t, nil)
	data := []byte(fmt.Sprintf("%0400d", 7))
	sha := shaHex(data)
	raw, _ := hex.DecodeString(sha)
	k := newKeys(e.prefix, "legacy-vol")
	in := &wire2.Inode{Ino: 9, Type: "f", Ver: 1, Size: int64(len(data)), NChunks: 1, C1: sha}
	orphan := []byte(fmt.Sprintf("%0400d", 8))
	oraw, _ := hex.DecodeString(shaHex(orphan))
	e.kv.Update(func(tx Tx) (any, error) {
		tx.Set(k.vol(), []byte("{}"))
		tx.Set(k.inode(9), encInode(in))
		tx.Set(e.s.blobKey(raw), data)
		tx.Set(e.s.blobKey(oraw), orphan)
		return nil, nil
	})
	st, err := SweepChunkRows(e.kv, e.prefix, SweepOpts{})
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("%+v", st)
	if !rowExists(t, e.kv, e.s.blobKey(raw)) {
		t.Fatal("the sweep deleted a blob a name-keyed volume names")
	}
	if rowExists(t, e.kv, e.s.blobKey(oraw)) {
		t.Fatal("the orphan blob was kept")
	}
}

// A pass holds its deletes until claims have been on for the grace, and a
// history row written without a claim (a metad without them) restarts it.
func TestSweepRolloutHold(t *testing.T) {
	e := newEnv(t, nil)
	c := e.dial("roll", "A", false, "")
	f := c.ok(create(root, "f")).Inode.Ino
	pub(c, f, fmt.Sprintf("%0300d", 1))
	pub(c, f, fmt.Sprintf("%0300d", 2))
	gcAll(t, e, "roll")
	t0 := time.Now()
	st, _ := SweepChunkRows(e.kv, e.prefix, SweepOpts{Grace: time.Hour, Now: t0})
	if st.Held == "" || st.Deleted != 0 || st.Garbage != 1 {
		t.Fatalf("first pass: %+v", st)
	}
	// a write as an old metad makes it: no claim
	e.s.claims = false
	pub(c, f, fmt.Sprintf("%0300d", 3))
	e.s.claims = true
	st, _ = SweepChunkRows(e.kv, e.prefix, SweepOpts{Grace: time.Hour, Now: t0.Add(2 * time.Hour)})
	t.Logf("after an unclaimed write: %+v", st)
	if st.Deleted != 0 || st.Held == "" {
		t.Fatalf("an unclaimed write did not hold the pass: %+v", st)
	}
	st, _ = SweepChunkRows(e.kv, e.prefix, SweepOpts{Grace: time.Hour, Now: t0.Add(150 * time.Minute)})
	if st.Deleted != 0 {
		t.Fatalf("grace restarted at 2h, deleted at 2.5h: %+v", st)
	}
	st, _ = SweepChunkRows(e.kv, e.prefix, SweepOpts{Grace: time.Hour, Now: t0.Add(4 * time.Hour)})
	t.Logf("after the grace: %+v", st)
	if st.Held != "" || st.Deleted < 1 {
		t.Fatalf("after the grace: %+v", st)
	}
}

// Writers (small files and chunk lists from small pools, so most writes
// dedupe onto existing rows) on several volumes while history GC and
// sweeps loop: no file loses its bytes or its list. SFS_SWEEP_SECS sets
// the run time (default 3).
func TestSweepConcurrentWriters(t *testing.T) {
	secs := 3
	if s := os.Getenv("SFS_SWEEP_SECS"); s != "" {
		secs, _ = strconv.Atoi(s)
	}
	e := newEnv(t, nil)
	if os.Getenv("SFS_SWEEP_NOCLAIMS") != "" { // shows what the claims prevent
		e.s.claims = false
	}
	const workers, files = 6, 8
	small := make([]string, 64)
	for i := range small {
		small[i] = fmt.Sprintf("%0*d", 100+i*7, i)
	}
	lists := make([][]string, 24)
	for i := range lists {
		lists[i] = fakeChunks(fmt.Sprint("pool", i), 2+i*90) // up to ~2k entries: two leaves and a node
	}
	stop := make(chan struct{})
	var ops, errs atomic.Int64
	var mu sync.Mutex
	var fails []string
	failf := func(f string, a ...any) {
		mu.Lock()
		fails = append(fails, fmt.Sprintf(f, a...))
		mu.Unlock()
	}
	type fileState struct {
		ino   uint64
		small string
		list  []string
	}
	state := make([][]fileState, workers)
	conns := make([]*tc, workers)
	for w := range workers {
		vol := fmt.Sprintf("cv%d", w%3) // two writers per volume
		conns[w] = e.dial(vol, fmt.Sprint("W", w), false, "")
	}
	var wg sync.WaitGroup
	for w := range workers {
		wg.Add(1)
		go func(w int) {
			defer wg.Done()
			c := conns[w]
			rnd := rand.New(rand.NewSource(int64(w)))
			d := c.do(mkdir(root, fmt.Sprint("w", w)))
			if d.Errno != 0 {
				failf("mkdir: %s", d.Detail)
				return
			}
			dir := d.Inode.Ino
			fs := make([]fileState, files)
			for i := range fs {
				r := c.do(create(dir, fmt.Sprint("f", i)))
				if r.Errno != 0 {
					failf("create: %s", r.Detail)
					return
				}
				fs[i].ino = r.Inode.Ino
			}
			for {
				select {
				case <-stop:
					state[w] = fs
					return
				default:
				}
				i := rnd.Intn(files)
				var r *wire2.Resp
				switch op := rnd.Intn(10); {
				case op < 5:
					s := small[rnd.Intn(len(small))]
					r = pub(c, fs[i].ino, s)
					if r.Errno == 0 {
						fs[i].small, fs[i].list = s, nil
					}
				case op < 9:
					l := lists[rnd.Intn(len(lists))]
					r = pubList(c, fs[i].ino, l)
					if r.Errno == 0 {
						fs[i].small, fs[i].list = "", l
					}
				default: // unlink and create again: the old version only in history
					name := fmt.Sprint("f", i)
					if r = c.do(wire2.Req{Op: wire2.OUnlink, Parent: dir, Name: name}); r.Errno == 0 {
						if r = c.do(create(dir, name)); r.Errno == 0 {
							fs[i] = fileState{ino: r.Inode.Ino}
						}
					}
				}
				ops.Add(1)
				if r.Errno != 0 {
					errs.Add(1)
					failf("op: %d %s", r.Errno, r.Detail)
				}
			}
		}(w)
	}
	var sweeps, deleted, claimed, gcs atomic.Int64
	wg.Add(1)
	go func() {
		defer wg.Done()
		for {
			select {
			case <-stop:
				return
			default:
			}
			for v := range 3 {
				vol := fmt.Sprintf("cv%d", v)
				k := existingKeys(e.kv, e.prefix, vol)
				h, _ := e.kv.Read(func(tx Tx) (any, error) { return must(tx.SnapGet(k.head())), nil })
				if hb, _ := h.([]byte); hb != nil {
					if _, err := GC(e.kv, e.prefix, vol, hb, false); err != nil {
						failf("gc: %v", err)
					}
					gcs.Add(1)
				}
			}
			// writers run between the mark and the deletes
			st, err := SweepChunkRows(e.kv, e.prefix, SweepOpts{afterMark: func() { time.Sleep(3 * time.Millisecond) }})
			if err != nil {
				failf("sweep: %v", err)
				continue
			}
			sweeps.Add(1)
			deleted.Add(st.Deleted)
			claimed.Add(st.Claimed)
		}
	}()
	time.Sleep(time.Duration(secs) * time.Second)
	close(stop)
	wg.Wait()
	// one more pass after the writers stopped
	for v := range 3 {
		gcAll(t, e, fmt.Sprintf("cv%d", v))
	}
	if st, err := SweepChunkRows(e.kv, e.prefix, SweepOpts{}); err != nil {
		t.Fatal(err)
	} else {
		deleted.Add(st.Deleted)
	}
	dropLBCache(e.s)
	nfiles, bad := 0, 0
	for w, fs := range state {
		c := conns[w]
		for _, f := range fs {
			nfiles++
			switch {
			case f.small != "":
				g := c.do(wire2.Req{Op: wire2.OGetattr, Ino: f.ino})
				in := g.Inode
				if in != nil && in.C1 != "" {
					raw, _ := hex.DecodeString(in.C1)
					if !rowExists(t, e.kv, e.s.blobKey(raw)) {
						bad++
						t.Errorf("worker %d ino %d: blob row of its small file is gone", w, f.ino)
					}
				} else if in == nil || string(in.Inline) != f.small {
					bad++
					t.Errorf("worker %d ino %d: small file unreadable", w, f.ino)
				}
			case f.list != nil:
				if err := listOK(c, f.ino, f.list); err != nil {
					bad++
					t.Errorf("worker %d: %v", w, err)
				}
			}
		}
	}
	t.Logf("ops=%d op_errors=%d sweeps=%d history_gcs=%d rows_deleted=%d kept_by_claim=%d files_checked=%d lost=%d",
		ops.Load(), errs.Load(), sweeps.Load(), gcs.Load(), deleted.Load(), claimed.Load(), nfiles, bad)
	for _, f := range fails {
		t.Error(f)
	}
	if sweeps.Load() == 0 || deleted.Load() == 0 {
		t.Fatal("no sweep deleted anything: the test does not exercise the race")
	}
}

// More candidates than a shard holds: the pass walks the names in several
// shards and collects the same rows.
func TestSweepShards(t *testing.T) {
	e := newEnv(t, nil)
	c := e.dial("sh", "A", false, "")
	const n = 600
	for i := 0; i < n; i++ {
		ino := c.ok(create(root, fmt.Sprint("f", i))).Inode.Ino
		pub(c, ino, fmt.Sprintf("%0200d", i*2))
		pub(c, ino, fmt.Sprintf("%0200d", i*2+1))
	}
	gcAll(t, e, "sh")
	st, err := SweepChunkRows(e.kv, e.prefix, SweepOpts{shardCap: 100})
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("%+v", st)
	if st.Shards < 6 || st.Deleted != n || st.Candidates != 2*n {
		t.Fatalf("%+v", st)
	}
	for i := 0; i < n; i++ {
		if in := c.look(root, fmt.Sprint("f", i)); in == nil || string(in.Inline) != fmt.Sprintf("%0200d", i*2+1) {
			t.Fatalf("f%d lost its bytes", i)
		}
	}
}

// One pass at a time: a second pass while one holds the lease does
// nothing, and a pass whose lease was taken over deletes nothing more.
func TestSweepOnePassAtATime(t *testing.T) {
	e := newEnv(t, nil)
	c := e.dial("one", "A", false, "")
	f := c.ok(create(root, "f")).Inode.Ino
	pub(c, f, fmt.Sprintf("%0300d", 1))
	pub(c, f, fmt.Sprintf("%0300d", 2))
	gcAll(t, e, "one")
	var inner SweepStats
	st, err := SweepChunkRows(e.kv, e.prefix, SweepOpts{afterMark: func() {
		inner, _ = SweepChunkRows(e.kv, e.prefix, SweepOpts{})
		// another pass takes the lease over (as after a lapse)
		e.kv.Update(func(tx Tx) (any, error) {
			b, _ := json.Marshal(sweepLease{ID: "other", Exp: time.Now().Add(time.Hour).UnixNano()})
			tx.Set(sweepLeaseKey(e.prefix), b)
			return nil, nil
		})
	}})
	t.Logf("outer %+v err=%v; inner %+v", st, err, inner)
	if inner.Held != "another pass is running" || inner.Deleted != 0 {
		t.Fatalf("a second pass ran: %+v", inner)
	}
	if !errors.Is(err, errSweepLease) || st.Deleted != 0 {
		t.Fatalf("a pass without the lease deleted: %+v %v", st, err)
	}
}
