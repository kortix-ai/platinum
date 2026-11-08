package volgw

// Format 1 to format 2 conversion of one commit's image.
//
// A format 1 volume stores every block of its image whole, as blocks/<sha>.
// A format 2 volume stores a block as a recipe over chunks in packs
// (recipes/<sha>, packs/<sha>), found through the chunk catalog. The commit
// itself (image.json, the map segments, index.bin) is the same in both: a
// block is named by the sha of its bytes whichever way it is stored. So
// converting a volume writes recipes and packs for the blocks its head image
// names and touches nothing else; the control plane then flips vol_format
// once the host reports the whole head verified (vol/convert.ts).
//
// What it never does: delete or overwrite a block object, write a commit, or
// take the volume's lock. The whole copies stay in place and stay reached by
// the commits that name them, so only the sweep can ever remove them, after
// the commits that name them are gone and the trash floor has passed. Readers
// of either format read both, so a conversion that stops half way (or whose
// flip never comes) leaves a volume that reads and writes as before.
//
// The work is the format 2 writer's, run on a committed image instead of a
// mount's epoch: each non-hole block is cut along the files that own it (the
// head's own index gives their extents, or a full walk of the image when it
// has none), chunks the org already stores are claimed and reused (every
// reuse claims its pack, as a commit's writer does), the rest are packed and
// stored, and every block's recipe is written. Blocks go through the writer in
// batches of BatchBlocks, a few at a time; a file that straddles a batch edge
// is cut there, which costs one chunk of dedup per edge and nothing else.
//
// Resumable: the shas of blocks whose recipes were stored are kept on local
// disk for convertDoneTTL, so a rerun after a crash or a head that moved
// (the next pass over a volume written meanwhile) stores only what is left.
// The TTL sits far under the sweep's trash floor, so a pack a skipped block's
// recipe names was written or claimed hours, never days, ago.
//
// Verified before it reports: every distinct block is assembled from its
// recipe alone (read fresh from the store, past every cache), checked against
// the sha the map names, and compared byte for byte with the whole copy
// stored under blocks/<sha> when there is one. A block that fails is
// converted again once, ignoring the journal; one that fails again is
// reported, and the result's Verified stays false.

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"sync"
	"sync/atomic"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

const (
	// convertBatchBlocks is how many image blocks go through the writer at once.
	convertBatchBlocks = 1024
	// convertParallelBatches is how many batches run at once.
	convertParallelBatches = 2
	// convertDoneTTL is how long a stored recipe is taken as done without
	// being looked at again.
	convertDoneTTL = 6 * time.Hour
	// convertVerifyWidth is how many blocks are verified at once.
	convertVerifyWidth = 64
	// convertTries bounds one batch's attempts.
	convertTries = 3
)

// ConvertReq asks for the head image of a format 1 volume to be re-chunked.
type ConvertReq struct {
	OrgID    string           `json:"orgId"`
	VolumeID string           `json:"volumeId"`
	Commit   volimg.CommitRef `json:"commit"`
	// BatchBlocks and Parallel override the defaults (tests, tuning).
	BatchBlocks int `json:"batchBlocks,omitempty"`
	Parallel    int `json:"parallel,omitempty"`
	// VerifyOnly stores nothing: it only verifies the recipes that exist.
	VerifyOnly bool `json:"verifyOnly,omitempty"`
	// SkipStored leaves a block that has a recipe already as it is (the
	// finish of a live conversion: a moved mount stored it), so a recipe a
	// live writer just wrote is never written over. It is verified like any.
	SkipStored bool `json:"skipStored,omitempty"`
	// Base, when set, names a commit whose conversion already verified: only
	// the blocks of Commit that Base does not name are converted and verified,
	// and no file extents are read (a delta is small; the cut is only dedup).
	Base *volimg.CommitRef `json:"base,omitempty"`
	// MaxDeltaBlocks refuses (delta_too_large) a delta of more distinct blocks
	// than this before any of it is converted. 0 is no limit.
	MaxDeltaBlocks int `json:"maxDeltaBlocks,omitempty"`
}

// ConvertResult says what a conversion did. Verified is the only field the
// control plane's flip rests on.
type ConvertResult struct {
	CommitID string `json:"commitId"`
	ImageSha string `json:"imageSha"`
	// Blocks are the image's non-hole blocks; Distinct the distinct shas. With
	// a Base they are the blocks and shas the base does not have.
	Blocks   int `json:"blocks"`
	Distinct int `json:"distinct"`
	// BaseDistinct counts the distinct shas the base already holds (0 without a base).
	BaseDistinct int `json:"baseDistinct,omitempty"`
	// Skipped distinct blocks were recipes stored earlier (the journal).
	Skipped int `json:"skipped"`
	// Converted distinct blocks were planned and stored by this run.
	Converted   int  `json:"converted"`
	Batches     int  `json:"batches"`
	FilesCut    int  `json:"filesCut"`
	WalkedImage bool `json:"walkedImage,omitempty"`
	// Recipes, RawBlocks (stored whole after a plan failed its own check),
	// Packs, NewChunks, DedupChunks, NewBytes and UploadedBytes sum the
	// writer's results over the batches.
	Recipes       int   `json:"recipes"`
	RawBlocks     int   `json:"rawBlocks"`
	Packs         int   `json:"packs"`
	NewChunks     int   `json:"newChunks"`
	DedupChunks   int   `json:"dedupChunks"`
	NewBytes      int64 `json:"newBytes"`
	UploadedBytes int64 `json:"uploadedBytes"`
	CatalogErrors int   `json:"catalogErrors"`
	// Verified blocks assembled from their recipe and matched their sha;
	// WholeCompared of those were also compared byte for byte with the
	// stored whole block; Failed did not verify (after the redo).
	Verified      int  `json:"verifiedBlocks"`
	WholeCompared int  `json:"wholeCompared"`
	Failed        int  `json:"failed"`
	Redone        int  `json:"redone,omitempty"`
	AllVerified   bool `json:"verified"`
	// LogicalBytes is the image's non-hole bytes (what was read, counting a
	// block each time the image names it).
	LogicalBytes int64 `json:"logicalBytes"`
	IndexMs      int64 `json:"indexMs"`
	ConvertMs    int64 `json:"convertMs"`
	VerifyMs     int64 `json:"verifyMs"`
	ElapsedMs    int64 `json:"elapsedMs"`
	// ConvertMBps is logical bytes of the blocks this run converted per second
	// of the convert phase; StoredMBps the bytes it uploaded per second of it.
	ConvertMBps float64 `json:"convertMBps"`
	StoredMBps  float64 `json:"storedMBps"`
}

// convertSlots bounds the conversions a gateway runs at once: each hashes and
// compresses at a core's worth of speed per planner worker.
var convertSlots = make(chan struct{}, 1)

var convertJournals sync.Map // org -> *convertJournal

type convertJournal struct {
	mu   sync.Mutex
	path string
	done map[string]int64 // sha -> unix seconds the recipe was stored
}

func (g *Gateway) convertJournal(org string) *convertJournal {
	if v, ok := convertJournals.Load(org); ok {
		return v.(*convertJournal)
	}
	j := &convertJournal{done: map[string]int64{}}
	if g.cfg.ScratchDir != "" {
		j.path = filepath.Join(g.cfg.ScratchDir, "convert", org+".json")
		if b, err := os.ReadFile(j.path); err == nil {
			_ = json.Unmarshal(b, &j.done)
		}
	}
	v, _ := convertJournals.LoadOrStore(org, j)
	return v.(*convertJournal)
}

func (j *convertJournal) fresh(sha string, now time.Time) bool {
	j.mu.Lock()
	defer j.mu.Unlock()
	t, ok := j.done[sha]
	return ok && now.Sub(time.Unix(t, 0)) < convertDoneTTL
}

func (j *convertJournal) forget(shas []string) {
	j.mu.Lock()
	for _, s := range shas {
		delete(j.done, s)
	}
	j.mu.Unlock()
}

// mark records shas whose recipes are stored and saves the journal, dropping
// entries past the TTL. A save that fails only costs a rerun its skips.
func (j *convertJournal) mark(shas []string, now time.Time) {
	j.mu.Lock()
	defer j.mu.Unlock()
	for _, s := range shas {
		j.done[s] = now.Unix()
	}
	for s, t := range j.done {
		if now.Sub(time.Unix(t, 0)) >= convertDoneTTL {
			delete(j.done, s)
		}
	}
	if j.path == "" {
		return
	}
	b, err := json.Marshal(j.done)
	if err != nil || os.MkdirAll(filepath.Dir(j.path), 0o700) != nil {
		return
	}
	tmp := j.path + ".tmp"
	if os.WriteFile(tmp, b, 0o600) == nil {
		_ = os.Rename(tmp, j.path)
	}
}

// Convert stores format 2 recipes (and the packs they name) for every block
// of req.Commit's image and verifies them. It writes no commit and flips
// nothing: see the file comment.
func (g *Gateway) Convert(ctx context.Context, req ConvertReq) (ConvertResult, error) {
	t0 := time.Now()
	res := ConvertResult{CommitID: req.Commit.CommitID, ImageSha: req.Commit.ImageSha}
	if req.OrgID == "" || req.VolumeID == "" || req.Commit.ImageSha == "" || req.Commit.SizeBytes <= 0 {
		return res, badRequest("orgId, volumeId and a commit with an image are required")
	}
	if _, err := volimg.ParseSHA(req.Commit.ImageSha); err != nil {
		return res, badRequest("bad image sha")
	}
	cw, ok := g.cfg.Store.(volimg.ChunkWriteStore)
	if !ok {
		return res, apiErr(501, "convert_unsupported", "this host's store cannot write format 2", nil)
	}
	// Recipes are read past every cache where the store can (S3Store).
	getRecipe := cw.GetRecipe
	if f, ok := g.cfg.Store.(volimg.FreshRecipeStore); ok {
		getRecipe = f.GetRecipeFresh
	}
	select {
	case convertSlots <- struct{}{}:
		defer func() { <-convertSlots }()
	case <-ctx.Done():
		return res, ctx.Err()
	}
	// Format 1 reads: the whole blocks are looked at first.
	ctx = volimg.WithFormat(volimg.WithVolume(ctx, req.VolumeID), 1)
	m, err := volimg.LoadImage(ctx, g.cfg.Store, req.OrgID, req.VolumeID, req.Commit)
	if err != nil {
		return res, fmt.Errorf("load image: %w", err)
	}
	nb := m.NumBlocks()
	var blocks []int64
	shaOf := map[int64]volimg.SHA{}
	distinct := map[volimg.SHA]int64{} // first block of each distinct sha
	for i := int64(0); i < nb; i++ {
		s, ok := m.BlockSHA(i)
		if !ok {
			continue
		}
		blocks = append(blocks, i)
		shaOf[i] = s
		if _, seen := distinct[s]; !seen {
			distinct[s] = i
		}
	}
	if req.Base != nil {
		// Whatever the base names was verified when the base converted; only
		// the shas it does not have are this run's work.
		bm, err := volimg.LoadImage(ctx, g.cfg.Store, req.OrgID, req.VolumeID, *req.Base)
		if err != nil {
			return res, apiErr(409, "base_unavailable", fmt.Sprintf("load base %s: %v", req.Base.CommitID, err), nil)
		}
		have := map[volimg.SHA]bool{}
		for i := int64(0); i < bm.NumBlocks(); i++ {
			if s, ok := bm.BlockSHA(i); ok {
				have[s] = true
			}
		}
		kept := blocks[:0]
		for _, b := range blocks {
			if !have[shaOf[b]] {
				kept = append(kept, b)
			}
		}
		blocks = kept
		for s := range distinct {
			if have[s] {
				delete(distinct, s)
				res.BaseDistinct++
			}
		}
		if req.MaxDeltaBlocks > 0 && len(distinct) > req.MaxDeltaBlocks {
			res.Blocks, res.Distinct = len(blocks), len(distinct)
			return res, apiErr(409, "delta_too_large", fmt.Sprintf("delta of %d blocks over the limit %d", len(distinct), req.MaxDeltaBlocks), nil)
		}
	}
	res.Blocks, res.Distinct = len(blocks), len(distinct)
	res.LogicalBytes = int64(len(blocks)) * volimg.BlockSize
	img := volimg.NewLayered(ctx, g.cfg.Store, req.OrgID, m, 0)
	journal := g.convertJournal(req.OrgID)

	if !req.VerifyOnly && len(blocks) > 0 {
		tIdx := time.Now()
		var (
			files  []volimg.FileExtents
			walked bool
		)
		if req.Base == nil {
			files, walked, err = g.convertFiles(ctx, req, img)
		}
		res.IndexMs = time.Since(tIdx).Milliseconds()
		res.WalkedImage = walked
		if err != nil {
			// The cut is only dedup: blocks with no file extents are
			// stored as pieces and verified all the same.
			g.cfg.Logf("[volgw] convert %s/%s: files: %v (cutting without them)", req.VolumeID, req.Commit.CommitID, err)
			files = nil
		}
		res.FilesCut = len(files)
		tConv := time.Now()
		if err := g.convertBlocks(ctx, req, cw, img, blocks, shaOf, files, journal, false, &res); err != nil {
			return res, err
		}
		res.ConvertMs = time.Since(tConv).Milliseconds()
		if s := float64(res.ConvertMs) / 1000; s > 0 {
			res.ConvertMBps = float64(res.Converted) * volimg.BlockSize / (1 << 20) / s
			res.StoredMBps = float64(res.UploadedBytes) / (1 << 20) / s
		}
	}

	tVer := time.Now()
	failed := g.convertVerify(ctx, req.OrgID, distinct, getRecipe, cw, &res)
	if len(failed) > 0 && !req.VerifyOnly {
		// Once more, ignoring the journal for the blocks that failed.
		shas := make([]string, 0, len(failed))
		var redo []int64
		for _, s := range failed {
			shas = append(shas, s.String())
			redo = append(redo, distinct[s])
		}
		journal.forget(shas)
		sort.Slice(redo, func(i, k int) bool { return redo[i] < redo[k] })
		g.cfg.Logf("[volgw] convert %s/%s: %d blocks failed verification; converting them again", req.VolumeID, req.Commit.CommitID, len(redo))
		var files []volimg.FileExtents
		if req.Base == nil {
			files, _, _ = g.convertFiles(ctx, req, img)
		}
		res.Redone = len(redo)
		if err := g.convertBlocks(ctx, req, cw, img, redo, shaOf, files, journal, true, &res); err != nil {
			return res, err
		}
		res.Verified, res.WholeCompared, res.Failed = 0, 0, 0
		failed = g.convertVerify(ctx, req.OrgID, distinct, getRecipe, cw, &res)
	}
	res.VerifyMs = time.Since(tVer).Milliseconds()
	res.Failed = len(failed)
	res.AllVerified = len(failed) == 0 && res.Verified == res.Distinct
	res.ElapsedMs = time.Since(t0).Milliseconds()
	g.cfg.Logf("[volgw] convert %s/%s: %d blocks (%d distinct), converted %d skipped %d, %d chunks new %d dedup, %d MiB uploaded, convert %d ms (%.0f MiB/s) verify %d ms, verified=%t failed=%d",
		req.VolumeID, req.Commit.CommitID, res.Blocks, res.Distinct, res.Converted, res.Skipped, res.NewChunks, res.DedupChunks,
		res.UploadedBytes>>20, res.ConvertMs, res.ConvertMBps, res.VerifyMs, res.AllVerified, res.Failed)
	return res, nil
}

// convertFiles returns the image's regular files with their extents: from the
// commit's own index, else from a full walk of the image. walked says which.
func (g *Gateway) convertFiles(ctx context.Context, req ConvertReq, img *volimg.Layered) (files []volimg.FileExtents, walked bool, err error) {
	if req.Commit.IndexSha != "" {
		idx, ierr := volimg.LoadIndex(ctx, g.cfg.Store, req.OrgID, req.VolumeID, req.Commit)
		if ierr == nil {
			seen := map[uint64]bool{}
			it := idx.Seek(ctx, "")
			for {
				e := it.Next()
				if e == nil {
					break
				}
				if e.Type != volimg.TypeFile || len(e.Extents) == 0 || seen[e.Ino] {
					continue
				}
				seen[e.Ino] = true
				files = append(files, volimg.FileExtents{Ino: e.Ino, Extents: append([]volimg.Extent(nil), e.Extents...)})
			}
			if err := it.Err(); err == nil {
				return files, false, nil
			}
			files = nil
		}
	}
	// No index (a commit whose index never landed) or one that will not
	// load: the helper walks the image.
	wctx, release := volimg.WithWalkHold(ctx)
	defer release()
	fs, err := volimg.StartVolfs(wctx, volimg.VolfsOptions{Helper: g.cfg.Helper}, img)
	if err != nil {
		return nil, true, err
	}
	defer fs.Close()
	ops, err := volimg.FullIndex(wctx, fs, volimg.VidOf(req.Commit.CommitID))
	if err != nil {
		return nil, true, fmt.Errorf("full index: %w", err)
	}
	seen := map[uint64]bool{}
	for _, op := range ops {
		e := op.Entry
		if op.Del || e == nil || e.Type != volimg.TypeFile || len(e.Extents) == 0 || seen[e.Ino] {
			continue
		}
		seen[e.Ino] = true
		files = append(files, volimg.FileExtents{Ino: e.Ino, Extents: append([]volimg.Extent(nil), e.Extents...)})
	}
	return files, true, nil
}

// clipFiles returns the files' extents that fall in the blocks [lo, hi),
// clipped at the edges, as the writer's input for one batch.
func clipFiles(files []volimg.FileExtents, lo, hi int64) []volimg.FileExtents {
	from, to := uint64(lo)*volimg.BlockSize, uint64(hi)*volimg.BlockSize
	var out []volimg.FileExtents
	for _, f := range files {
		var xs []volimg.Extent
		for _, x := range f.Extents {
			end := x.ImageOff + x.Len
			if end <= from || x.ImageOff >= to || x.Len == 0 {
				continue
			}
			a, b := max(x.ImageOff, from), min(end, to)
			xs = append(xs, volimg.Extent{FileOff: x.FileOff + (a - x.ImageOff), ImageOff: a, Len: b - a})
		}
		if len(xs) > 0 {
			out = append(out, volimg.FileExtents{Ino: f.Ino, Extents: xs})
		}
	}
	return out
}

// convertBlocks stores recipes for blocks (ascending image blocks), in batches.
// force ignores the journal.
func (g *Gateway) convertBlocks(ctx context.Context, req ConvertReq, cw volimg.ChunkWriteStore, img *volimg.Layered,
	blocks []int64, shaOf map[int64]volimg.SHA, files []volimg.FileExtents, journal *convertJournal, force bool, res *ConvertResult) error {
	bsz := int64(req.BatchBlocks)
	if bsz <= 0 {
		bsz = convertBatchBlocks
	}
	par := req.Parallel
	if par <= 0 {
		par = convertParallelBatches
	}
	// Batches are windows of the image: [k*bsz, (k+1)*bsz).
	type batch struct {
		lo, hi int64
		blks   []int64
	}
	var batches []*batch
	for _, b := range blocks {
		k := b / bsz
		if n := len(batches); n == 0 || batches[n-1].lo != k*bsz {
			batches = append(batches, &batch{lo: k * bsz, hi: (k + 1) * bsz})
		}
		batches[len(batches)-1].blks = append(batches[len(batches)-1].blks, b)
	}
	// Distinct shas already stored, or taken by another batch of this run
	// (the first block of a sha is the one planned; its recipe serves all).
	var mu sync.Mutex
	claimed := map[volimg.SHA]bool{}
	now := time.Now()
	var next atomic.Int64
	var wg sync.WaitGroup
	errc := make(chan error, par)
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	for w := 0; w < min(par, max(1, len(batches))); w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for ctx.Err() == nil {
				i := int(next.Add(1)) - 1
				if i >= len(batches) {
					return
				}
				b := batches[i]
				var todo []int64
				mu.Lock()
				for _, blk := range b.blks {
					s := shaOf[blk]
					if claimed[s] {
						continue
					}
					claimed[s] = true
					if !force && journal.fresh(s.String(), now) {
						res.Skipped++
						continue
					}
					todo = append(todo, blk)
				}
				mu.Unlock()
				if req.SkipStored {
					kept := todo[:0]
					for _, blk := range todo {
						if _, err := cw.GetRecipe(ctx, req.OrgID, shaOf[blk].String()); err == nil {
							mu.Lock()
							res.Skipped++
							mu.Unlock()
							continue
						}
						kept = append(kept, blk)
					}
					todo = kept
				}
				if len(todo) == 0 {
					continue
				}
				r, err := g.convertBatch(ctx, req, cw, img, b.lo, b.hi, todo, shaOf, files)
				mu.Lock()
				res.Batches++
				res.Converted += len(todo)
				res.Recipes += r.Recipes
				res.RawBlocks += r.RawBlocks
				res.Packs += r.Packs
				res.NewChunks += r.NewChunks
				res.DedupChunks += r.DedupChunks + r.WaitedChunks
				res.NewBytes += r.NewBytes
				res.UploadedBytes += r.UploadedBytes
				res.CatalogErrors += r.CatalogErrors
				mu.Unlock()
				if err != nil {
					select {
					case errc <- fmt.Errorf("blocks %d-%d: %w", todo[0], todo[len(todo)-1], err):
					default:
					}
					cancel()
					return
				}
				shas := make([]string, len(todo))
				for k, blk := range todo {
					shas[k] = shaOf[blk].String()
				}
				journal.mark(shas, time.Now())
			}
		}()
	}
	wg.Wait()
	select {
	case err := <-errc:
		return err
	default:
	}
	return ctx.Err()
}

// convertBatch runs the writer over todo, retrying a refusal for memory or a
// transient store error a few times.
func (g *Gateway) convertBatch(ctx context.Context, req ConvertReq, cw volimg.ChunkWriteStore, img *volimg.Layered,
	lo, hi int64, todo []int64, shaOf map[int64]volimg.SHA, files []volimg.FileExtents) (volimg.ChunkedResult, error) {
	shas := make(map[int64]volimg.SHA, len(todo))
	for _, b := range todo {
		shas[b] = shaOf[b]
	}
	local := clipFiles(files, lo, hi)
	var cat volimg.ChunkCatalog
	if g.cfg.Catalog != nil {
		cat = g.cfg.Catalog(req.VolumeID)
	}
	upload := fmt.Sprintf("convert-%s-%s-%d", req.VolumeID, req.Commit.ImageSha[:12], lo)
	var last error
	for try := 0; try < convertTries; try++ {
		if try > 0 {
			select {
			case <-ctx.Done():
				return volimg.ChunkedResult{}, ctx.Err()
			case <-time.After(time.Duration(try) * 2 * time.Second):
			}
		}
		hctx, release, err := volimg.WithCommitHold(ctx, time.Now(), 0, len(todo), false)
		if err != nil {
			last = err
			continue
		}
		stop := img.WarmStream(todo, 32, 64)
		r, err := volimg.WriteChunked(hctx, volimg.ChunkedWrite{
			Org: req.OrgID, VolumeID: req.VolumeID, Upload: upload, Store: cw, Catalog: cat, Shas: shas,
			Logf: func(f string, a ...any) { g.cfg.Logf("[volgw] convert "+req.VolumeID+": "+f, a...) },
			Plan: volimg.ChunkPlanIn{
				Blocks: todo, Files: local, Ctx: hctx, SplitSpans: -1,
				Read:  func(off int64, p []byte) error { _, err := img.ReadAt(p, off); return err },
				Dirty: func(int64) bool { return true },
				Base:  func(int64) (*volimg.Recipe, error) { return nil, nil },
			},
		})
		stop()
		release()
		if err == nil {
			return r, nil
		}
		last = err
		st := volimg.HTTPStatus(err)
		if ctx.Err() != nil || !(errors.Is(err, volimg.ErrWalkBusy) || st >= 500 || st == 429 || st == 408) {
			return r, err
		}
	}
	return volimg.ChunkedResult{}, last
}

// convertVerify checks every distinct block and returns the shas that failed.
// res.Verified and res.WholeCompared count the ones that did not.
func (g *Gateway) convertVerify(ctx context.Context, org string, distinct map[volimg.SHA]int64, getRecipe func(context.Context, string, string) (*volimg.Recipe, error), cs volimg.ChunkStore, res *ConvertResult) []volimg.SHA {
	shas := make([]volimg.SHA, 0, len(distinct))
	for s := range distinct {
		shas = append(shas, s)
	}
	sort.Slice(shas, func(i, j int) bool { return distinct[shas[i]] < distinct[shas[j]] })
	var (
		next, ok, whole atomic.Int64
		mu              sync.Mutex
		failed          []volimg.SHA
		wg              sync.WaitGroup
	)
	for w := 0; w < min(convertVerifyWidth, max(1, len(shas))); w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for ctx.Err() == nil {
				i := int(next.Add(1)) - 1
				if i >= len(shas) {
					return
				}
				s := shas[i]
				cmp, err := g.verifyBlock(ctx, org, s, getRecipe, cs)
				if err != nil {
					g.cfg.Logf("[volgw] convert verify %s: %v", s, err)
					mu.Lock()
					failed = append(failed, s)
					mu.Unlock()
					continue
				}
				ok.Add(1)
				if cmp {
					whole.Add(1)
				}
			}
		}()
	}
	wg.Wait()
	res.Verified, res.WholeCompared = int(ok.Load()), int(whole.Load())
	if ctx.Err() != nil {
		// A cancelled verify says nothing about the blocks it did not reach.
		failed = append(failed, shas[min(len(shas), int(next.Load())):]...)
	}
	return failed
}

// verifyBlock assembles block s from its recipe alone and checks it. cmp says
// the stored whole copy was read and compared byte for byte too.
func (g *Gateway) verifyBlock(ctx context.Context, org string, s volimg.SHA, getRecipe func(context.Context, string, string) (*volimg.Recipe, error), cs volimg.ChunkStore) (cmp bool, err error) {
	rec, err := getRecipe(ctx, org, s.String())
	if err != nil {
		return false, fmt.Errorf("recipe: %w", err)
	}
	buf := make([]byte, volimg.BlockSize)
	if err := rec.Assemble(ctx, buf, func(c context.Context, refs []volimg.ChunkRef) ([][]byte, error) {
		return cs.ReadChunks(c, org, refs)
	}); err != nil {
		return false, fmt.Errorf("assemble: %w", err)
	}
	if volimg.Sum(buf) != s {
		return false, fmt.Errorf("assembled bytes hash to %s", volimg.Sum(buf))
	}
	has, err := g.cfg.Store.Has(ctx, org, s.String())
	if err != nil || !has {
		// No whole copy to compare with (it is stored as a recipe only):
		// the sha check above is the whole proof.
		return false, nil
	}
	w, err := g.cfg.Store.Get(volimg.WithFormat(ctx, 1), org, s.String())
	if err != nil {
		return false, fmt.Errorf("whole copy: %w", err)
	}
	if !bytes.Equal(w, buf) {
		return false, errors.New("whole copy and recipe differ")
	}
	return true, nil
}
