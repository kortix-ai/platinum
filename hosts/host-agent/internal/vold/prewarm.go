package vold

// Prewarm (docs/internal/volume-node-share-plan.md, P4): pull a commit's
// blocks into this host's block cache (L1) ahead of the reads, so the first
// walk and the first full read on a node that has never seen the volume run
// at warm-cache speed instead of faulting 1 MiB blocks one at a time from the
// L2 or S3.
//
// Order: the ext4 metadata first (superblock and group descriptors, then the
// block and inode bitmaps and the used part of every inode table: what a
// `find` or `ls -R` reads), then every other block of the image in ascending
// order, which is the order a full read by path mostly follows. A block the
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
	"encoding/binary"
	"errors"
	"fmt"
	"io/fs"
	"log"
	"sort"
	"sync"
	"sync/atomic"
	"time"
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
}

// PrewarmResult says what a prewarm did.
type PrewarmResult struct {
	ImageSha     string `json:"imageSha"`
	Blocks       int    `json:"blocks"`     // distinct non-zero blocks in the image
	MetaBlocks   int    `json:"metaBlocks"` // of those, holding ext4 metadata
	Local        int    `json:"local"`      // already in L1
	Fetched      int    `json:"fetched"`
	FetchedBytes int64  `json:"fetchedBytes"`
	Failed       int    `json:"failed"`
	// Skipped blocks were left out by the byte budget or because the cache
	// stopped admitting blocks.
	Skipped   int   `json:"skipped"`
	Dropped   int   `json:"dropped,omitempty"`
	MetaMs    int64 `json:"metaMs"` // until every metadata block was local
	ElapsedMs int64 `json:"elapsedMs"`
	Joined    bool  `json:"joined,omitempty"`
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
		log.Printf("[vold] prewarm %s/g%d (%s): %d blocks (%d metadata), %d local, %d fetched in %d ms (metadata in %d ms), %d failed, %d skipped",
			vm.MountID, vm.Generation, vm.Commit.CommitID, res.Blocks, res.MetaBlocks, res.Local, res.Fetched, res.ElapsedMs, res.MetaMs, res.Failed, res.Skipped)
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
	case prewarmSlots <- struct{}{}:
		defer func() { <-prewarmSlots }()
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

// prewarmList is the image's distinct non-zero blocks, metadata first.
func (d *Daemon) prewarmList(ctx context.Context, req PrewarmReq, m *ImageMap) (order []Sha, meta int) {
	seen := make(map[Sha]bool, len(m.Blocks))
	add := func(blk int64) {
		if blk < 0 || blk >= int64(len(m.Blocks)) {
			return
		}
		s := m.Blocks[blk]
		if s.IsZero() || seen[s] {
			return
		}
		seen[s] = true
		order = append(order, s)
	}
	if m.FS.Type == "" || m.FS.Type == "ext4" {
		read := func(off int64, p []byte) error { return d.readImage(ctx, req, m, off, p) }
		if blks, err := ext4MetaBlocks(read, m.SizeBytes); err == nil {
			for _, b := range blks {
				add(b)
			}
		}
	}
	meta = len(order)
	for b := range m.Blocks {
		add(int64(b))
	}
	return order, meta
}

func (d *Daemon) prewarm(ctx context.Context, req PrewarmReq) (PrewarmResult, error) {
	start := time.Now()
	m, _, err := d.loadImage(ctx, req.OrgID, req.VolumeID, req.Commit)
	if err != nil {
		return PrewarmResult{}, err
	}
	res := PrewarmResult{ImageSha: req.Commit.ImageSha}
	order, meta := d.prewarmList(ctx, req, m)
	res.Blocks, res.MetaBlocks = len(order), meta

	budget := req.MaxBytes
	if budget <= 0 {
		budget = envInt("VOLD_PREWARM_MAX_BYTES", 8<<30)
	}
	if mx := d.l1.Max(); mx > 0 && budget > mx/4 {
		budget = mx / 4
	}
	lctx := d.format(d.lane(ctx, "pw/"+req.VolumeID), req.Format)
	var (
		next                         atomic.Int64
		local, fetched, failed, skip atomic.Int64
		fetchedBytes, reserved       atomic.Int64
		metaLeft                     atomic.Int64
		metaDone                     atomic.Int64
		stop                         atomic.Bool
	)
	metaLeft.Store(int64(meta))
	noteMeta := func(i int64) {
		if i < int64(meta) && metaLeft.Add(-1) == 0 {
			metaDone.Store(time.Since(start).Milliseconds())
		}
	}
	if meta == 0 {
		metaDone.Store(0)
	}
	var wg sync.WaitGroup
	for w := 0; w < max(1, prewarmParallel); w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				i := next.Add(1) - 1
				if i >= int64(len(order)) {
					return
				}
				h := order[i].String()
				if d.l1.Has(req.OrgID, h) {
					local.Add(1)
					noteMeta(i)
					continue
				}
				if stop.Load() || ctx.Err() != nil || !d.l1.admits() || reserved.Add(BlockSize) > budget {
					stop.Store(true)
					skip.Add(1)
					continue
				}
				raw, err := d.l1.Ensure(lctx, req.OrgID, h, func(c context.Context) ([]byte, error) {
					b, err := d.fetch(c, req.OrgID, h, req.L2)
					if err != nil && !req.L2 && errors.Is(err, fs.ErrNotExist) && d.l2.c != nil {
						// A fast-acked block is on the L2 before it is in S3.
						return d.l2.get(c, req.OrgID, h)
					}
					return b, err
				})
				if err != nil {
					failed.Add(1)
					continue
				}
				fetched.Add(1)
				if raw != nil {
					fetchedBytes.Add(int64(len(raw)))
				} else {
					fetchedBytes.Add(BlockSize)
				}
				noteMeta(i)
			}
		}()
	}
	wg.Wait()
	res.Local, res.Fetched, res.Failed, res.Skipped = int(local.Load()), int(fetched.Load()), int(failed.Load()), int(skip.Load())
	res.FetchedBytes = fetchedBytes.Load()
	res.MetaMs = metaDone.Load()
	if metaLeft.Load() > 0 {
		res.MetaMs = -1
	}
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

// ext4 on-disk constants (fs/ext4/ext4.h).
const (
	ext4Magic          = 0xEF53
	ext4Incompat64Bit  = 0x80
	ext4IncompatMetaBG = 0x10
	ext4BGInodeUninit  = 0x1
	ext4MaxMetaBlocks  = 1 << 16 // 64 GiB of metadata blocks: never in practice
)

// ext4MetaBlocks returns the 1 MiB image blocks that hold ext4 metadata:
// block 0 (superblock), the group descriptor table, every group's block and
// inode bitmaps, and the used part of every inode table (all of it unless the
// group says its inodes are uninitialised). read reads the image. An image
// that is not ext4, or uses meta_bg (descriptors spread over the disk),
// returns just block 0 and an error.
func ext4MetaBlocks(read func(off int64, p []byte) error, size int64) ([]int64, error) {
	sb := make([]byte, 1024)
	if err := read(1024, sb); err != nil {
		return nil, err
	}
	le16 := func(b []byte, o int) uint64 { return uint64(binary.LittleEndian.Uint16(b[o:])) }
	le32 := func(b []byte, o int) uint64 { return uint64(binary.LittleEndian.Uint32(b[o:])) }
	if le16(sb, 0x38) != ext4Magic {
		return []int64{0}, fmt.Errorf("not ext4")
	}
	logBS := le32(sb, 0x18)
	if logBS > 6 {
		return []int64{0}, fmt.Errorf("ext4: block size 2^%d", 10+logBS)
	}
	bs := int64(1024) << logBS
	incompat := le32(sb, 0x60)
	if incompat&ext4IncompatMetaBG != 0 {
		return []int64{0}, fmt.Errorf("ext4: meta_bg")
	}
	blocks := le32(sb, 0x04)
	descSize := int64(32)
	if incompat&ext4Incompat64Bit != 0 {
		blocks |= le32(sb, 0x150) << 32
		if ds := int64(le16(sb, 0xFE)); ds >= 64 {
			descSize = ds
		}
	}
	first := int64(le32(sb, 0x14))
	perGroup := int64(le32(sb, 0x20))
	inodesPerGroup := int64(le32(sb, 0x28))
	inodeSize := int64(le16(sb, 0x58))
	if perGroup <= 0 || inodeSize <= 0 || int64(blocks) <= first || int64(blocks)*bs > size+bs {
		return []int64{0}, fmt.Errorf("ext4: bad superblock")
	}
	groups := (int64(blocks) - first + perGroup - 1) / perGroup
	gdt := make([]byte, groups*descSize)
	gdtOff := (first + 1) * bs
	if gdtOff+int64(len(gdt)) > size {
		return []int64{0}, fmt.Errorf("ext4: descriptors past the image")
	}
	if err := read(gdtOff, gdt); err != nil {
		return []int64{0}, err
	}
	set := map[int64]bool{0: true}
	addRange := func(byteOff, n int64) {
		if n <= 0 || byteOff < 0 || byteOff >= size {
			return
		}
		for b := byteOff / BlockSize; b <= (min(byteOff+n, size)-1)/BlockSize && len(set) < ext4MaxMetaBlocks; b++ {
			set[b] = true
		}
	}
	addRange(gdtOff, int64(len(gdt)))
	for g := int64(0); g < groups; g++ {
		e := gdt[g*descSize:]
		bb, ib, it := le32(e, 0x0), le32(e, 0x4), le32(e, 0x8)
		unused := int64(le16(e, 0x1C))
		if descSize >= 64 {
			bb |= le32(e, 0x20) << 32
			ib |= le32(e, 0x24) << 32
			it |= le32(e, 0x28) << 32
			unused |= int64(le16(e, 0x32)) << 16
		}
		addRange(int64(bb)*bs, bs)
		addRange(int64(ib)*bs, bs)
		if le16(e, 0x12)&ext4BGInodeUninit != 0 {
			continue
		}
		used := max(inodesPerGroup-unused, 0)
		addRange(int64(it)*bs, used*inodeSize)
	}
	out := make([]int64, 0, len(set))
	for b := range set {
		out = append(out, b)
	}
	sort.Slice(out, func(i, j int) bool { return out[i] < out[j] })
	return out, nil
}
