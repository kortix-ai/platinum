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
	// Tail: Blocks are a mount's prefetch past its boot set, on the host's
	// tail bounds (tailSlots, tailRate, a share of the batch memory). Each
	// batch waits at most tailYieldMax for reads waiting on a fetch, so a
	// guest's blocked reads go first and the tail is never given up.
	Tail bool `json:"-"`
	// ImageTail: the tail also takes the image's metadata and data blocks
	// (a commit with no recent blocks), when they are at most traceRecentFirst.
	ImageTail bool `json:"-"`
}

// PrewarmResult says what a prewarm did.
type PrewarmResult struct {
	ImageSha string `json:"imageSha"`
	// Blocks are the distinct non-zero blocks the prewarm reached: all of
	// the image's, unless the budget stopped it (the map past that point is
	// not read).
	Blocks       int   `json:"blocks"`
	MetaBlocks   int   `json:"metaBlocks"` // of those, holding ext4 metadata (bitmaps, inode tables)
	DirBlocks    int   `json:"dirBlocks"`  // of those, holding directories (not in MetaBlocks)
	Local        int   `json:"local"`      // already in L1
	Fetched      int   `json:"fetched"`
	FetchedBytes int64 `json:"fetchedBytes"`
	Failed       int   `json:"failed"`
	// Skipped blocks were left out by the byte budget or because the cache
	// stopped admitting blocks, of those reached: once the budget stops it,
	// the rest of the image is neither read nor counted.
	Skipped   int   `json:"skipped"`
	Dropped   int   `json:"dropped,omitempty"`
	MetaMs    int64 `json:"metaMs"` // until every metadata block was local (-1: some never was)
	DirMs     int64 `json:"dirMs"`  // until every directory block was local too (-1: some never was)
	ElapsedMs int64 `json:"elapsedMs"`
	Joined    bool  `json:"joined,omitempty"`
	// ViaL2: a tail read through the regional cache.
	ViaL2 bool `json:"-"`
}

type prewarmCall struct {
	done chan struct{}
	res  PrewarmResult
	err  error
}

// The host's bounds on tails, sized from the fleet's first opens.
var (
	// tailSlots bounds the tails running at once.
	tailSlots = make(chan struct{}, 2)
	tailRate  blockRate
)

const (
	// tailRateBlocks is the host's tail rate in blocks a second: 400 MiB/s.
	tailRateBlocks = 400
	// tailL2Probe is how many of a tail's first blocks are asked of the
	// regional cache.
	tailL2Probe = 32
	// tailYieldPoll is how often a tail batch checks for waiting reads.
	tailYieldPoll = 2 * time.Millisecond
)

// tailYieldMax bounds how long one tail batch waits for reads waiting on a
// fetch (a variable for tests).
var tailYieldMax = 20 * time.Millisecond

// tailWorkers is how many batches a tail has in flight: a quarter of the
// host's batch memory, at most prewarmParallel and at least one.
func tailWorkers() int {
	per := int64(batchBlocks) * 2 * BlockSize
	return int(min(max(volimg.BatchMemory()/4/per, 1), int64(max(1, prewarmParallel))))
}

// blockRate paces fetches, in blocks a second.
type blockRate struct {
	mu   sync.Mutex
	next time.Time
}

// wait returns when n more blocks may be fetched.
func (r *blockRate) wait(ctx context.Context, n int) {
	now := time.Now()
	r.mu.Lock()
	if r.next.Before(now) {
		r.next = now
	}
	at := r.next
	r.next = at.Add(time.Duration(n) * time.Second / tailRateBlocks)
	r.mu.Unlock()
	if d := at.Sub(now); d > 0 {
		t := time.NewTimer(d)
		defer t.Stop()
		select {
		case <-t.C:
		case <-ctx.Done():
		}
	}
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
	case req.Tail:
		key += "|tail"
		slots = tailSlots
	case req.Blocks != nil:
		key += "|trace"
		slots = traceSlots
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
	// data: the image blocks holding file data (in use, not fixed metadata),
	// sorted, and false when they are more than limit (ext4 only).
	data func(limit int) ([]int64, bool)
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
	return prewarmPlan{meta: g.metaBlocks(), dirs: func() []int64 {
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

	budget := req.MaxBytes
	if budget <= 0 {
		budget = envInt("VOLD_PREWARM_MAX_BYTES", 8<<30)
	}
	if mx := d.l1.Max(); mx > 0 && budget > mx/4 {
		budget = mx / 4
	}
	lane := "pw/" + req.VolumeID
	if req.Blocks != nil || req.Tail {
		lane = "pf/" + req.VolumeID
	}
	lctx := d.format(d.lane(ctx, lane), req.Format)
	var (
		local, fetched, failed, skip atomic.Int64
		fetchedBytes, reserved       atomic.Int64
		stop                         atomic.Bool
	)
	seen := map[Sha]bool{}
	// pick turns image blocks into the distinct non-zero blocks not yet
	// taken by an earlier phase (with the first block each is at: a format
	// 3 image reads it through that block's pack).
	type pickedBlock struct {
		sha Sha
		blk int64
	}
	pick := func(blks []int64) []pickedBlock {
		var out []pickedBlock
		for _, blk := range blks {
			s, err := m.Get(ctx, blk)
			if err != nil {
				failed.Add(1)
				continue
			}
			if !s.IsZero() && !seen[s] {
				seen[s] = true
				out = append(out, pickedBlock{s, blk})
			}
		}
		return out
	}
	bb := d.batcher(req.Format, req.L2)
	// A mount's prefetch reads through the regional cache only if the cache
	// holds most of its first blocks; hit rates are bimodal, and one block at
	// a time as fills is far slower than S3 in batches.
	probeL2 := func(order []pickedBlock) {
		if !req.L2 || d.l2.c == nil || len(order) == 0 {
			return
		}
		probe := order[:min(tailL2Probe, len(order))]
		shas := make([]Sha, len(probe))
		for i, t := range probe {
			shas[i] = t.sha
		}
		res.ViaL2 = 2*len(d.l2.holding(ctx, req.OrgID, shas)) >= len(probe)
		if !res.ViaL2 {
			bb = d.batcher(req.Format, false)
		}
	}
	// run fetches order with prewarmParallel workers and returns once every
	// block is local, failed or skipped. It reports whether all are local.
	run := func(order []pickedBlock) bool {
		var next, done atomic.Int64
		var wg sync.WaitGroup
		workers := max(1, prewarmParallel)
		if req.Tail && bb != nil {
			workers = tailWorkers() // a batch holds batch memory; a block does not
		}
		for w := 0; w < min(workers, max(1, len(order))); w++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				for {
					if (req.Blocks != nil || req.Tail) && w >= traceUploadWorkers {
						// A boot trace gives way to the host's commit
						// uploads: past its first few workers, it waits.
						for d.commitUploads.Load() > 0 && ctx.Err() == nil {
							select {
							case <-ctx.Done():
							case <-time.After(traceUploadPoll):
							}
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
						if stop.Load() || ctx.Err() != nil || !d.l1.admits() || reserved.Add(BlockSize) > budget {
							stop.Store(true)
							skip.Add(1)
							continue
						}
						todo = append(todo, order[i])
					}
					if req.Tail && len(todo) > 0 {
						for waited := time.Duration(0); d.l1.Waiting.Load() > 0 && ctx.Err() == nil && waited < tailYieldMax; waited += tailYieldPoll {
							select {
							case <-ctx.Done():
							case <-time.After(tailYieldPoll):
							}
						}
						tailRate.wait(ctx, len(todo))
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
						raw, err := d.ensureImageBlock(lctx, req.OrgID, m, t.blk, t.sha, req.Format, fallback(req.OrgID, t.sha.String()))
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

	if req.Blocks != nil || req.Tail {
		order := pick(req.Blocks)
		if req.ImageTail {
			order = append(order, pick(d.imageTail(ctx, req, m))...)
		}
		probeL2(order)
		run(order)
		res.Blocks = len(seen)
		res.Local, res.Fetched, res.Failed, res.Skipped = int(local.Load()), int(fetched.Load()), int(failed.Load()), int(skip.Load())
		res.FetchedBytes = fetchedBytes.Load()
		res.MetaMs, res.DirMs = -1, -1
		res.ElapsedMs = time.Since(start).Milliseconds()
		return res, ctx.Err()
	}
	plan := d.prewarmPlanFor(ctx, req, m)
	meta := pick(plan.meta)
	res.MetaBlocks = len(meta)
	res.MetaMs, res.DirMs = -1, -1
	metaOK := run(meta)
	if metaOK {
		res.MetaMs = time.Since(start).Milliseconds()
	}
	if plan.dirs != nil && !stop.Load() && ctx.Err() == nil {
		dirs := pick(plan.dirs())
		res.DirBlocks = len(dirs)
		if run(dirs) && metaOK {
			res.DirMs = time.Since(start).Milliseconds()
		}
	} else if plan.dirs == nil && metaOK {
		res.DirMs = res.MetaMs
	}
	// The rest a segment at a time: its map is read as the walk reaches it.
	for lo := int64(0); lo < m.NBlocks() && !stop.Load() && ctx.Err() == nil; lo += SegmentBlocks {
		seg := make([]int64, min(SegmentBlocks, m.NBlocks()-lo))
		for i := range seg {
			seg[i] = lo + int64(i)
		}
		run(pick(seg))
	}
	res.Blocks = len(seen)
	res.Local, res.Fetched, res.Failed, res.Skipped = int(local.Load()), int(fetched.Load()), int(failed.Load()), int(skip.Load())
	res.FetchedBytes = fetchedBytes.Load()
	res.ElapsedMs = time.Since(start).Milliseconds()
	return res, ctx.Err()
}

// imageTail is a tail from the image itself, for a commit with no recent
// blocks: its ext4 metadata and data blocks, when they are at most
// traceRecentFirst.
func (d *Daemon) imageTail(ctx context.Context, req PrewarmReq, m *ImageMap) []int64 {
	plan := d.prewarmPlanFor(ctx, req, m)
	if plan.data == nil {
		return nil
	}
	data, fits := plan.data(traceRecentFirst)
	if !fits || len(plan.meta)+len(data) > traceRecentFirst {
		return nil
	}
	return append(slices.Clone(plan.meta), data...)
}

func (d *Daemon) prewarmDrop(ctx context.Context, req PrewarmReq) (PrewarmResult, error) {
	start := time.Now()
	m, _, err := d.loadImage(ctx, req.OrgID, req.VolumeID, req.Commit)
	if err != nil {
		return PrewarmResult{}, err
	}
	res := PrewarmResult{ImageSha: req.Commit.ImageSha}
	seen := map[Sha]bool{}
	for blk := int64(0); blk < m.NBlocks(); blk++ {
		s, err := m.Get(ctx, blk)
		if err != nil {
			return res, err
		}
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
		if blk >= m.NBlocks() {
			return fmt.Errorf("read past the image")
		}
		in := off % BlockSize
		n := min(int64(len(p)), BlockSize-in)
		s, err := m.Get(ctx, blk)
		if err != nil {
			return err
		}
		if s.IsZero() {
			clear(p[:n])
		} else if _, err := d.readBlock(d.format(lctx, req.Format), req.OrgID, s, p[:n], in, req.L2); err != nil {
			return err
		}
		p, off = p[n:], off+n
	}
	return nil
}
