package main

import (
	"context"
	"encoding/hex"
	"errors"
	"fmt"
	"log"
	"net"
	"sort"
	"sync"
	"sync/atomic"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// Volume format 2 for the daemon: a commit's changed blocks become recipes of
// chunks (volimg.WriteChunked), deduplicated through the control plane's
// chunk catalog (apps/api/src/vol/chunks.ts).

// volChunker is the daemon's vold.ChunkWriter.
type volChunker struct {
	st  volimg.ChunkWriteStore
	cat func(volumeID string) volimg.ChunkCatalog // nil: no catalog
}

// splitSpans is ChunkPlanIn.SplitSpans for a commit: the planner cuts git packs
// into more than 4096 spans a recipe only when the control plane said every
// host reads them; otherwise it cuts them with FastCDC like any other file.
func splitSpans(dense bool) int64 {
	if dense {
		return 0
	}
	return -1
}

func (c volChunker) WriteChunked(ctx context.Context, r vold.ChunkedReq) (vold.ChunkedResult, error) {
	// Recipes a seed made ahead of the commit go first, each after the
	// claims of its packs; only the blocks they do not cover are planned.
	// A recipe is stored only for a block this write stores.
	var prepared map[volimg.SHA]bool
	var preparedMs int64
	if len(r.Prepared) > 0 {
		raw := make(map[volimg.SHA][]byte, len(r.Prepared))
		for _, s := range r.Blocks {
			if b, ok := r.Prepared[s]; ok {
				raw[volimg.SHA(s)] = b
			}
		}
		var err error
		t0 := time.Now()
		if prepared, err = volimg.StorePreparedEncoded(ctx, c.st, r.Org, raw, 32); err != nil {
			return vold.ChunkedResult{}, err
		}
		preparedMs = time.Since(t0).Milliseconds()
	}
	shas := make(map[int64]volimg.SHA, len(r.Blocks))
	blocks := make([]int64, 0, len(r.Blocks))
	for blk, s := range r.Blocks {
		if prepared[volimg.SHA(s)] {
			continue
		}
		shas[blk] = volimg.SHA(s)
		blocks = append(blocks, blk)
	}
	if len(blocks) == 0 {
		return vold.ChunkedResult{Recipes: len(prepared), Prepared: len(prepared), PreparedMs: preparedMs}, nil
	}
	sort.Slice(blocks, func(i, j int) bool { return blocks[i] < blocks[j] })
	files := make([]volimg.FileExtents, 0, len(r.Files))
	for _, f := range r.Files {
		fe := volimg.FileExtents{Ino: f.Ino, Extents: make([]volimg.Extent, 0, len(f.Extents))}
		for _, x := range f.Extents {
			if x.FileOff < 0 || x.ImageOff < 0 || x.Len <= 0 {
				continue
			}
			fe.Extents = append(fe.Extents, volimg.Extent{FileOff: uint64(x.FileOff), ImageOff: uint64(x.ImageOff), Len: uint64(x.Len)})
		}
		files = append(files, fe)
	}
	// The caller's copy goes as soon as this one is made (r escapes into
	// the closures below): a commit of millions of files held both.
	r.Files = nil
	var cat volimg.ChunkCatalog
	if c.cat != nil {
		// The host's catalog cache in front: a burst of near-identical boxes asks the catalog only
		// about what is new to this host (volimg/catalogcache.go says why that is safe).
		footers, _ := c.st.(volimg.PackFooterReader)
		cat = hostCatalogCache.Wrap(c.cat(r.VolumeID), footers)
		volCatalogCacheLogStart.Do(func() { go volCatalogCacheLog() })
	}
	logf := func(format string, a ...any) {
		log.Printf("[vold] chunked %s/%s: "+format, append([]any{r.VolumeID, r.CommitID}, a...)...)
	}
	var known func(volimg.SHA) (volimg.ChunkRef, bool)
	if r.Known != nil {
		known = func(s volimg.SHA) (volimg.ChunkRef, bool) {
			k, ok := r.Known(vold.Sha(s))
			return volimg.ChunkRef{Sha: volimg.SHA(k.Sha), Pack: volimg.SHA(k.Pack), Off: k.Off, Stored: k.Stored, FrameRaw: k.FrameRaw, At: k.At, Raw: k.Raw}, ok
		}
	}
	var onStored func([]volimg.ChunkRef) error
	if r.OnStored != nil {
		onStored = func(refs []volimg.ChunkRef) error {
			bytes := int64(len(refs)) * (32 + 32 + 8 + 4*4)
			if err := volimg.ChargeHeld(ctx, bytes); err != nil {
				volimg.ReleaseHeld(ctx, bytes)
				return err
			}
			defer volimg.ReleaseHeld(ctx, bytes)
			out := make([]vold.ChunkRef, len(refs))
			for i, k := range refs {
				out[i] = vold.ChunkRef{Sha: vold.Sha(k.Sha), Pack: vold.Sha(k.Pack), Off: k.Off, Stored: k.Stored, FrameRaw: k.FrameRaw, At: k.At, Raw: k.Raw}
			}
			return r.OnStored(out)
		}
	}
	prefetchBytes := int64(len(r.Prefetch)) * 32
	if err := volimg.ChargeHeld(ctx, prefetchBytes); err != nil {
		volimg.ReleaseHeld(ctx, prefetchBytes)
		return vold.ChunkedResult{}, err
	}
	defer volimg.ReleaseHeld(ctx, prefetchBytes)
	prefetch := make([]volimg.SHA, len(r.Prefetch))
	for i, p := range r.Prefetch {
		prefetch[i] = volimg.SHA(p)
	}
	res, err := volimg.WriteChunked(ctx, volimg.ChunkedWrite{
		Org: r.Org, VolumeID: r.VolumeID, Upload: r.CommitID, Store: c.st, Catalog: cat, Shas: shas, Logf: logf, Known: known,
		OnStored: onStored, Prefetch: prefetch, Reported: r.Reported, Keep: r.Seed,
		Plan: volimg.ChunkPlanIn{
			Blocks: blocks, Files: files, Dirty: r.Dirty, SplitSpans: splitSpans(r.DenseRecipes),
			Read: func(off int64, p []byte) error { return r.Image.ReadAt(ctx, p, off) },
			Base: func(blk int64) (*volimg.Recipe, error) {
				b := r.Base[blk]
				if b.IsZero() {
					return nil, nil
				}
				// Fresh from the store, never from a recipe cache: the planner
				// copies this recipe's chunk references into the new one.
				var rec *volimg.Recipe
				var err error
				if fs, ok := c.st.(volimg.FreshRecipeStore); ok {
					rec, err = fs.GetRecipeFresh(ctx, r.Org, b.String())
				} else {
					rec, err = c.st.GetRecipe(ctx, r.Org, b.String())
				}
				if err != nil {
					if !errors.Is(err, volimg.ErrNotFound) {
						// Only dedup is lost: the block's unchanged units are
						// stored again as pieces.
						logf("base recipe of block %d: %v", blk, err)
					}
					return nil, nil
				}
				if r.ClaimBase {
					// After the ack nothing but this claim keeps the base's
					// packs: the sweep fence for every pack the new recipe
					// takes from the base. A pack that cannot be claimed (gone,
					// or the store failed) is not inherited: the unchanged
					// units are stored again as pieces.
					for _, p := range rec.Packs() {
						if cerr := c.st.ClaimPack(ctx, r.Org, p); cerr != nil {
							logf("base recipe of block %d: pack %s: %v", blk, p, cerr)
							return nil, nil
						}
					}
				}
				return rec, nil
			},
		},
	})
	var seeded map[int64][]byte
	if res.Kept != nil {
		seeded = make(map[int64][]byte, len(res.Kept))
		for blk, rec := range res.Kept {
			seeded[blk] = volimg.EncodeRecipe(rec)
		}
	}
	return vold.ChunkedResult{
		Seeded: seeded, Prepared: len(prepared),
		Recipes: res.Recipes + len(prepared), RawBlocks: res.RawBlocks, Packs: res.Packs,
		NewChunks: res.NewChunks, DedupChunks: res.DedupChunks, WaitedChunks: res.WaitedChunks, CatalogErrors: res.CatalogErrors,
		NewBytes: res.NewBytes, UploadedBytes: res.UploadedBytes,
		PlanMs: res.PlanDur.Milliseconds(), WaitMs: res.WaitDur.Milliseconds(),
		PlanBlockedMs: res.PlanBlocked.Milliseconds(), PlanDrainMs: res.PlanDrain.Milliseconds(),
		ClaimsMs: res.CatalogClaims.Milliseconds(), RegMs: res.CatalogReg.Milliseconds(),
		PollsMs: res.CatalogPolls.Milliseconds(), ReportsMs: res.CatalogReports.Milliseconds(),
		PreparedMs: preparedMs, TailFlushMs: res.TailFlush.Milliseconds(),
		PackDrainMs: res.PackDrain.Milliseconds(), RecipeMs: res.RecipeDur.Milliseconds(),
		PackPuts: volPutTimes(res.PackPuts), RecipePuts: volPutTimes(res.RecipePuts),
	}, err
}

func volPutTimes(p volimg.PutTimes) vold.PutTimes {
	return vold.PutTimes{Calls: p.Calls, GateMs: p.Gate.Milliseconds(), StoreMs: p.Store.Milliseconds(), SlotMs: p.Slot.Milliseconds()}
}

// volCatalog is the control plane's chunk catalog for one volume's commits.
type volCatalog struct{ volumeID string }

type volCatChunk struct {
	Sha string `json:"sha"`
	Raw uint32 `json:"raw"`
}

type volCatRef struct {
	Sha      string `json:"sha"`
	Pack     string `json:"pack"`
	Off      uint64 `json:"off"`
	Stored   uint32 `json:"stored"`
	FrameRaw uint32 `json:"frameRaw"`
	At       uint32 `json:"at"`
	Raw      uint32 `json:"raw"`
}

func volCatRefOf(r volimg.ChunkRef) volCatRef {
	return volCatRef{Sha: r.Sha.String(), Pack: r.Pack.String(), Off: r.Off, Stored: r.Stored, FrameRaw: r.FrameRaw, At: r.At, Raw: r.Raw}
}

func (r volCatRef) ref() (volimg.ChunkRef, error) {
	sha, err := volimg.ParseSHA(r.Sha)
	if err != nil {
		return volimg.ChunkRef{}, err
	}
	pack, err := volimg.ParseSHA(r.Pack)
	if err != nil {
		return volimg.ChunkRef{}, err
	}
	return volimg.ChunkRef{Sha: sha, Pack: pack, Off: r.Off, Stored: r.Stored, FrameRaw: r.FrameRaw, At: r.At, Raw: r.Raw}, nil
}

// volCatalogClaimTimeout bounds one claim: the catalog is a hint on the
// commit's path, and a claim that waits longer stores its chunks without it.
// It sits just above the control plane's own bound on a claim: at most 300 ms
// waiting for a catalog connection (CATALOG_WAIT_MS), then at most
// CATALOG_CALL_MS (3 s) of database time (apps/api/src/vol/chunks.ts). Below
// that the host gives up on claims the control plane would still answer, and
// claimFailMax of them in a row turn the catalog off for the rest of the write.
const volCatalogClaimTimeout = 3500 * time.Millisecond

// volCatalogReportTimeout bounds one Stored report. A report is off the
// commit's path and one not recorded costs the dedup of every later commit of
// its chunks, so it gets the control plane's whole per-call bound
// (CATALOG_CALL_MS + 1 s) with room for transport; the writer's catalogBudget
// still bounds the total.
const volCatalogReportTimeout = 8 * time.Second

// Catalog calls that timed out since start. A timeout costs dedup, never
// data, so the commit goes on; these and volCatalogNoteTimeout's log keep it
// from being silent.
var volCatalogClaimTimeouts, volCatalogReportTimeouts atomic.Int64

var volCatalogTimeoutLogAt atomic.Int64 // unix nanos of the last timeout line

// volCatalogNoteTimeout counts a call that err ended by its own timeout (not
// by the caller's context) and logs the running totals at most once a minute.
func volCatalogNoteTimeout(ctx context.Context, what string, err error, n *atomic.Int64) {
	if err == nil || ctx.Err() != nil || !volIsTimeout(err) {
		return
	}
	n.Add(1)
	now := time.Now().UnixNano()
	last := volCatalogTimeoutLogAt.Load()
	if now-last < int64(time.Minute) || !volCatalogTimeoutLogAt.CompareAndSwap(last, now) {
		return
	}
	log.Printf("[host-agent] vol chunk catalog: %s timed out (%v); dedup hints skipped, chunks stored without them. timeouts since start: claims=%d reports=%d",
		what, err, volCatalogClaimTimeouts.Load(), volCatalogReportTimeouts.Load())
}

func volIsTimeout(err error) bool {
	if errors.Is(err, context.DeadlineExceeded) {
		return true
	}
	var ne net.Error
	return errors.As(err, &ne) && ne.Timeout()
}

// volCatalogStoredMax: refs per Stored report (a pack holds ~500).
const volCatalogStoredMax = 512

// hostCatalogCache: one per host-agent process, shared by every commit and upload on the host. 100k refs
// (292 B each with the list and map, 27.8 MiB for 100k: measured with runtime.MemStats on the bench) for
// 30 minutes, against a pack trash window of at least 48 h (vol/gc.ts trashMs).
var hostCatalogCache = volimg.NewCatalogCache(100_000, 30*time.Minute)

var volCatalogCacheLogStart sync.Once

// volCatalogCacheLog logs, once a minute while claims run, how many chunks the cache answered and how many
// it passed on to the control plane's catalog.
func volCatalogCacheLog() {
	var lastHits, lastAsked, lastNothing int64
	for range time.Tick(time.Minute) {
		hits, asked, nothing := hostCatalogCache.Counts()
		if hits == lastHits && asked == lastAsked && nothing == lastNothing {
			continue
		}
		log.Printf("[host-agent] vol chunk catalog cache: last minute %d chunks answered here, %d asked of the catalog, %d claims it answered nothing (busy, or an upload's budget spent); %d refs held",
			hits-lastHits, asked-lastAsked, nothing-lastNothing, hostCatalogCache.Len())
		lastHits, lastAsked, lastNothing = hits, asked, nothing
	}
}

func (c volCatalog) Claim(ctx context.Context, org, volumeID, upload string, chunks []volimg.CatalogChunk, gone []volimg.SHA) ([]volimg.CatalogEntry, error) {
	body := struct {
		VolumeID string        `json:"volumeId"`
		Upload   string        `json:"upload"`
		Chunks   []volCatChunk `json:"chunks"`
		Gone     []string      `json:"gone"`
	}{VolumeID: volumeID, Upload: upload, Chunks: make([]volCatChunk, len(chunks)), Gone: make([]string, len(gone))}
	for i, ch := range chunks {
		body.Chunks[i] = volCatChunk{Sha: hex.EncodeToString(ch.Sha[:]), Raw: ch.Raw}
	}
	for i, g := range gone {
		body.Gone[i] = g.String()
	}
	var out struct {
		Chunks []struct {
			Sha   string     `json:"sha"`
			State string     `json:"state"`
			Ref   *volCatRef `json:"ref"`
		} `json:"chunks"`
	}
	if err := volPost(ctx, volPath("chunks/claim"), body, &out, volCatalogClaimTimeout); err != nil {
		volCatalogNoteTimeout(ctx, "claim", err, &volCatalogClaimTimeouts)
		return nil, err
	}
	res := make([]volimg.CatalogEntry, 0, len(out.Chunks))
	for _, e := range out.Chunks {
		sha, err := volimg.ParseSHA(e.Sha)
		if err != nil {
			return nil, fmt.Errorf("catalog answered a bad sha %q", e.Sha)
		}
		ce := volimg.CatalogEntry{Sha: sha, State: e.State}
		if e.State == volimg.CatalogStored {
			if e.Ref == nil {
				continue // left out: the chunk is ours to store
			}
			if ce.Ref, err = e.Ref.ref(); err != nil || ce.Ref.Sha != sha {
				continue
			}
		}
		res = append(res, ce)
	}
	return res, nil
}

func (c volCatalog) Stored(ctx context.Context, org, volumeID, upload string, refs []volimg.ChunkRef) error {
	if vold.CPTakesReports() {
		err := c.storedBatched(ctx, volumeID, upload, refs)
		if !errors.Is(err, errVolReportsGone) {
			volCatalogNoteTimeout(ctx, "report", err, &volCatalogReportTimeouts)
			return err
		}
	}
	for len(refs) > 0 {
		n := min(len(refs), volCatalogStoredMax)
		body := struct {
			VolumeID string      `json:"volumeId"`
			Upload   string      `json:"upload"`
			Refs     []volCatRef `json:"refs"`
		}{VolumeID: volumeID, Upload: upload, Refs: make([]volCatRef, n)}
		for i, r := range refs[:n] {
			body.Refs[i] = volCatRefOf(r)
		}
		if err := volPost(ctx, volPath("chunks/stored"), body, nil, volCatalogReportTimeout); err != nil {
			volCatalogNoteTimeout(ctx, "report", err, &volCatalogReportTimeouts)
			return err
		}
		refs = refs[n:]
	}
	return nil
}

type volStoredBody struct {
	VolumeID string      `json:"volumeId"`
	Upload   string      `json:"upload"`
	Refs     []volCatRef `json:"refs"`
}

// storedBatched is Stored through the host's batched reports (vol_reports.go):
// the refs go as items of volCatalogStoredMax, with whatever else is queued.
func (c volCatalog) storedBatched(ctx context.Context, volumeID, upload string, refs []volimg.ChunkRef) error {
	var bodies []any
	var sizes []int
	for len(refs) > 0 {
		n := min(len(refs), volCatalogStoredMax)
		b := volStoredBody{VolumeID: volumeID, Upload: upload, Refs: make([]volCatRef, n)}
		for i, r := range refs[:n] {
			b.Refs[i] = volCatRefOf(r)
		}
		bodies, sizes = append(bodies, b), append(sizes, 0)
		refs = refs[n:]
	}
	errs, err := volReports.doMany(ctx, volReportStored, bodies, sizes, volReportStoredLinger)
	if err != nil {
		return err
	}
	return errors.Join(errs...)
}
