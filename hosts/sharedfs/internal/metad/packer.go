package metad

import (
	"errors"
	"fmt"
	"log"
	"os"
	"sort"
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
//  2. claim the chunks (fmt2kv.go): a chunk the sweep is deleting right now
//     is put back in the queue, so its upload lands after the delete;
//  3. a chunk whose recipe is already stored is done (a whole-chunk dedupe
//     hit, as the loose layout's create-only PUT was);
//  4. cut the rest with FastCDC, look the pieces up in the catalog, claim the
//     packs of the hits (a pack the sweep is deleting is not reused: its
//     pieces are stored again) and pack the remaining pieces;
//  5. PUT the packs, record the pieces and each recipe's packs, PUT the
//     recipes (create-only), and mark the chunks confirmed.
//
// A chunk leaves the queue only once its recipe is stored; any failure puts
// the batch's unfinished chunks back after a backoff (uploadFailed).

const (
	packWorkers  = 8
	batchChunks  = 1024        // at most this many chunks a batch (and at most packTarget bytes)
	batchFill    = time.Second // wait up to this long for a batch to fill (not with -durability s3)
	recipePutPar = 16
)

var cdc = volfmt.NewChunker(volfmt.FileCDC)

type upChunk struct {
	sha  string
	h    volfmt.SHA
	raw  []byte
	done bool
	err  error
	// pieces: offset, length and sha of each FastCDC piece
	cuts []int
	shas []volfmt.SHA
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
		if s.durability == "s3" {
			wait = time.Millisecond
		}
		fill := time.NewTimer(wait)
	collect:
		for len(batch) < batchChunks && bytes < packTarget {
			select {
			case sha := <-s.upq:
				batch = append(batch, sha)
				bytes += s.storedSize(sha)
			case <-fill.C:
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
		data, err := os.ReadFile(s.path(sha))
		if err == nil {
			c.raw, err = dedupe.Verify(sha, data)
		}
		if err != nil {
			c.err = fmt.Errorf("local copy: %w", err)
			if errors.Is(err, os.ErrNotExist) {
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
	hs := make([]volfmt.SHA, len(open))
	for i, c := range open {
		hs[i] = c.h
	}
	prev, err := s.claim(gkChunk, hs)
	if err != nil {
		return fmt.Errorf("claim: %w", err)
	}
	var todo []*upChunk
	var probe sync.WaitGroup
	var mu sync.Mutex
	sem := make(chan struct{}, recipePutPar)
	for i, c := range open {
		if prev[i] == gsTomb {
			c.err = errBusy
			continue
		}
		known := prev[i] != gsDeleted
		if known && s.recipes.fresh(c.sha) {
			c.done = true
			s.dedupeChunks.Add(1)
			continue
		}
		if !known {
			s.recipes.del(c.sha)
			mu.Lock()
			todo = append(todo, c)
			mu.Unlock()
			continue
		}
		probe.Add(1)
		sem <- struct{}{}
		go func(c *upChunk) {
			defer probe.Done()
			defer func() { <-sem }()
			_, ok, err := s.s3.head(s.s3.objKey(kRecipes, c.sha))
			s.recipeHeads.Add(1)
			mu.Lock()
			defer mu.Unlock()
			switch {
			case err != nil:
				c.err = err
			case ok:
				c.done = true
				s.dedupeChunks.Add(1)
				s.recipes.touch(c.sha)
			default:
				todo = append(todo, c)
			}
		}(c)
	}
	probe.Wait()
	if len(todo) == 0 {
		return nil
	}
	// back in queue order (the probes finish in any order): a pack keeps
	// what was written together in the order it was written, which is what
	// read-ahead along a pack relies on
	pos := make(map[*upChunk]int, len(open))
	for i, c := range open {
		pos[c] = i
	}
	sort.Slice(todo, func(i, j int) bool { return pos[todo[i]] < pos[todo[j]] })
	return s.packChunks(todo)
}

func (s *ChunkStore) packChunks(todo []*upChunk) error {
	// 4. cut and look up
	var all []volfmt.SHA
	for _, c := range todo {
		off := 0
		for _, n := range cdc.Split(c.raw) {
			c.cuts = append(c.cuts, n)
			h := volfmt.Sum(c.raw[off : off+n])
			c.shas = append(c.shas, h)
			all = append(all, h)
			off += n
		}
	}
	have, err := s.catalogGet(all)
	if err != nil {
		have = map[volfmt.SHA]volfmt.ChunkRef{} // the catalog is a hint
		s.catalogErrs.Add(1)
	}
	if len(have) > 0 {
		var pks []volfmt.SHA
		seen := map[volfmt.SHA]bool{}
		for _, r := range have {
			if !seen[r.Pack] {
				seen[r.Pack] = true
				pks = append(pks, r.Pack)
			}
		}
		prev, err := s.claim(gkPack, pks)
		if err != nil {
			return fmt.Errorf("claim packs: %w", err)
		}
		bad := map[volfmt.SHA]bool{}
		for i, p := range pks {
			if prev[i] == gsTomb || prev[i] == gsDeleted {
				bad[p] = true
			}
		}
		for h, r := range have {
			if bad[r.Pack] {
				delete(have, h)
			}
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
			if _, ok := have[h]; ok || added[h] {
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
			pb.Add(h, piece)
			newBytes += n
		}
	}
	if pb.Count() > 0 {
		pbs = append(pbs, pb)
	}
	// 5. PUT the packs
	refs := map[volfmt.SHA]volfmt.ChunkRef{}
	for h, r := range have {
		refs[h] = r
	}
	var newRefs []volfmt.ChunkRef
	var wg sync.WaitGroup
	var mu sync.Mutex
	var putErr error
	for _, b := range pbs {
		wg.Add(1)
		go func(b *volfmt.PackBuilder) {
			defer wg.Done()
			// zstd's default level, the level clients compressed chunks at
			// before: on a toolchain tree (150 MB of files over 64 KiB) it
			// stores 0.2% less than the old per-chunk objects, fastest 4.5%
			// more, for ~10% more metad CPU (about 7 core seconds per GiB
			// of new compressible bytes, cutting and hashing included).
			// Frames that do not compress are stored bare (the
			// incompressible sample), so random data costs no zstd pass.
			body, psha, prs := b.FinishAt(zstd.SpeedDefault)
			err := s.putRetry(s.s3.objKey(kPacks, psha.String()), body)
			mu.Lock()
			defer mu.Unlock()
			if err != nil {
				if putErr == nil {
					putErr = fmt.Errorf("pack put: %w", err)
				}
				return
			}
			s.packPuts.Add(1)
			s.s3PutBytes.Add(int64(len(body)))
			for _, r := range prs {
				refs[r.Sha] = r
				newRefs = append(newRefs, r)
			}
		}(b)
	}
	wg.Wait()
	if putErr != nil {
		return putErr
	}
	s.newPieceBytes.Add(int64(newBytes))
	if err := s.catalogPut(newRefs); err != nil {
		s.catalogErrs.Add(1) // a hint: dedupe only
	}
	// recipes
	recs := make([][]byte, len(todo))
	rows := map[volfmt.SHA][]volfmt.SHA{}
	for i, c := range todo {
		rec, err := buildRecipe(c, refs)
		if err != nil {
			c.err = err
			continue
		}
		recs[i] = volfmt.Encode(volfmt.EncodeRecipe(rec))
		rows[c.h] = rec.Packs()
	}
	if err := s.recipePacksPut(rows); err != nil {
		return fmt.Errorf("recipe rows: %w", err)
	}
	sem := make(chan struct{}, recipePutPar)
	for i, c := range todo {
		if recs[i] == nil {
			continue
		}
		wg.Add(1)
		sem <- struct{}{}
		go func(c *upChunk, blob []byte) {
			defer wg.Done()
			defer func() { <-sem }()
			created, err := s.putCreateRetry(s.s3.objKey(kRecipes, c.sha), blob)
			if err != nil {
				c.err = fmt.Errorf("recipe put: %w", err)
				return
			}
			s.recipePuts.Add(1)
			s.s3PutBytes.Add(int64(len(blob)))
			if created {
				s.recipes.put(c.sha, blob)
			}
			c.done = true
		}(c, recs[i])
	}
	wg.Wait()
	return nil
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

func (s *ChunkStore) putRetry(key string, body []byte) error {
	_, err := s.putCreateRetry(key, body)
	return err
}

// putCreateRetry is a create-only PUT, retried; it reports whether it created.
func (s *ChunkStore) putCreateRetry(key string, body []byte) (bool, error) {
	for i := 0; ; i++ {
		created, err := s.s3.putObject(key, body, true)
		if err == nil {
			return created, nil
		}
		s.s3Errs.Add(1)
		if !retryable(err) || i >= 4 {
			return false, err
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
	becameStuck := !st.stuck && !errors.Is(err, errBusy) && (st.attempts >= stuckAfter || !retryable(err))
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
		t := time.NewTimer(time.Until(deadline))
		select {
		case err := <-ch:
			t.Stop()
			if err == nil {
				return nil
			}
			if !retryable(err) && !errors.Is(err, errBusy) || time.Now().After(deadline) {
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
