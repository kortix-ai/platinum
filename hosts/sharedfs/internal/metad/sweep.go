package metad

import (
	"context"
	"crypto/rand"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"log"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/clist"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/dedupe"
	"github.com/kortix-ai/platinum/hosts/volfmt"
)

// The S3 sweep: mark and sweep of a prefix's format 2 objects (recipes,
// packs, and loose chunks of the old layout), with the block volume sweep's
// rules (apps/api/src/vol/sweep.ts):
//
//   - the reach is every chunk a retained version of any volume names (live
//     inodes, MVCC history, legacy history rows, chunk rows, list trees), the
//     chunks every registered ReachSource names (snapshot history plugs in
//     here: RegisterReach), and every chunk a writer claimed within the trash
//     window (uploads in flight, chunks a client was told the store has);
//   - a pack is live while a retained recipe names it, or a writer claimed
//     it within the trash window (a dedupe hit on one of its pieces);
//   - an object is a candidate only when unreachable and older than the
//     trash window; it is copied to trash/<kind>/<sha> and the original
//     deleted only if its mtime did not move; live trash is restored, and
//     trash older than the window is deleted for good;
//   - every listing and the whole reach are read before anything is
//     deleted, and any error aborts the run before it deletes.
//
// Two closings beyond the block sweep:
//
//   - A candidate is deleted only when two runs at least Confirm apart both
//     found it unreachable: the first marks it (row state P), a later one
//     deletes it. A version the reach walk missed while it moved (a land
//     copying a fork's rows) has to be missed twice.
//   - The race of a chunk re-referenced while it is swept is closed by the
//     state row (fmt2kv.go): the sweep tombstones a candidate in one
//     transaction that reads the row, and a writer claims an object in one
//     transaction that reads the same row. A claim before the tombstone
//     keeps the object (the tombstone transaction sees a young claim and
//     skips it); a claim after it is refused, so the writer stores the chunk
//     again (or reports it missing) instead of relying on the copy being
//     deleted. Without that row a dedupe hit landing between the sweep's
//     decision and its delete loses the chunk (TestSweepReclaimRace).

// ReachSource names chunks that must be kept whatever the volumes' rows say
// (e.g. the chunks of retained snapshots). emit takes chunk names (sha256
// hex of the chunk's raw bytes). An error aborts the sweep.
type ReachSource func(ctx context.Context, emit func(chunk string)) error

var (
	reachMu      sync.Mutex
	reachSources = map[string]ReachSource{}
)

// RegisterReach adds a source to every sweep's reach (same name replaces).
func RegisterReach(name string, src ReachSource) {
	reachMu.Lock()
	defer reachMu.Unlock()
	if src == nil {
		delete(reachSources, name)
		return
	}
	reachSources[name] = src
}

// SweepConfig is one run's policy.
type SweepConfig struct {
	Trash   time.Duration // objects and claims younger than this are kept (default 48 h, as block volumes)
	Confirm time.Duration // a mark must be this old before a later run deletes (default 1 h)
	DryRun  bool
	Owner   string // lease holder name (default random)
	// beforeTomb: tests only, runs after the decisions and before the
	// tombstone transactions (the window a re-reference races into).
	beforeTomb func()
	// noFence: tests only, deletes without the tombstone transaction (the
	// race the state row closes).
	noFence bool
	// RehomeBytes bounds the chunks a run rewrites (default 8 GiB; < 0 =
	// none): loose chunks (the old layout) moved into format 2, then
	// fragmented chunks compacted (compact). Only reachable ones move; the
	// loose copy is deleted by a later run, once the recipe is old enough.
	RehomeBytes int64
	// clock: tests only, the run's "now" (zero: the real clock)
	clock time.Time
}

// SweepStats reports one run.
type SweepStats struct {
	Volumes       int   `json:"volumes"`
	Inodes        int64 `json:"inodes"`
	ListBlocks    int   `json:"list_blocks"`
	Reach         int   `json:"reach_chunks"`
	FromSources   int   `json:"reach_from_sources"`
	FromHistory   int   `json:"reach_from_history"`
	Claimed       int   `json:"claimed_live"`
	Recipes       int   `json:"recipes"`
	Loose         int   `json:"loose"`
	Packs         int   `json:"packs"`
	Trash         int   `json:"trash"`
	Marked        int   `json:"marked"`
	Deleted       int   `json:"deleted"`
	DeletedPacks  int   `json:"deleted_packs"`
	DeletedBytes  int64 `json:"deleted_bytes"`
	LooseRedund   int   `json:"loose_redundant_deleted"`
	Restored      int   `json:"restored"`
	Rehomed       int   `json:"rehomed"`
	RehomedBytes  int64 `json:"rehomed_bytes"`
	Compacted     int   `json:"compacted"`
	CompactBytes  int64 `json:"compacted_bytes"`
	CompactFrees  int64 `json:"compact_frees_bytes"`
	Purged        int   `json:"trash_purged"`
	SkippedYoung  int   `json:"skipped_young"`
	SkippedFenced int   `json:"skipped_fenced"`
	SkippedMoved  int   `json:"skipped_moved"`
	RowsCleared   int   `json:"rows_cleared"`
	Ms            int64 `json:"ms"`
}

type listed struct {
	size  int64
	mtime time.Time
}

type sweeper struct {
	cs    *ChunkStore // kv, kvPrefix, s3
	kv    KV
	pfx   string
	cfg   SweepConfig
	now   time.Time
	st    SweepStats
	reach map[volfmt.SHA]struct{}
	order []volfmt.SHA // the reach in the order the walk met it (files in chunk order)
	// volumes still keyed by name (no registry row): the history reach
	// walks them by name
	legacy []string
	rows   map[[33]byte]gstate
	// listings
	recipes, loose, packs       map[volfmt.SHA]listed
	trRecipes, trLoose, trPacks map[volfmt.SHA]listed
	recipePacks                 map[volfmt.SHA][]volfmt.SHA
	recipeLens                  map[volfmt.SHA]int32 // live rows: the chunk's length
	lost                        atomic.Bool          // the lease was lost: stop deleting
}

// Sweep runs one sweep of the prefix's S3 objects. kvPrefix is metad's key
// prefix (-prefix), s3 the tier's client.
func Sweep(kv KV, kvPrefix string, s3 *S3, cfg SweepConfig) (SweepStats, error) {
	if cfg.Trash <= 0 {
		cfg.Trash = 48 * time.Hour
	}
	if cfg.Confirm <= 0 {
		cfg.Confirm = time.Hour
	}
	if cfg.RehomeBytes == 0 {
		cfg.RehomeBytes = 8 << 30
	}
	if cfg.Trash < 2*claimFresh {
		return SweepStats{}, fmt.Errorf("sweep: trash window %v is under %v (a writer's claim cache)", cfg.Trash, 2*claimFresh)
	}
	if cfg.Owner == "" {
		var b [6]byte
		rand.Read(b[:])
		cfg.Owner = "sweep-" + hex.EncodeToString(b[:])
	}
	w := &sweeper{cs: &ChunkStore{kv: kv, kvPrefix: kvPrefix, s3: s3}, kv: kv, pfx: kvPrefix, cfg: cfg}
	t0 := time.Now()
	stop, err := w.lease()
	if err != nil {
		return w.st, err
	}
	defer stop()
	w.now = time.Now()
	if !cfg.clock.IsZero() {
		w.now = cfg.clock
	}
	w.cs.clock = func() time.Time { return w.now }
	if err := w.mark(); err != nil {
		return w.st, fmt.Errorf("sweep aborted before deleting: %w", err)
	}
	err = w.sweep()
	w.st.Ms = time.Since(t0).Milliseconds()
	return w.st, err
}

// ---- lease ----

func (w *sweeper) leaseKey() []byte { return pack(w.pfx + "-f2g-lease") }

const sweepLeaseTTL = 2 * time.Minute

// lease takes the prefix's sweep lease (one sweep at a time) and renews it
// until stop; a lost lease aborts the run's deletes (w.leaseLost).
func (w *sweeper) lease() (func(), error) {
	take := func() error {
		_, _, _, err := w.kv.Update(func(tx Tx) (any, error) {
			if b := must(tx.Get(w.leaseKey())); len(b) > 8 {
				exp := int64(binary.BigEndian.Uint64(b[:8]))
				if string(b[8:]) != w.cfg.Owner && exp > time.Now().UnixMilli() {
					return nil, fmt.Errorf("sweep: lease held by %s", b[8:])
				}
			}
			v := binary.BigEndian.AppendUint64(nil, uint64(time.Now().Add(sweepLeaseTTL).UnixMilli()))
			tx.Set(w.leaseKey(), append(v, w.cfg.Owner...))
			return nil, nil
		})
		return err
	}
	if err := take(); err != nil {
		return nil, err
	}
	done := make(chan struct{})
	go func() {
		t := time.NewTicker(sweepLeaseTTL / 4)
		defer t.Stop()
		for {
			select {
			case <-done:
				return
			case <-t.C:
				if err := take(); err != nil {
					w.lost.Store(true)
					log.Printf("metad sweep: lease lost: %v", err)
					return
				}
			}
		}
	}()
	return func() {
		close(done)
		w.kv.Update(func(tx Tx) (any, error) {
			if b := must(tx.Get(w.leaseKey())); len(b) > 8 && string(b[8:]) == w.cfg.Owner {
				tx.Clear(w.leaseKey())
			}
			return nil, nil
		})
	}, nil
}

// ---- mark ----

func (w *sweeper) mark() error {
	// listings first: an object written after them is not a candidate this run
	type lst struct {
		pre string
		m   *map[volfmt.SHA]listed
	}
	ls := []lst{
		{w.cs.s3.Prefix + kLoose + "/", &w.loose}, {w.cs.s3.Prefix + kPacks + "/", &w.packs},
		{w.cs.s3.Prefix + "trash/" + kLoose + "/", &w.trLoose}, {w.cs.s3.Prefix + "trash/" + kPacks + "/", &w.trPacks},
	}
	var wg sync.WaitGroup
	errs := make([]error, len(ls))
	for i, l := range ls {
		*l.m = map[volfmt.SHA]listed{}
		wg.Add(1)
		go func(i int, l lst) {
			defer wg.Done()
			m := *l.m
			errs[i] = w.cs.s3.list(l.pre, func(o ObjInfo) error {
				name := o.Key[strings.LastIndexByte(o.Key, '/')+1:]
				h, err := volfmt.ParseSHA(name)
				if err != nil {
					return nil // not an object of the layout (e.g. a tmp)
				}
				m[h] = listed{o.Size, o.MTime}
				return nil
			})
		}(i, l)
	}
	wg.Wait()
	for _, e := range errs {
		if e != nil {
			return fmt.Errorf("list: %w", e)
		}
	}
	// and the recipe rows (live and trash), with the packs each names
	if err := w.readRecipes(); err != nil {
		return err
	}
	w.st.Recipes, w.st.Loose, w.st.Packs = len(w.recipes), len(w.loose), len(w.packs)
	w.st.Trash = len(w.trRecipes) + len(w.trLoose) + len(w.trPacks)
	// then the reach
	w.reach = map[volfmt.SHA]struct{}{}
	if err := w.walkVolumes(); err != nil {
		return fmt.Errorf("reach: %w", err)
	}
	// and the history reach (retain.go): every version a retained snapshot,
	// a fork stamp or a point after the history floor reads, by the same
	// rules history GC and a drop's prune keep rows by. The key walk above
	// already reads those rows; this is the history code's own statement of
	// them, so the two can only add to what is kept.
	rs, err := ReachAll(w.kv, w.pfx, w.legacy, func(chunk string) {
		if h, err := volfmt.ParseSHA(chunk); err == nil {
			w.reach[h] = struct{}{}
		}
	})
	if err != nil {
		return fmt.Errorf("history reach: %w", err)
	}
	w.st.FromHistory = int(rs.Chunks)
	reachMu.Lock()
	srcs := make(map[string]ReachSource, len(reachSources))
	for n, s := range reachSources {
		srcs[n] = s
	}
	reachMu.Unlock()
	for name, src := range srcs {
		err := src(context.Background(), func(chunk string) {
			if h, err := volfmt.ParseSHA(chunk); err == nil {
				w.reach[h] = struct{}{}
				w.st.FromSources++
			}
		})
		if err != nil {
			return fmt.Errorf("reach source %s: %w", name, err)
		}
	}
	w.st.Reach = len(w.reach)
	// the state rows and recipe rows, read after the walk: a claim made
	// before the walk finished is in them
	if err := w.readRows(); err != nil {
		return err
	}
	return nil
}

// walkVolumes adds to the reach every chunk any retained version names.
func (w *sweeper) walkVolumes() error {
	top := pack(w.pfx)
	cur, end := prefixRange(top)
	seen := map[clist.Hash]bool{}
	type root struct {
		h clist.Hash
		n int
	}
	var roots []root
	add := func(h clist.Hash) {
		if h == clist.Zero {
			return
		}
		if _, ok := w.reach[volfmt.SHA(h)]; !ok {
			w.reach[volfmt.SHA(h)] = struct{}{}
			w.order = append(w.order, volfmt.SHA(h))
		}
	}
	for {
		r, err := w.kv.Read(func(tx Tx) (any, error) { return mustRange(tx.GetRange(cur, end, 1)), nil })
		if err != nil {
			return err
		}
		kvs := r.([]KVPair)
		if len(kvs) == 0 {
			break
		}
		rest := kvs[0].Key[len(top):]
		var vp []byte
		if len(rest) > 0 && rest[0] == 0x02 {
			name, _, err := decodeStr(rest)
			if err != nil {
				return err
			}
			vp = pack(w.pfx, name)
			w.legacy = append(w.legacy, name)
		} else {
			id, _, err := decodeInt(rest)
			if err != nil {
				return fmt.Errorf("key %x: %w", kvs[0].Key, err)
			}
			vp = pack(w.pfx, id)
		}
		w.st.Volumes++
		for _, tag := range []string{"i", kI.hist, "hist", "c"} {
			b, e := prefixRange(cat(vp, pack(tag)))
			for {
				rr, err := w.kv.Read(func(tx Tx) (any, error) { return mustRange(tx.SnapGetRange(b, e, 5000)), nil })
				if err != nil {
					return err
				}
				page := rr.([]KVPair)
				for _, kv := range page {
					if tag == "c" {
						if len(kv.Value) == 32 {
							var h clist.Hash
							copy(h[:], kv.Value)
							add(h)
						}
						continue
					}
					if isTomb(kv.Value) {
						continue
					}
					in, err := decInode(kv.Value)
					if err != nil {
						return fmt.Errorf("inode row %x: %w", kv.Key, err)
					}
					if in == nil || in.Type != "f" {
						continue
					}
					w.st.Inodes++
					if in.C1 != "" {
						h, err := clist.Parse(in.C1)
						if err != nil {
							return err
						}
						add(h)
					}
					if in.LR != "" && in.NChunks > 0 {
						h, err := clist.Parse(in.LR)
						if err != nil {
							return err
						}
						roots = append(roots, root{h, in.NChunks})
					}
				}
				if len(page) < 5000 {
					break
				}
				b = cat(page[len(page)-1].Key, []byte{0x00})
			}
		}
		_, cur = prefixRange(vp)
		cur = cat(cur, []byte{0x00})
	}
	get := func(h clist.Hash) ([]byte, error) {
		r, err := w.kv.Read(func(tx Tx) (any, error) { return tx.SnapGet(cat(pack(w.pfx+"-lb"), h[:])).Get() })
		if err != nil {
			return nil, err
		}
		b, _ := r.([]byte)
		if b == nil {
			return nil, fmt.Errorf("list block %s missing", h)
		}
		return b, nil
	}
	for _, rt := range roots {
		err := clist.Walk(get, rt.h, rt.n, seen, func(h clist.Hash, b []byte) {
			w.st.ListBlocks++
			if tag, ents, err := clist.Decode(h, b); err == nil && tag == 1 {
				for _, e := range ents {
					add(e)
				}
			}
		})
		if err != nil {
			return err
		}
	}
	return nil
}

func rowKey(kind byte, h volfmt.SHA) [33]byte {
	var k [33]byte
	k[0] = kind
	copy(k[1:], h[:])
	return k
}

func (w *sweeper) readRows() error {
	w.rows = map[[33]byte]gstate{}
	pre := pack(w.pfx + "-f2g")
	if err := w.scan(pre, func(k, v []byte) {
		if len(k) == 33 {
			if g, ok := decG(v); ok {
				w.rows[[33]byte(k)] = g
			}
		}
	}); err != nil {
		return err
	}
	return nil
}

// readRecipes reads every recipe row and trash recipe row: when each was
// written (or deleted) and the packs it names.
func (w *sweeper) readRecipes() error {
	w.recipes, w.trRecipes = map[volfmt.SHA]listed{}, map[volfmt.SHA]listed{}
	w.recipePacks = map[volfmt.SHA][]volfmt.SHA{}
	w.recipeLens = map[volfmt.SHA]int32{}
	var bad error
	for _, t := range []struct {
		kind string
		m    map[volfmt.SHA]listed
	}{{"-f2r", w.recipes}, {"-f2t", w.trRecipes}} {
		err := w.scan(pack(w.pfx+t.kind), func(k, v []byte) {
			if len(k) != 32 || bad != nil {
				return
			}
			at, rb, ok := decRecipeRow(v)
			var rec *volfmt.Recipe
			var err error
			if ok {
				rec, err = volfmt.DecodeRecipe(rb)
			}
			if !ok || err != nil {
				bad = fmt.Errorf("recipe row %x: %v", k, err)
				return
			}
			h := volfmt.SHA(k)
			t.m[h] = listed{int64(len(rb)), time.UnixMilli(at)}
			w.recipePacks[h] = append(w.recipePacks[h], rec.Packs()...)
			if t.kind == "-f2r" {
				w.recipeLens[h] = int32(recipeLen(rec))
			}
		})
		if err != nil {
			return err
		}
	}
	return bad
}

// scan reads every row whose key starts with the tuple pre, by key suffix.
//
// The suffixes are raw shas, so any byte may follow pre: the range ends at
// pre's successor, not at pre+0xff (prefixRange's end, for tuple-encoded
// suffixes), which left out every row whose sha begins with 0xff.
func (w *sweeper) scan(pre []byte, fn func(suffix, val []byte)) error {
	b, e := pre, prefixEnd(pre)
	for {
		r, err := w.kv.Read(func(tx Tx) (any, error) { return mustRange(tx.SnapGetRange(b, e, 5000)), nil })
		if err != nil {
			return err
		}
		page := r.([]KVPair)
		for _, kv := range page {
			fn(kv.Key[len(pre):], kv.Value)
		}
		if len(page) < 5000 {
			return nil
		}
		b = cat(page[len(page)-1].Key, []byte{0x00})
	}
}

// ---- sweep ----

func (w *sweeper) young(t time.Time) bool { return t.After(w.now.Add(-w.cfg.Trash)) }

// claimedLive: a writer claimed it within the trash window.
func (w *sweeper) claimedLive(kind byte, h volfmt.SHA) bool {
	g, ok := w.rows[rowKey(kind, h)]
	return ok && g.st == gsClaim && g.at > w.now.Add(-w.cfg.Trash).UnixMilli()
}

type cand struct {
	kind byte
	h    volfmt.SHA
	prev gstate // the row as read (zero: none)
}

func (w *sweeper) sweep() error {
	// chunks: union of recipes and loose objects
	chunks := map[volfmt.SHA]bool{}
	for h := range w.recipes {
		chunks[h] = true
	}
	for h := range w.loose {
		chunks[h] = true
	}
	var mark, del, unmark []cand
	for h := range chunks {
		k := rowKey(gkChunk, h)
		g, hasRow := w.rows[k]
		_, reached := w.reach[h]
		if reached || w.claimedLive(gkChunk, h) {
			if !reached {
				w.st.Claimed++
			}
			if hasRow && (g.st == gsPending || g.st == gsTomb) {
				unmark = append(unmark, cand{gkChunk, h, g})
			}
			continue
		}
		r, hr := w.recipes[h]
		l, hl := w.loose[h]
		if (hr && w.young(r.mtime)) || (hl && w.young(l.mtime)) {
			w.st.SkippedYoung++
			if hasRow && g.st == gsTomb {
				unmark = append(unmark, cand{gkChunk, h, g})
			}
			continue
		}
		if hasRow && (g.st == gsTomb || (g.st == gsPending && g.at <= w.now.Add(-w.cfg.Confirm).UnixMilli())) {
			del = append(del, cand{gkChunk, h, g})
		} else if !hasRow || g.st != gsPending {
			mark = append(mark, cand{gkChunk, h, g})
		}
	}
	if w.cfg.beforeTomb != nil {
		w.cfg.beforeTomb()
	}
	if err := w.setState(unmark, 0, false); err != nil {
		return err
	}
	w.st.Marked += len(mark)
	if err := w.setState(mark, gsPending, true); err != nil {
		return err
	}
	deleted := map[volfmt.SHA]bool{}
	if err := w.deleteChunks(del, deleted); err != nil {
		return err
	}
	// loose objects a retained recipe now stands for
	var redund []volfmt.SHA
	for h, l := range w.loose {
		if r, ok := w.recipes[h]; ok && !deleted[h] && !w.young(l.mtime) && !w.young(r.mtime) {
			redund = append(redund, h)
		}
	}
	for _, h := range redund {
		if w.cfg.DryRun {
			w.st.LooseRedund++
			continue
		}
		if err := w.trashOne(kLoose, h, w.loose[h]); err != nil {
			if errors.Is(err, errMoved) {
				continue
			}
			return err
		}
		w.st.LooseRedund++
	}
	// trash: live chunks come back, old dead ones go for good
	for _, t := range []struct {
		kind string
		m    map[volfmt.SHA]listed
	}{{kRecipes, w.trRecipes}, {kLoose, w.trLoose}} {
		for h, o := range t.m {
			_, reached := w.reach[h]
			if reached || w.claimedLive(gkChunk, h) {
				if err := w.restore(t.kind, h); err != nil {
					return err
				}
				continue
			}
			if !w.young(o.mtime) {
				if err := w.purge(t.kind, h); err != nil {
					return err
				}
			}
		}
	}
	// packs: live while any recipe row names them, a trash row too (so a
	// recipe put back from trash finds its packs; they go a trash window
	// after the recipe does)
	live := map[volfmt.SHA]bool{}
	for _, ps := range w.recipePacks {
		for _, p := range ps {
			live[p] = true
		}
	}
	mark, del, unmark = nil, nil, nil
	for h, o := range w.packs {
		g, hasRow := w.rows[rowKey(gkPack, h)]
		if live[h] || w.claimedLive(gkPack, h) {
			if hasRow && (g.st == gsPending || g.st == gsTomb) {
				unmark = append(unmark, cand{gkPack, h, g})
			}
			continue
		}
		if w.young(o.mtime) {
			w.st.SkippedYoung++
			if hasRow && g.st == gsTomb {
				unmark = append(unmark, cand{gkPack, h, g})
			}
			continue
		}
		if hasRow && (g.st == gsTomb || (g.st == gsPending && g.at <= w.now.Add(-w.cfg.Confirm).UnixMilli())) {
			del = append(del, cand{gkPack, h, g})
		} else if !hasRow || g.st != gsPending {
			mark = append(mark, cand{gkPack, h, g})
		}
	}
	if err := w.setState(unmark, 0, false); err != nil {
		return err
	}
	w.st.Marked += len(mark)
	if err := w.setState(mark, gsPending, true); err != nil {
		return err
	}
	if err := w.deletePacks(del); err != nil {
		return err
	}
	for h, o := range w.trPacks {
		if live[h] || w.claimedLive(gkPack, h) {
			if err := w.restore(kPacks, h); err != nil {
				return err
			}
			continue
		}
		if !w.young(o.mtime) {
			if err := w.purge(kPacks, h); err != nil {
				return err
			}
		}
	}
	if err := w.clearRows(); err != nil {
		return err
	}
	if err := w.rehome(deleted); err != nil {
		return err
	}
	return w.compact(deleted)
}

// rehome moves reachable loose chunks into format 2: GET, verify, and store
// through the uploader's path (claim, catalog, packs, recipe).
func (w *sweeper) rehome(deleted map[volfmt.SHA]bool) error {
	if w.cfg.DryRun || w.cfg.RehomeBytes < 0 {
		return nil
	}
	var todo []volfmt.SHA
	for h := range w.loose {
		if _, ok := w.recipes[h]; ok || deleted[h] {
			continue
		}
		if _, ok := w.reach[h]; ok {
			todo = append(todo, h)
		}
	}
	var batch []*upChunk
	var bytes int64
	flush := func() error {
		if len(batch) == 0 {
			return nil
		}
		if err := w.cs.storeChunks(batch); err != nil {
			return fmt.Errorf("rehome: %w", err)
		}
		for _, c := range batch {
			if c.done {
				w.st.Rehomed++
				w.st.RehomedBytes += int64(len(c.raw))
			}
		}
		batch = batch[:0]
		return nil
	}
	for _, h := range todo {
		if bytes >= w.cfg.RehomeBytes || w.lost.Load() {
			break
		}
		sha := h.String()
		b, err := w.cs.s3.getObject(w.cs.s3.objKey(kLoose, sha), 64<<20)
		if errors.Is(err, ErrNotFound) {
			continue
		}
		if err != nil {
			return fmt.Errorf("rehome %s: %w", sha, err)
		}
		raw, err := dedupe.Verify(sha, b)
		if err != nil {
			return fmt.Errorf("rehome %s: %w", sha, err)
		}
		bytes += int64(len(raw))
		batch = append(batch, &upChunk{sha: sha, h: h, raw: raw})
		if len(batch) >= 64 {
			if err := flush(); err != nil {
				return err
			}
		}
	}
	return flush()
}

// setState moves rows to st (0 = clear) in batches, each only if the row
// still holds what the run read (a writer's claim since then wins).
func (w *sweeper) setState(cs []cand, st byte, _ bool) error {
	if w.cfg.DryRun || len(cs) == 0 {
		return nil
	}
	now := time.Now().UnixMilli()
	return inParts(len(cs), 1000, func(a, b int) error {
		_, _, _, err := w.kv.Update(func(tx Tx) (any, error) {
			for _, c := range cs[a:b] {
				key := w.cs.f2gKey(c.kind, c.h)
				g, ok := decG(must(tx.Get(key)))
				if ok != (c.prev.st != 0) || (ok && g != c.prev) {
					continue
				}
				if st == 0 {
					tx.Clear(key)
				} else {
					tx.Set(key, encG(gstate{st, now}))
				}
			}
			return nil, nil
		})
		return err
	})
}

// tomb tombstones the candidates whose rows still hold what the run read
// and returns those; the rest were claimed (or changed) since.
func (w *sweeper) tomb(cs []cand) ([]cand, error) {
	if w.cfg.noFence {
		return cs, nil
	}
	var out []cand
	now := time.Now().UnixMilli()
	err := inParts(len(cs), 1000, func(a, b int) error {
		var got []cand
		_, _, _, err := w.kv.Update(func(tx Tx) (any, error) {
			got = got[:0]
			for _, c := range cs[a:b] {
				key := w.cs.f2gKey(c.kind, c.h)
				g, ok := decG(must(tx.Get(key)))
				if !ok || (g != c.prev && g.st != gsTomb) || g.st == gsClaim {
					continue
				}
				tx.Set(key, encG(gstate{gsTomb, now}))
				got = append(got, c)
			}
			return nil, nil
		})
		if err == nil {
			out = append(out, got...)
		}
		return err
	})
	w.st.SkippedFenced += len(cs) - len(out)
	return out, err
}

var errMoved = errors.New("object changed since it was listed")

// trashOne copies an object to trash and deletes the original if its mtime
// is still the listed one.
func (w *sweeper) trashOne(kind string, h volfmt.SHA, o listed) error {
	if w.lost.Load() {
		return errors.New("sweep lease lost")
	}
	s3 := w.cs.s3
	key, tk := s3.objKey(kind, h.String()), s3.trashKey(kind, h.String())
	if err := s3.copyObject(key, tk); err != nil {
		if errors.Is(err, ErrNotFound) {
			return nil // already gone
		}
		return fmt.Errorf("copy %s to trash: %w", key, err)
	}
	oi, ok, err := s3.head(key)
	if err != nil {
		return err
	}
	// a listing has sub-second mtimes, a HEAD's Last-Modified whole seconds
	if ok && !oi.MTime.Truncate(time.Second).Equal(o.mtime.Truncate(time.Second)) {
		w.st.SkippedMoved++
		return errMoved
	}
	if err := s3.deleteObject(key); err != nil {
		return err
	}
	w.st.DeletedBytes += o.size
	return nil
}

// deleteBatch: candidates are tombstoned and deleted this many at a time,
// so a tombstone lives for one batch's deletes (a few minutes at most).
const deleteBatch = 500

func (w *sweeper) deleteChunks(cs []cand, deleted map[volfmt.SHA]bool) error {
	if w.cfg.DryRun {
		w.st.Deleted += len(cs)
		for _, c := range cs {
			deleted[c.h] = true
		}
		return nil
	}
	for a := 0; a < len(cs); a += deleteBatch {
		part, err := w.tomb(cs[a:min(a+deleteBatch, len(cs))])
		if err != nil {
			return err
		}
		var done, moved []cand
		for _, c := range part {
			mv := false
			for _, k := range []struct {
				kind string
				m    map[volfmt.SHA]listed
			}{{kRecipes, w.recipes}, {kLoose, w.loose}} {
				if o, ok := k.m[c.h]; ok {
					trash := w.trashOne
					if k.kind == kRecipes {
						trash = w.trashRecipe
					}
					if err := trash(k.kind, c.h, o); err != nil {
						if errors.Is(err, errMoved) {
							mv = true
							continue
						}
						return err
					}
				}
			}
			if mv {
				moved = append(moved, c)
				continue
			}
			deleted[c.h] = true
			done = append(done, c)
			w.st.Deleted++
		}
		if err := w.untomb(moved); err != nil {
			return err
		}
		if err := w.markDeleted(done, true); err != nil {
			return err
		}
	}
	return nil
}

func (w *sweeper) deletePacks(cs []cand) error {
	if w.cfg.DryRun {
		w.st.DeletedPacks += len(cs)
		return nil
	}
	for a := 0; a < len(cs); a += deleteBatch {
		part, err := w.tomb(cs[a:min(a+deleteBatch, len(cs))])
		if err != nil {
			return err
		}
		var done, moved []cand
		for _, c := range part {
			pieces, ferr := w.packPieces(c.h)
			if err := w.trashOne(kPacks, c.h, w.packs[c.h]); err != nil {
				if errors.Is(err, errMoved) {
					moved = append(moved, c)
					continue
				}
				return err
			}
			if ferr == nil {
				w.cs.catalogDrop(c.h, pieces)
			}
			done = append(done, c)
			w.st.DeletedPacks++
		}
		if err := w.untomb(moved); err != nil {
			return err
		}
		if err := w.markDeleted(done, false); err != nil {
			return err
		}
	}
	return nil
}

// untomb clears the tombstones of objects the run did not delete after all.
func (w *sweeper) untomb(cs []cand) error {
	if w.cfg.DryRun || len(cs) == 0 {
		return nil
	}
	return inParts(len(cs), 1000, func(a, b int) error {
		_, _, _, err := w.kv.Update(func(tx Tx) (any, error) {
			for _, c := range cs[a:b] {
				key := w.cs.f2gKey(c.kind, c.h)
				if g, ok := decG(must(tx.Get(key))); ok && g.st == gsTomb {
					tx.Clear(key)
				}
			}
			return nil, nil
		})
		return err
	})
}

// markDeleted records the deletions.
func (w *sweeper) markDeleted(cs []cand, chunks bool) error {
	now := time.Now().UnixMilli()
	return inParts(len(cs), 1000, func(a, b int) error {
		_, _, _, err := w.kv.Update(func(tx Tx) (any, error) {
			for _, c := range cs[a:b] {
				key := w.cs.f2gKey(c.kind, c.h)
				if g, ok := decG(must(tx.Get(key))); ok && g.st == gsTomb {
					tx.Set(key, encG(gstate{gsDeleted, now}))
				}
			}
			return nil, nil
		})
		return err
	})
}

// packPieces reads a pack's footer (two small ranged GETs).
func (w *sweeper) packPieces(pk volfmt.SHA) ([]volfmt.SHA, error) {
	key := w.cs.s3.objKey(kPacks, pk.String())
	tail, err := w.cs.s3.getTail(key, 8)
	if err != nil || len(tail) != 8 {
		return nil, fmt.Errorf("pack %s trailer: %v", pk, err)
	}
	n := int64(binary.LittleEndian.Uint32(tail))
	body, err := w.cs.s3.getTail(key, n+8)
	if err != nil {
		return nil, err
	}
	return footerShas(body)
}

func footerShas(b []byte) ([]volfmt.SHA, error) {
	refs, err := footerRefs(volfmt.SHA{}, b)
	if err != nil {
		return nil, err
	}
	out := make([]volfmt.SHA, len(refs))
	for i, r := range refs {
		out[i] = r.Sha
	}
	return out, nil
}

// trashRecipe moves a tombstoned chunk's recipe row to trash, in one
// transaction that checks the tombstone is still the sweep's.
func (w *sweeper) trashRecipe(_ string, h volfmt.SHA, o listed) error {
	if w.lost.Load() {
		return errors.New("sweep lease lost")
	}
	r, _, _, err := w.kv.Update(func(tx Tx) (any, error) {
		if g, ok := decG(must(tx.Get(w.cs.f2gKey(gkChunk, h)))); !w.cfg.noFence && (!ok || g.st != gsTomb) {
			return false, nil
		}
		v := must(tx.Get(w.cs.f2rKey(h)))
		at, rec, ok := decRecipeRow(v)
		if !ok {
			return true, nil // already gone
		}
		if at != o.mtime.UnixMilli() {
			return false, nil // written again since the run read it
		}
		tx.Clear(w.cs.f2rKey(h))
		tx.Set(w.cs.f2tKey(h), encRecipeRow(w.now.UnixMilli(), rec))
		return true, nil
	})
	if err != nil {
		return err
	}
	if !r.(bool) {
		w.st.SkippedMoved++
		return errMoved
	}
	w.st.DeletedBytes += o.size
	return nil
}

// restore puts a live trash object back (if the original is missing) and
// removes the trash copy.
func (w *sweeper) restore(kind string, h volfmt.SHA) error {
	if w.cfg.DryRun {
		w.st.Restored++
		return nil
	}
	if kind == kRecipes {
		if _, err := w.cs.recipeRestore(h); err != nil {
			return err
		}
		w.st.Restored++
		return nil
	}
	s3 := w.cs.s3
	key, tk := s3.objKey(kind, h.String()), s3.trashKey(kind, h.String())
	if _, ok, err := s3.head(key); err != nil {
		return err
	} else if !ok {
		if err := s3.copyObject(tk, key); err != nil && !errors.Is(err, ErrNotFound) {
			return err
		}
	}
	w.st.Restored++
	// the row no longer says deleted (a stale cache would re-upload it)
	gk := gkChunk
	if kind == kPacks {
		gk = gkPack
	}
	w.kv.Update(func(tx Tx) (any, error) {
		key := w.cs.f2gKey(gk, h)
		if g, ok := decG(must(tx.Get(key))); ok && g.st != gsClaim {
			tx.Set(key, encG(gstate{gsClaim, time.Now().UnixMilli()}))
		}
		return nil, nil
	})
	return s3.deleteObject(tk)
}

func (w *sweeper) purge(kind string, h volfmt.SHA) error {
	w.st.Purged++
	if w.cfg.DryRun {
		return nil
	}
	if kind == kRecipes {
		_, _, _, err := w.kv.Update(func(tx Tx) (any, error) {
			if at, _, ok := decRecipeRow(must(tx.Get(w.cs.f2tKey(h)))); ok && at == w.trRecipes[h].mtime.UnixMilli() {
				tx.Clear(w.cs.f2tKey(h))
			}
			return nil, nil
		})
		return err
	}
	return w.cs.s3.deleteObject(w.cs.s3.trashKey(kind, h.String()))
}

// clearRows drops rows that no longer say anything: claims past the trash
// window, deletions past deletedKeep, marks of objects gone.
func (w *sweeper) clearRows() error {
	if w.cfg.DryRun {
		return nil
	}
	var cs []cand
	for k, g := range w.rows {
		h := volfmt.SHA(k[1:])
		listed := false
		if k[0] == gkChunk {
			_, a := w.recipes[h]
			_, b := w.loose[h]
			listed = a || b
		} else {
			_, listed = w.packs[h]
		}
		switch {
		case g.st == gsClaim && g.at < w.now.Add(-w.cfg.Trash).UnixMilli():
		case g.st == gsDeleted && g.at < w.now.Add(-deletedKeep).UnixMilli():
		case (g.st == gsPending) && !listed:
		default:
			continue
		}
		cs = append(cs, cand{k[0], h, g})
	}
	w.st.RowsCleared = len(cs)
	return w.setState(cs, 0, false)
}

// ---- schedule ----

// sweepLoop runs Sweep every interval (with jitter) while quit is open; a
// run that finds another holding the lease skips.
func (s *Server) sweepLoop(every, trash time.Duration) {
	if every <= 0 || s.chunks.s3 == nil {
		return
	}
	log.Printf("metad sweep: every %v, trash window %v", every, trash)
	first := time.Duration(mrand64()%uint64(every/4+1)) + 5*time.Minute
	t := time.NewTimer(first)
	defer t.Stop()
	for {
		select {
		case <-s.quit:
			return
		case <-t.C:
		}
		st, err := Sweep(s.kv, s.cfg.Prefix, s.chunks.s3, SweepConfig{Trash: trash})
		if err != nil {
			log.Printf("metad sweep: %v (stats %+v)", err, st)
		} else {
			log.Printf("metad sweep: %+v", st)
		}
		s.lastSweep.Store(&sweepResult{At: time.Now(), Stats: st, Err: fmt.Sprint(err)})
		t.Reset(every)
	}
}

type sweepResult struct {
	At    time.Time  `json:"at"`
	Stats SweepStats `json:"stats"`
	Err   string     `json:"error"`
}

func mrand64() uint64 {
	var b [8]byte
	rand.Read(b[:])
	return binary.BigEndian.Uint64(b[:])
}
