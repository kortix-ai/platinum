package vold

// Prewarm (docs/internal/volume-node-share-plan.md, P4): pull a commit's
// blocks into this host's block cache (L1) ahead of the reads, so the first
// walk and the first full read on a node that has never seen the volume run
// at warm-cache speed instead of faulting 1 MiB blocks one at a time from the
// L2 or S3.
//
// Order: the ext4 metadata first (superblock and group descriptors, then the
// block and inode bitmaps and the used part of every inode table), then the
// directory blocks the inode tables point at (together what a `find`, an
// `ls -R` or a container runtime's setup walk reads), then every other block
// of the image in ascending order, which is the order a full read by path
// mostly follows. Each phase fetches its blocks in parallel. A block the
// cache already holds costs a lookup. Blocks are fetched through the same
// single-flight L1 path the mounts use, so a prewarm racing a guest's read of
// the same block fetches it once.
//
// Bounds: at most MaxBytes (default VOLD_PREWARM_MAX_BYTES, 8 GiB) and a
// quarter of the cache, and it stops when the cache refuses new blocks (the
// data disk is inside the reserve for running guests). Its store requests
// run in a lane of their own ("pw/<volume>"), which never takes the slots
// kept for guest demand reads. One prewarm per (org, image) runs at a time;
// a second caller joins it.

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"log"
	"slices"
	"sync"
	"sync/atomic"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// PrewarmReq is POST /v1/prewarm's body.
type PrewarmReq struct {
	OrgID    string    `json:"orgId"`
	VolumeID string    `json:"volumeId"`
	Commit   CommitRef `json:"commit"`
	// L2 reads through the regional cache (and fills it), as a mount whose
	// policy has l2 does.
	L2       bool  `json:"l2"`
	MaxBytes int64 `json:"maxBytes,omitempty"`
	// Format is the volume's storage format (Policy.Format).
	Format int `json:"format,omitempty"`
	// Drop evicts the image's blocks from L1 instead (pinned ones stay): a
	// benchmark's way to make this host cold for the volume again.
	Drop bool `json:"drop,omitempty"`
	// Blocks, when set, are the only image blocks fetched, in this order: a
	// mount's boot trace (boottrace.go). Never sent over the API.
	Blocks []int64 `json:"-"`
	// BootBlocks: how many of Blocks, the first, are the trace's boot set.
	// The rest are fetched only while no read on the host waits on a fetch:
	// the first one that finds a read waiting skips itself and all after
	// it, so they never compete with what a guest is blocked on.
	BootBlocks int `json:"-"`
	// Open: the prefetch of a mount that has no stable boot trace to follow
	// (boottrace.go prefetchOpen). The metadata and directories as a
	// prewarm takes them (at most openMetaBlocks), then the blocks holding
	// file data only when they are at most openWholeBlocks. Never sent over
	// the API.
	Open bool `json:"-"`
	// Covered: how many blocks the boot trace beside an Open prefetch
	// already fetches as its boot set. The data phase is left out when that
	// is at least half of the data blocks.
	Covered int `json:"-"`
	// OpenData: Blocks are one step of an open prefetch's data phase
	// (openwatch.go).
	OpenData bool `json:"-"`
}

var (
	// openMetaBlocks bounds an open prefetch's metadata and directories.
	openMetaBlocks = 256
	// openMetaSlots bounds the open prefetches fetching metadata at once on
	// the host.
	openMetaSlots = make(chan struct{}, 4)
	// openRestSlots bounds the open prefetches fetching file data at once
	// on the host.
	openRestSlots = make(chan struct{}, 2)
)

// openYieldPoll is how often an open prefetch's data phase checks whether a
// read still waits on a fetch.
const openYieldPoll = 2 * time.Millisecond

// openL2Probe is how many of a phase's blocks are asked of the regional
// cache: at least half held, and the phase reads through it.
const openL2Probe = 32

// openEmptyInodesFor: a filesystem that has used no more inodes than this holds
// no files (the reserved inodes and lost+found).
var openEmptyInodesFor = int64(16)

// openYieldMax bounds how long one batch of an open prefetch's data phase
// waits for the waiting reads (0: as long as any waits; negative: never).
// Bounded, because the reads waiting are mostly the opening guest's own: a
// cold walk waits on a fetch nearly all the time, and a data phase that
// stood aside as long as any read waited fetched next to nothing (an aged
// 267 MB tree: 4.3 s first walk, against 1.1 s with 20 ms and 8.3 s with no
// prefetch at all).
var openYieldMax = 20 * time.Millisecond

// openWorkers is how many batches an open prefetch has in flight: a quarter
// of the host's batch memory (each batch holds two blocks' worth per block),
// at most prewarmParallel and at least one.
func openWorkers() int {
	per := int64(batchBlocks) * 2 * BlockSize
	return int(min(max(volimg.BatchMemory()/4/per, 1), int64(max(1, prewarmParallel))))
}

// PrewarmResult says what a prewarm did.
type PrewarmResult struct {
	ImageSha     string `json:"imageSha"`
	Blocks       int    `json:"blocks"`     // distinct non-zero blocks in the image
	MetaBlocks   int    `json:"metaBlocks"` // of those, holding ext4 metadata (bitmaps, inode tables)
	DirBlocks    int    `json:"dirBlocks"`  // of those, holding directories (not in MetaBlocks)
	Local        int    `json:"local"`      // already in L1
	Fetched      int    `json:"fetched"`
	FetchedBytes int64  `json:"fetchedBytes"`
	Failed       int    `json:"failed"`
	// Skipped blocks were left out by the byte budget or because the cache
	// stopped admitting blocks.
	Skipped   int   `json:"skipped"`
	Dropped   int   `json:"dropped,omitempty"`
	MetaMs    int64 `json:"metaMs"` // until every metadata block was local (-1: some never was)
	DirMs     int64 `json:"dirMs"`  // until every directory block was local too (-1: some never was)
	ElapsedMs int64 `json:"elapsedMs"`
	Joined    bool  `json:"joined,omitempty"`
	// Whole: an open's metadata phase found data blocks a data phase may
	// fetch; Data are those blocks.
	Whole bool    `json:"-"`
	Data  []int64 `json:"-"`
	// Empty: an open's filesystem has held no file, so nothing was fetched.
	Empty bool `json:"-"`
	// FromL2: blocks fetched from the regional cache rather than S3.
	FromL2 int `json:"-"`
}

type prewarmCall struct {
	done chan struct{}
	res  PrewarmResult
	err  error
}

var prewarms sync.Map // *Daemon|org|imageSha -> *prewarmCall

// prewarmParallel is how many blocks one prewarm fetches at a time, and
// prewarmSlots how many prewarms of different images run at once on the host
// (the rest wait their turn; joiners of a running one take no slot).
var (
	prewarmParallel = int(envInt("VOLD_PREWARM_PARALLEL", 32))
	prewarmSlots    = make(chan struct{}, envInt("VOLD_PREWARM_SLOTS", 2))
)

// prewarmTimeout bounds one prewarm.
const prewarmTimeout = 5 * time.Minute

// prewarmOpened prewarms a mount that just opened fresh (policy.prewarm).
func (d *Daemon) prewarmOpened(vm VolMount) {
	ctx, cancel := context.WithTimeout(d.ctx, prewarmTimeout)
	defer cancel()
	res, err := d.Prewarm(ctx, PrewarmReq{OrgID: vm.OrgID, VolumeID: vm.VolumeID, Commit: vm.Commit, L2: vm.Policy.L2, Format: vm.Policy.Format})
	if err != nil {
		log.Printf("[vold] prewarm %s/g%d (%s): %v", vm.MountID, vm.Generation, vm.Commit.CommitID, err)
		return
	}
	if !res.Joined {
		log.Printf("[vold] prewarm %s/g%d (%s): %d blocks (%d metadata, %d directory), %d local, %d fetched in %d ms (metadata in %d ms, directories in %d ms), %d failed, %d skipped",
			vm.MountID, vm.Generation, vm.Commit.CommitID, res.Blocks, res.MetaBlocks, res.DirBlocks, res.Local, res.Fetched, res.ElapsedMs, res.MetaMs, res.DirMs, res.Failed, res.Skipped)
	}
}

// Prewarm pulls req.Commit's blocks into L1 (or, with req.Drop, out of it).
func (d *Daemon) Prewarm(ctx context.Context, req PrewarmReq) (PrewarmResult, error) {
	if err := validID(req.OrgID); err != nil {
		return PrewarmResult{}, err
	}
	if err := validID(req.VolumeID); err != nil {
		return PrewarmResult{}, err
	}
	if err := validSha(req.Commit.ImageSha); err != nil {
		return PrewarmResult{}, err
	}
	if req.Drop {
		return d.prewarmDrop(ctx, req)
	}
	key := fmt.Sprintf("%p|%s|%s", d, req.OrgID, req.Commit.ImageSha)
	slots := prewarmSlots
	switch {
	case req.OpenData:
		key += "|opendata"
		slots = openRestSlots
	case req.Blocks != nil:
		key += "|trace"
		slots = traceSlots
	case req.Open:
		// Its own key: it runs beside a trace's prefetch of the same image
		// (a trace with recent blocks and nothing stable).
		key += "|open"
		slots = openMetaSlots
	}
	c := &prewarmCall{done: make(chan struct{})}
	if v, loaded := prewarms.LoadOrStore(key, c); loaded {
		other := v.(*prewarmCall)
		select {
		case <-other.done:
		case <-ctx.Done():
			return PrewarmResult{}, ctx.Err()
		}
		res := other.res
		res.Joined = true
		return res, other.err
	}
	defer func() {
		prewarms.Delete(key)
		close(c.done)
	}()
	select {
	case slots <- struct{}{}:
		defer func() { <-slots }()
	case <-ctx.Done():
		c.err = ctx.Err()
		return PrewarmResult{}, c.err
	}
	c.err = safely(func() error {
		var err error
		c.res, err = d.prewarm(ctx, req)
		return err
	})
	return c.res, c.err
}

// prewarmPlan is what a prewarm fetches, in order: the ext4 metadata (the
// superblock, descriptors, bitmaps and used inode tables), then the
// directory blocks, then every other block of the image. The directory
// blocks are only known once the inode tables are read, so dirs is called
// after the metadata phase has fetched them (in parallel).
type prewarmPlan struct {
	meta []int64
	dirs func() []int64
	// data: the blocks holding file data (in use, not the journal's),
	// sorted, and false when they are more than limit (ext4 only).
	data func(limit int) ([]int64, bool)
	// empty: the filesystem has held no file (ext4 only).
	empty bool
}

func (d *Daemon) prewarmPlanFor(ctx context.Context, req PrewarmReq, m *ImageMap) prewarmPlan {
	if m.FS.Type != "" && m.FS.Type != "ext4" {
		return prewarmPlan{}
	}
	read := func(off int64, p []byte) error { return d.readImage(ctx, req, m, off, p) }
	g, err := readExt4Geom(read, m.SizeBytes)
	if err != nil {
		return prewarmPlan{meta: []int64{0}}
	}
	return prewarmPlan{empty: g.usedInodes() <= openEmptyInodesFor, meta: g.metaBlocks(), dirs: func() []int64 {
		blks, err := g.dirBlocks(ctx, read, min(prewarmParallel, 8)) // a table buffer each
		if err != nil && ctx.Err() == nil {
			log.Printf("[vold] prewarm %s: directory scan: %v", req.VolumeID, err)
		}
		return blks
	}, data: func(limit int) ([]int64, bool) {
		blks, ok, err := g.dataBlocks(ctx, read, limit)
		if err != nil {
			if ctx.Err() == nil {
				log.Printf("[vold] prewarm %s: block bitmaps: %v", req.VolumeID, err)
			}
			return nil, false
		}
		return blks, ok
	}}
}

func (d *Daemon) prewarm(ctx context.Context, req PrewarmReq) (PrewarmResult, error) {
	start := time.Now()
	m, _, err := d.loadImage(ctx, req.OrgID, req.VolumeID, req.Commit)
	if err != nil {
		return PrewarmResult{}, err
	}
	res := PrewarmResult{ImageSha: req.Commit.ImageSha}
	d.hintBase(req.OrgID, m, req.Format)

	budget := req.MaxBytes
	if budget <= 0 {
		budget = envInt("VOLD_PREWARM_MAX_BYTES", 8<<30)
	}
	if mx := d.l1.Max(); mx > 0 && budget > mx/4 {
		budget = mx / 4
	}
	lane := "pw/" + req.VolumeID
	if req.Blocks != nil || req.Open {
		lane = "pf/" + req.VolumeID
	}
	lctx := d.format(d.lane(ctx, lane), req.Format)
	var (
		local, fetched, failed, skip atomic.Int64
		fromL2                       atomic.Int64
		fetchedBytes, reserved       atomic.Int64
		stop                         atomic.Bool
	)
	seen := make(map[Sha]bool, len(m.Blocks))
	// pick turns image blocks into the distinct non-zero blocks not yet
	// taken by an earlier phase (with the first block each is at: a format
	// 3 image reads it through that block's pack).
	type pickedBlock struct {
		sha Sha
		blk int64
		// tail: past a boot trace's boot set (Blocks[BootBlocks:]).
		tail bool
		// viaL2: the regional cache held it when the phase started.
		viaL2 bool
	}
	pick := func(blks []int64) []pickedBlock {
		var out []pickedBlock
		for i, blk := range blks {
			if blk < 0 || blk >= int64(len(m.Blocks)) {
				continue
			}
			if s := m.Blocks[blk]; !s.IsZero() && !seen[s] {
				seen[s] = true
				out = append(out, pickedBlock{sha: s, blk: blk, tail: req.Blocks != nil && i >= req.BootBlocks})
			}
		}
		return out
	}
	// tailOff: a read on the host waited on a fetch when a tail block came
	// up, so the rest of the tail is skipped. Nothing waits: the prewarm
	// ends, and gives back its slot, as soon as the boot set is in.
	var tailOff atomic.Bool
	// An open's prefetch is bulk: what the regional cache holds comes from
	// it (run asks first), and the rest from S3 in batches, as the stream
	// readahead reads, not one block at a time as L2 fills. A block not in
	// S3 yet (fast acked) still comes from the L2 (the fallback).
	open := req.Open || req.OpenData
	bb := d.batcher(req.Format, req.L2 && !open)
	// An open's prefetch that reads in batches holds a small share of the
	// host's batch memory, so it never takes what other mounts' readahead
	// needs. One that reads block by block holds none.
	workers := max(1, prewarmParallel)
	if open && bb != nil {
		workers = openWorkers()
	}
	// run fetches order with workers workers and returns once every block
	// is local, failed or skipped. It reports whether all are local. With
	// yield, a worker waits while any read on the host waits on a fetch.
	run := func(order []pickedBlock, yield bool) bool {
		var next, done atomic.Int64
		// A probe decides for the whole phase: hit rates are bimodal.
		if open && req.L2 && len(order) > 0 {
			probe := order[:min(openL2Probe, len(order))]
			shas := make([]Sha, len(probe))
			for i, t := range probe {
				shas[i] = t.sha
			}
			if held := d.l2.holding(ctx, req.OrgID, shas); 2*len(held) >= len(probe) && len(held) > 0 {
				for i := range order {
					order[i].viaL2 = true
				}
			}
		}
		var wg sync.WaitGroup
		for w := 0; w < min(workers, max(1, len(order))); w++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				for {
					if (req.Blocks != nil || req.Open) && w >= traceUploadWorkers {
						// A boot trace gives way to the host's commit
						// uploads: past its first few workers, it waits.
						for d.commitUploads.Load() > 0 && ctx.Err() == nil {
							select {
							case <-ctx.Done():
							case <-time.After(traceUploadPoll):
							}
						}
					}
					for waited := time.Duration(0); yield && openYieldMax >= 0 && d.l1.Waiting.Load() > 0 && ctx.Err() == nil &&
						(openYieldMax == 0 || waited < openYieldMax); waited += openYieldPoll {
						select {
						case <-ctx.Done():
						case <-time.After(openYieldPoll):
						}
					}
					// A format 2 image is read in batches: the recipes of
					// several blocks together and one planned set of ranged
					// reads over their chunks.
					n := int64(1)
					if bb != nil {
						n = batchBlocks
					}
					lo := next.Add(n) - n
					if lo >= int64(len(order)) {
						return
					}
					var todo []pickedBlock
					for i := lo; i < min(lo+n, int64(len(order))); i++ {
						h := order[i].sha.String()
						if d.l1.Has(req.OrgID, h) {
							local.Add(1)
							done.Add(1)
							continue
						}
						if order[i].tail && (tailOff.Load() || d.l1.Waiting.Load() > 0) {
							tailOff.Store(true)
							skip.Add(1)
							continue
						}
						if stop.Load() || ctx.Err() != nil || !d.l1.admits() || reserved.Add(BlockSize) > budget {
							stop.Store(true)
							skip.Add(1)
							continue
						}
						todo = append(todo, order[i])
					}
					fallback := func(org, h string) func(c context.Context) ([]byte, error) {
						return func(c context.Context) ([]byte, error) {
							b, err := d.fetch(c, org, h, req.L2)
							if err != nil && !req.L2 && errors.Is(err, fs.ErrNotExist) && d.l2.c != nil {
								// A fast-acked block is on the L2 before it is in S3.
								return d.l2.get(c, org, h)
							}
							return b, err
						}
					}
					if open && len(todo) > 0 {
						openRate.wait(ctx, len(todo))
					}
					var cached []pickedBlock
					todo = slices.DeleteFunc(todo, func(t pickedBlock) bool {
						if t.viaL2 {
							cached = append(cached, t)
						}
						return t.viaL2
					})
					if len(cached) > 0 {
						var l2wg sync.WaitGroup
						for _, t := range cached {
							l2wg.Add(1)
							go func() {
								defer l2wg.Done()
								h := t.sha.String()
								raw, err := d.ensureAt(lctx, req.OrgID, m, t.blk, t.sha, req.L2, req.Format, func(c context.Context) ([]byte, error) {
									if b, err := d.l2.get(c, req.OrgID, h); err == nil {
										fromL2.Add(1)
										return b, nil
									}
									return d.fetch(c, req.OrgID, h, false) // evicted since run asked
								})
								if err != nil {
									failed.Add(1)
									return
								}
								fetched.Add(1)
								done.Add(1)
								if raw != nil {
									fetchedBytes.Add(int64(len(raw)))
								} else {
									fetchedBytes.Add(BlockSize)
								}
							}()
						}
						l2wg.Wait()
					}
					if bb != nil && len(todo) > 1 {
						shas := make([]Sha, len(todo))
						for j, t := range todo {
							shas[j] = t.sha
						}
						for _, r := range d.ensureBatch(lctx, bb, req.OrgID, shas, func(c context.Context, h string) ([]byte, error) {
							return fallback(req.OrgID, h)(c)
						}) {
							switch {
							case r.Err != nil:
								failed.Add(1)
							case r.Local:
								local.Add(1)
								done.Add(1)
							default:
								fetched.Add(1)
								done.Add(1)
								if r.Raw != nil {
									fetchedBytes.Add(int64(len(r.Raw)))
								} else {
									fetchedBytes.Add(BlockSize)
								}
							}
						}
						continue
					}
					for _, t := range todo {
						raw, err := d.ensureAt(lctx, req.OrgID, m, t.blk, t.sha, req.L2, req.Format, fallback(req.OrgID, t.sha.String()))
						if err != nil {
							failed.Add(1)
							continue
						}
						fetched.Add(1)
						done.Add(1)
						if raw != nil {
							fetchedBytes.Add(int64(len(raw)))
						} else {
							fetchedBytes.Add(BlockSize)
						}
					}
				}
			}()
		}
		wg.Wait()
		return done.Load() == int64(len(order))
	}

	if req.Blocks != nil {
		run(pick(req.Blocks), req.OpenData)
		res.FromL2 = int(fromL2.Load())
		res.Blocks = len(seen)
		res.Local, res.Fetched, res.Failed, res.Skipped = int(local.Load()), int(fetched.Load()), int(failed.Load()), int(skip.Load())
		res.FetchedBytes = fetchedBytes.Load()
		res.MetaMs, res.DirMs = -1, -1
		res.ElapsedMs = time.Since(start).Milliseconds()
		return res, ctx.Err()
	}
	plan := d.prewarmPlanFor(ctx, req, m)
	if req.Open && plan.empty {
		res.Empty = true
		res.MetaMs, res.DirMs = -1, -1
		res.ElapsedMs = time.Since(start).Milliseconds()
		return res, ctx.Err()
	}
	// An open's metadata and directories are capped (openMetaBlocks): a
	// huge filesystem's inode tables are more than a first walk reads.
	metaCap := len(m.Blocks)
	if req.Open {
		metaCap = openMetaBlocks
	}
	meta := pick(plan.meta[:min(len(plan.meta), metaCap)])
	res.MetaBlocks = len(meta)
	res.MetaMs, res.DirMs = -1, -1
	metaOK := run(meta, false)
	if metaOK {
		res.MetaMs = time.Since(start).Milliseconds()
	}
	if plan.dirs != nil && !stop.Load() && ctx.Err() == nil && len(meta) < metaCap {
		ds := plan.dirs()
		dirs := pick(ds[:min(len(ds), metaCap-len(meta))])
		res.DirBlocks = len(dirs)
		if run(dirs, false) && metaOK {
			res.DirMs = time.Since(start).Milliseconds()
		}
	} else if plan.dirs == nil && metaOK {
		res.DirMs = res.MetaMs
	}
	all := make([]int64, len(m.Blocks))
	for i := range all {
		all[i] = int64(i)
	}
	if !req.Open {
		run(pick(all), false) // the rest of the image, in ascending order
	} else if !stop.Load() && ctx.Err() == nil {
		// An open fetches only its metadata and directories here. It finds
		// the blocks holding file data (ext4: in use and not fixed metadata;
		// other images: every non-zero block), and when they are at most
		// openWholeBlocks and a boot trace beside does not already cover
		// most of them, the mount's data phase (openwatch.go) may fetch them.
		data, fits := all, true
		if plan.data != nil {
			data, fits = plan.data(openWholeBlocks)
		}
		rest := pick(data)
		if fits && len(seen) <= openWholeBlocks && 2*req.Covered < len(seen) {
			res.Whole = true
			res.Data = make([]int64, len(rest))
			for i, t := range rest {
				res.Data[i] = t.blk
			}
		} else {
			skip.Add(int64(len(rest)))
		}
	}
	res.Blocks = len(seen)
	res.Local, res.Fetched, res.Failed, res.Skipped = int(local.Load()), int(fetched.Load()), int(failed.Load()), int(skip.Load())
	res.FetchedBytes = fetchedBytes.Load()
	res.ElapsedMs = time.Since(start).Milliseconds()
	return res, ctx.Err()
}

func (d *Daemon) prewarmDrop(ctx context.Context, req PrewarmReq) (PrewarmResult, error) {
	start := time.Now()
	m, _, err := d.loadImage(ctx, req.OrgID, req.VolumeID, req.Commit)
	if err != nil {
		return PrewarmResult{}, err
	}
	res := PrewarmResult{ImageSha: req.Commit.ImageSha}
	seen := map[Sha]bool{}
	for _, s := range m.Blocks {
		if s.IsZero() || seen[s] {
			continue
		}
		seen[s] = true
		res.Blocks++
		if d.l1.Evict(req.OrgID, s.String()) {
			res.Dropped++
		}
	}
	res.ElapsedMs = time.Since(start).Milliseconds()
	return res, nil
}

// readImage reads p at off of the image through L1 (fetching what is
// missing): the metadata the prewarm orders by.
func (d *Daemon) readImage(ctx context.Context, req PrewarmReq, m *ImageMap, off int64, p []byte) error {
	lctx := d.lane(ctx, "pw/"+req.VolumeID)
	for len(p) > 0 {
		blk := off / BlockSize
		if blk >= int64(len(m.Blocks)) {
			return fmt.Errorf("read past the image")
		}
		in := off % BlockSize
		n := min(int64(len(p)), BlockSize-in)
		if s := m.Blocks[blk]; s.IsZero() {
			clear(p[:n])
		} else if _, err := d.readBlock(d.format(lctx, req.Format), req.OrgID, s, p[:n], in, req.L2); err != nil {
			return err
		}
		p, off = p[n:], off+n
	}
	return nil
}
