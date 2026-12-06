package metad

import (
	"errors"
	"fmt"
	"log"
	"net"
	"os"
	"runtime"
	"sync"
	"time"

	"github.com/klauspost/compress/zstd"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/dedupe"
	"github.com/kortix-ai/platinum/hosts/volfmt"
)

// The write-behind uploader in format 2. Workers take batches of queued
// chunks (up to a pack's worth, waiting briefly for a batch to fill) and for
// each batch:
//
//  1. read and verify each chunk's local copy;
//  2. a chunk whose recipe this process stored or claimed within knownTTL
//     is done (a whole-chunk dedupe hit);
//  3. cut the rest with FastCDC, look the pieces up in the catalog, claim the
//     packs of the hits (recipes.go: a pack that is gone is not reused, its
//     pieces are stored again) and pack the remaining pieces;
//  4. PUT the packs, then the recipes (which name only those packs and the
//     claimed ones), and mark the chunks confirmed.
//
// A chunk leaves the queue only once its recipe is stored; any failure puts
// the batch's unfinished chunks back after a backoff (uploadFailed).

const (
	// packWorkers: batches stored at once. With -durability s3 a batch is
	// what arrived within batchFillAck (a few chunks), and a client's ack
	// waits for its batch's PUTs: 8 workers held a 128-wide client to 8
	// batches per S3 round trip (585 MB/s at 100 ms PUTs; 32: 860)
	packWorkers = 32
	// maxReusePacks: a chunk reuses stored pieces from at most this many
	// packs (beyond, it is stored whole again in the new one). Each is one
	// more GET, in parallel, on a cold read; five versions of a file each 1%
	// changed reuse from about five.
	maxReusePacks = 8
	batchChunks   = 1024        // at most this many chunks a batch (and at most batchBytes)
	batchFill     = time.Second // wait up to this long for a batch to fill (not with -durability s3)
	// batchFillAck: with -durability s3 an ack waits for its batch, so a
	// batch fills for at most this long: the most batching adds to a
	// durable write's ack (beside the PUTs it then waits for)
	batchFillAck = time.Millisecond
	// batchArrivePoll: how often a lone chunk's batch (-durability s3)
	// looks again whether a PUT is still on its way (one that fails never
	// reaches the queue to wake it). Not a precise sleep: a timer this
	// short fires on the runtime's next poll, often ~1 ms later, which
	// is why a lone chunk with nothing arriving does not wait for one.
	batchArrivePoll = 50 * time.Microsecond
	recipePutPar    = 16
)

var cdc = volfmt.NewChunker(volfmt.FileCDC)

type upChunk struct {
	sha  string
	h    volfmt.SHA
	raw  []byte
	bare bool   // raw is known not to compress (freshChunk)
	mid  []byte // sha256 state after raw (freshChunk; nil: unknown)
	// base, lo, hi: a delta PUT's base and the extent of its ranges
	// (freshChunk): the pieces outside it are base's (reuseCuts)
	base   string
	lo, hi int
	done   bool
	err    error
	// pieces: offset, length and sha of each FastCDC piece
	cuts  []int
	shas  []volfmt.SHA
	fresh bool // stored whole again (its pieces were spread over too many packs)
}

// batcher forms batches from the upload queue: one batcher, so chunks that
// arrive together share packs (a worker each would split them into a pack
// per chunk), handed to packWorkers workers.
func (s *ChunkStore) batcher(quit <-chan struct{}) {
	batches := make(chan []string)
	for i := 0; i < packWorkers; i++ {
		go func() {
			for {
				select {
				case b := <-batches:
					s.uploadBatch(b)
				case <-quit:
					return
				}
			}
		}()
	}
	for {
		var first string
		select {
		case first = <-s.upq:
		case <-quit:
			return
		}
		batch := []string{first}
		bytes := s.storedSize(first)
		wait := batchFill
		ack := s.durability == "s3"
		if ack {
			// a client's ack waits on this batch: fill it only as long as
			// a pack's worth keeps arriving (a writer streams 64 PUTs at
			// once), at most batchFillAck. A lone chunk with no other PUT
			// on its way (an fsync of a small write) goes at once: the
			// window would only add to that fsync, and group nothing.
			wait = batchFillAck
		}
		fill := time.NewTimer(wait)
	collect:
		for len(batch) < batchChunks && bytes < batchBytes {
			var recheck <-chan time.Time
			if ack && len(batch) == 1 {
				if len(s.upq) == 0 && s.arriving.Load() == 0 {
					break collect
				}
				recheck = time.After(batchArrivePoll)
			}
			select {
			case sha := <-s.upq:
				batch = append(batch, sha)
				bytes += s.storedSize(sha)
			case <-recheck:
			case <-fill.C:
				s.fillWaits.Add(1)
				break collect
			case <-quit:
				fill.Stop()
				return
			}
		}
		fill.Stop()
		select {
		case batches <- batch:
		case <-quit:
			return
		}
	}
}

// storing: a put is storing sha's local copy now (a retried upload of an
// overlapped PUT, store.go putOverlapped, may run before the copy is
// there: it is not "gone", it is not there yet).
func (s *ChunkStore) storing(sha string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.publishing[sha] != nil
}

// storedSize: a queued chunk's local size (its stored form; 0 if unknown).
func (s *ChunkStore) storedSize(sha string) int64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	if e := s.ents[sha]; e != nil {
		return e.size
	}
	return 0
}

func (s *ChunkStore) uploadBatch(shas []string) {
	cs := make([]*upChunk, 0, len(shas))
	for _, sha := range shas {
		c := &upChunk{sha: sha, h: mustSHA(sha)}
		if s.takeClaimFirst(sha) {
			// the peer of a pair may have stored it already (pair.go)
			if ok, err := s.claimChunk(c.h); err == nil && ok {
				s.pairClaimed.Add(1)
				s.takeFresh(sha)
				c.done = true
				cs = append(cs, c)
				continue
			}
		}
		if fc := s.takeFresh(sha); fc != nil {
			// what its PUT kept: no read back, no decode (fresh.go)
			c.raw, c.bare, c.mid = fc.raw, fc.bare, fc.state
			c.base, c.lo, c.hi = fc.base, fc.lo, fc.hi
			cs = append(cs, c)
			continue
		}
		data, err := os.ReadFile(s.path(sha))
		if err == nil {
			if s.verifiedRecently(sha) {
				// checked against its name when it was stored, moments
				// ago: decode only (each piece is hashed below anyway, and
				// a read assembles and checks the whole chunk)
				c.raw, err = dedupe.Decode(data)
			} else {
				c.raw, err = dedupe.Verify(sha, data)
			}
		}
		if err != nil {
			c.err = fmt.Errorf("local copy: %w", err)
			if errors.Is(err, os.ErrNotExist) && !s.storing(sha) {
				// gone locally (dropped by hand): nothing to upload
				c.err, c.done = nil, true
			}
		}
		cs = append(cs, c)
	}
	err := s.storeChunks(cs)
	for _, c := range cs {
		switch {
		case c.done:
			s.uploadDone(c.sha)
		case c.err != nil:
			s.uploadFailed(c.sha, c.err)
		case err != nil:
			s.uploadFailed(c.sha, err)
		default:
			s.uploadFailed(c.sha, errors.New("not stored"))
		}
	}
}

// storeChunks stores the chunks not yet done (marking each done or failed);
// an error fails every chunk still open.
func (s *ChunkStore) storeChunks(cs []*upChunk) error {
	var open []*upChunk
	for _, c := range cs {
		if c.done || c.err != nil {
			continue
		}
		if c.sha == zeroChunk {
			c.done = true // never stored: every reader knows its bytes
			continue
		}
		open = append(open, c)
	}
	if len(open) == 0 {
		return nil
	}
	var todo []*upChunk
	for _, c := range open {
		if s.known.has(okRecipe, c.h) {
			c.done = true // a whole-chunk dedupe hit: no cut, no PUT
			s.dedupeChunks.Add(1)
			continue
		}
		todo = append(todo, c)
	}
	if len(todo) == 0 {
		return nil
	}
	// todo keeps queue order: a pack holds what was written together in
	// the order it was written, which read-ahead along a pack relies on
	return s.packChunks(todo)
}

func (s *ChunkStore) packChunks(todo []*upChunk) error {
	// 4. cut and hash (the batch's chunks at once: a batch is up to
	// batchBytes, and an ack may wait on it), then look up
	var cw sync.WaitGroup
	csem := make(chan struct{}, runtime.GOMAXPROCS(0))
	for _, c := range todo {
		cw.Add(1)
		csem <- struct{}{}
		go func(c *upChunk) {
			defer cw.Done()
			defer func() { <-csem }()
			if c.base != "" {
				if b := s.baseCuts(c.base); b != nil {
					c.cuts, c.shas = reuseCuts(c.raw, b, c.lo, c.hi)
					s.cutReuse.Add(1)
					return
				}
			}
			off := 0
			for _, n := range cdc.Split(c.raw) {
				c.cuts = append(c.cuts, n)
				c.shas = append(c.shas, volfmt.Sum(c.raw[off:off+n]))
				off += n
			}
		}(c)
	}
	cw.Wait()
	for _, c := range todo {
		s.noteCuts(c.sha, c.cuts, c.shas, len(c.raw)) // the base of a later delta
	}
	var all []volfmt.SHA
	for _, c := range todo {
		if !c.fresh { // a chunk stored whole again reuses nothing
			all = append(all, c.shas...)
		}
	}
	have := s.catalog.lookup(all)
	if len(have) > 0 {
		var pks []volfmt.SHA
		seen := map[volfmt.SHA]bool{}
		for _, r := range have {
			if !seen[r.Pack] {
				seen[r.Pack] = true
				pks = append(pks, r.Pack)
			}
		}
		bad, err := s.claimPacks(pks)
		if err != nil {
			return fmt.Errorf("claim packs: %w", err)
		}
		for h, r := range have {
			if bad[r.Pack] {
				delete(have, h)
			}
		}
	}
	// A chunk whose stored pieces sit in more than maxReusePacks packs (a
	// file patched over many upload batches) is stored whole again: a cold
	// read of it is then one ranged GET, not one per pack. Its old copies
	// go when the sweep finds them unnamed.
	for _, c := range todo {
		ps := map[volfmt.SHA]bool{}
		for _, h := range c.shas {
			if r, ok := have[h]; ok {
				ps[r.Pack] = true
			}
		}
		if len(ps) > maxReusePacks {
			c.fresh = true
			s.rewrites.Add(1)
		}
	}
	// pack the new pieces (each once)
	var pbs []*volfmt.PackBuilder
	pb := volfmt.NewPackBuilder()
	newBytes := 0
	added := map[volfmt.SHA]bool{}
	for _, c := range todo {
		off := 0
		for i, n := range c.cuts {
			h := c.shas[i]
			piece := c.raw[off : off+n]
			off += n
			if _, ok := have[h]; (ok && !c.fresh) || added[h] {
				continue
			}
			if i < len(c.cuts)-1 && allZero(piece) {
				continue // left out of the recipe: uncovered bytes are zero
			}
			added[h] = true
			if pb.Len() >= packTarget {
				pbs = append(pbs, pb)
				pb = volfmt.NewPackBuilder()
			}
			if pb.Count() == 0 && c.mid != nil {
				// a pack that turns out to be exactly this chunk is named
				// from the hash its PUT made (volfmt KnownPrefix)
				pb.KnownPrefix(c.raw, c.mid)
			}
			// by reference: c.raw outlives the packs (they are PUT below)
			pb.AddRef(h, piece, c.bare)
			newBytes += n
		}
	}
	if pb.Count() > 0 {
		pbs = append(pbs, pb)
	}
	// 5. finish the packs (their names and the refs of their pieces are
	// known before they are sent), then PUT the packs and the recipes
	// together: a chunk is done once its recipe and every new pack it
	// names are stored. A recipe whose pack PUT failed names a pack that
	// is not there: nothing relies on it (the chunk is not confirmed, and
	// claimChunk checks a recipe's packs before it relies on one), and the
	// retry stores the chunk again over it.
	refs := map[volfmt.SHA]volfmt.ChunkRef{}
	for h, r := range have {
		refs[h] = r
	}
	type built struct {
		body [][]byte
		sha  volfmt.SHA
		n    int
		ok   bool
	}
	packs := make([]*built, len(pbs))
	var newRefs []volfmt.ChunkRef
	var fw sync.WaitGroup
	var mu sync.Mutex
	for i, b := range pbs {
		fw.Add(1)
		go func(i int, b *volfmt.PackBuilder) {
			defer fw.Done()
			// zstd's default level, the level clients compressed chunks at
			// before. Frames that do not compress are stored bare (the
			// incompressible sample), so random data costs no zstd pass;
			// in segments: frames stored raw are the chunks' own bytes,
			// sent without a copy
			body, psha, prs := b.FinishParts(zstd.SpeedDefault)
			n := 0
			for _, seg := range body {
				n += len(seg)
			}
			mu.Lock()
			defer mu.Unlock()
			packs[i] = &built{body: body, sha: psha, n: n}
			for _, r := range prs {
				refs[r.Sha] = r
				newRefs = append(newRefs, r)
			}
		}(i, b)
	}
	fw.Wait()
	s.newPieceBytes.Add(int64(newBytes))
	var wg sync.WaitGroup
	for _, p := range packs {
		wg.Add(1)
		go func(p *built) {
			defer wg.Done()
			if err := s.putRetry(s.s3.objKey(kPacks, p.sha.String()), p.body, p.sha.String(), true); err != nil {
				log.Printf("metad chunks: pack %.12s put: %v", p.sha, err)
				return
			}
			s.packPuts.Add(1)
			s.known.put(okPack, p.sha)
			s.s3PutBytes.Add(int64(p.n))
			p.ok = true
		}(p)
	}
	newPack := map[volfmt.SHA]*built{}
	for _, p := range packs {
		newPack[p.sha] = p
	}
	// every recipe of the batch at once (s3PutSlots bounds the process):
	// 16 at a time made a batch of n chunks n/16 S3 round trips
	stored := make([]bool, len(todo))
	var needs [][]*built
	for i, c := range todo {
		rec, err := buildRecipe(c, refs)
		if err != nil {
			c.err = err
			needs = append(needs, nil)
			continue
		}
		var mine []*built
		for _, pk := range rec.Packs() {
			if p := newPack[pk]; p != nil {
				mine = append(mine, p)
			}
		}
		needs = append(needs, mine)
		wg.Add(1)
		go func(i int, c *upChunk, raw []byte) {
			defer wg.Done()
			if err := s.recipePut(c.h, raw); err != nil {
				c.err = fmt.Errorf("recipe put: %w", err)
				return
			}
			stored[i] = true
		}(i, c, volfmt.EncodeRecipe(rec))
	}
	wg.Wait()
	var okRefs []volfmt.ChunkRef
	for _, r := range newRefs {
		if p := newPack[r.Pack]; p != nil && p.ok {
			okRefs = append(okRefs, r)
		}
	}
	s.catalog.add(okRefs)
	for i, c := range todo {
		if !stored[i] {
			continue
		}
		ok := true
		for _, p := range needs[i] {
			ok = ok && p.ok
		}
		if ok {
			c.done = true
		} else {
			s.known.del(okRecipe, c.h)
			c.err = errors.New("pack put failed")
		}
	}
	return nil
}

// claimPacks claims packs (recipes.go claimPack), several at once; the
// packs found gone are returned.
func (s *ChunkStore) claimPacks(pks []volfmt.SHA) (map[volfmt.SHA]bool, error) {
	bad := map[volfmt.SHA]bool{}
	var mu sync.Mutex
	var first error
	var wg sync.WaitGroup
	sem := make(chan struct{}, recipePutPar)
	for _, pk := range pks {
		if s.known.has(okPack, pk) {
			continue
		}
		wg.Add(1)
		sem <- struct{}{}
		go func(pk volfmt.SHA) {
			defer wg.Done()
			defer func() { <-sem }()
			ok, err := s.claimPack(pk)
			mu.Lock()
			defer mu.Unlock()
			if err != nil && first == nil {
				first = err
			}
			if !ok {
				bad[pk] = true
			}
		}(pk)
	}
	wg.Wait()
	return bad, first
}

func buildRecipe(c *upChunk, refs map[volfmt.SHA]volfmt.ChunkRef) (*volfmt.Recipe, error) {
	rec := &volfmt.Recipe{}
	idx := map[volfmt.SHA]uint32{}
	off := 0
	for i, n := range c.cuts {
		h := c.shas[i]
		at := off
		off += n
		r, ok := refs[h]
		if !ok {
			if i < len(c.cuts)-1 && allZero(c.raw[at:at+n]) {
				continue
			}
			return nil, fmt.Errorf("chunk %.12s: piece %s has no ref", c.sha, h)
		}
		ci, ok := idx[h]
		if !ok {
			ci = uint32(len(rec.Chunks))
			idx[h] = ci
			rec.Chunks = append(rec.Chunks, r)
		}
		rec.Spans = append(rec.Spans, volfmt.RecipeSpan{Off: uint32(at), Len: uint32(n), Chunk: ci})
	}
	if err := rec.Validate(); err != nil {
		return nil, err
	}
	if recipeLen(rec) != len(c.raw) {
		return nil, fmt.Errorf("chunk %.12s: recipe length %d of %d", c.sha, recipeLen(rec), len(c.raw))
	}
	return rec, nil
}

func allZero(b []byte) bool {
	for len(b) >= 8 {
		if b[0]|b[1]|b[2]|b[3]|b[4]|b[5]|b[6]|b[7] != 0 {
			return false
		}
		b = b[8:]
	}
	for _, x := range b {
		if x != 0 {
			return false
		}
	}
	return true
}

// putRetry is a PUT (create-only: 412, already there, is success),
// retried. With -durability s3 a client's ack waits on it, so it hedges
// sooner.
func (s *ChunkStore) putRetry(key string, body net.Buffers, bodySha string, createOnly bool) error {
	hedge := &s3Hedge
	if s.durability == "s3" {
		hedge = &s3HedgeAck
	}
	for i := 0; ; i++ {
		s3PutSlot <- struct{}{}
		_, err := s.s3.putObjectH(key, body, bodySha, createOnly, hedge)
		<-s3PutSlot
		if err == nil {
			return nil
		}
		s.s3Errs.Add(1)
		if !retryable(err) || i >= 4 {
			return err
		}
		s.s3Retries.Add(1)
		time.Sleep(backoff(i))
	}
}

// uploadDone: the chunk is stored in S3 (or never needs to be).
func (s *ChunkStore) uploadDone(sha string) {
	s.mu.Lock()
	st := s.ups[sha]
	delete(s.ups, sha)
	delete(s.queued, sha)
	s.mu.Unlock()
	if st != nil && st.stuck {
		s.stuck.Add(-1)
		log.Printf("metad chunks: s3 upload %s recovered after %d failed attempts", sha[:12], st.attempts)
	}
	s.s3Puts.Add(1)
	s.confirm(sha)
	s.pending.Add(-1)
	s.wake(sha, nil)
}

// uploadFailed: one more failed attempt; the chunk is handed back to the
// workers after a backoff.
func (s *ChunkStore) uploadFailed(sha string, err error) {
	s.mu.Lock()
	st := s.ups[sha]
	if st == nil {
		st = &upState{first: time.Now()}
		s.ups[sha] = st
	}
	st.attempts++
	st.lastErr = err.Error()
	becameStuck := !st.stuck && (st.attempts >= stuckAfter || !retryable(err))
	if becameStuck {
		st.stuck = true
	}
	n := st.attempts
	s.mu.Unlock()
	s.s3Retries.Add(1)
	if becameStuck {
		s.stuck.Add(1)
		log.Printf("metad chunks: s3 upload %s stuck after %d attempts (still retrying): %v", sha[:12], n, err)
	}
	s.wake(sha, err)
	time.AfterFunc(backoff(n-1), func() {
		select {
		case s.upq <- sha:
		case <-s.quit:
		}
	})
}

// waitStored blocks until sha's upload succeeds, an attempt fails, or the
// deadline passes (-durability s3).
func (s *ChunkStore) waitStored(sha string, deadline time.Time) error {
	return s.waitStoredQ(sha, deadline, nil)
}

// waitStoredQ: waitStored; queued (nil: none) is called once sha is in the
// upload queue or stored (it may be called again: it must be idempotent).
func (s *ChunkStore) waitStoredQ(sha string, deadline time.Time, queued func()) error {
	if queued != nil {
		defer queued()
	}
	for {
		ch := make(chan error, 1)
		s.mu.Lock()
		if e := s.ents[sha]; e != nil && e.confirmed {
			s.mu.Unlock()
			return nil
		}
		s.waiters[sha] = append(s.waiters[sha], ch)
		s.mu.Unlock()
		s.enqueue(sha)
		if queued != nil {
			queued()
		}
		t := time.NewTimer(time.Until(deadline))
		select {
		case err := <-ch:
			t.Stop()
			if err == nil {
				return nil
			}
			if !retryable(err) || time.Now().After(deadline) {
				return err
			}
		case <-t.C:
			return errors.New("s3 upload timed out")
		}
	}
}

func (s *ChunkStore) wake(sha string, err error) {
	s.mu.Lock()
	ws := s.waiters[sha]
	delete(s.waiters, sha)
	s.mu.Unlock()
	for _, ch := range ws {
		ch <- err
	}
}
