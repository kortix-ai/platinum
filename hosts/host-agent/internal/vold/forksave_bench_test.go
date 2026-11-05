//go:build linux

package vold

import (
	"context"
	"crypto/rand"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"math"
	mrand "math/rand/v2"
	"os"
	"path/filepath"
	"runtime"
	"runtime/debug"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/minio/minio-go/v7"

	pts3 "github.com/kortix-ai/platinum/hosts/host-agent/internal/s3"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// A forked volume's explicit-commit save, whole blocks (the host is sent no
// format: write-behind stores idle blocks as they cool, the commit stores the
// rest) against chunked behind the ack (the host is sent format 2 and fast
// ack: idle blocks are staged on L1 and the regional cache and chunked ahead
// by a seed, the commit acknowledges and the chunk write finishes behind it),
// through the daemon's own commit pipeline over a real S3 bucket.
//
//	PT_FORKSAVE_BENCH=1 PT_S3_*=... TMPDIR=/tmp/vn-x go test -run '^TestForkSaveBench$' -v ./internal/vold
//
// PT_FORKSAVE_SCENARIO: "vulcan" (a few GiB of large files written over about
// 45 s into an empty fork) or "docker" (a fork of a PT_FORKSAVE_BASE_GIB
// source whose format 2 blocks are already in S3, and a docker-like job:
// layer tarballs, many small extracted files, and in-place edits of source
// files). PT_FORKSAVE_GIB (3, vulcan only), PT_FORKSAVE_SECS (45 / 30, the
// time the job spends writing), PT_FORKSAVE_RUNS (2), PT_FORKSAVE_RTT_MS (14,
// a control plane round trip, also the chunk catalog's), PT_FORKSAVE_L2_MS (3,
// one regional cache write). Everything goes under <PT_S3_PREFIX>/vfs-<random>/
// and is removed after. The file index is a stand-in that costs nothing, and
// the regional cache is in memory with the delay above.

// fsChunker is cmd/host-agent's volChunker over the S3 store, seeds and
// prepared recipes included.
type fsChunker struct {
	st  *volimg.S3Store
	cat volimg.ChunkCatalog
}

func (c fsChunker) WriteChunked(ctx context.Context, r ChunkedReq) (ChunkedResult, error) {
	var prepared map[volimg.SHA]bool
	if len(r.Prepared) > 0 {
		raw := make(map[volimg.SHA][]byte, len(r.Prepared))
		for _, s := range r.Blocks {
			if b, ok := r.Prepared[s]; ok {
				raw[volimg.SHA(s)] = b
			}
		}
		var err error
		if prepared, err = volimg.StorePreparedEncoded(ctx, c.st, r.Org, raw, 32); err != nil {
			return ChunkedResult{}, err
		}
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
		return ChunkedResult{Recipes: len(prepared), Prepared: len(prepared)}, nil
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
	var known func(volimg.SHA) (volimg.ChunkRef, bool)
	if r.Known != nil {
		known = func(s volimg.SHA) (volimg.ChunkRef, bool) {
			k, ok := r.Known(Sha(s))
			return volimg.ChunkRef{Sha: volimg.SHA(k.Sha), Pack: volimg.SHA(k.Pack), Off: k.Off, Stored: k.Stored, FrameRaw: k.FrameRaw, At: k.At, Raw: k.Raw}, ok
		}
	}
	var onStored func([]volimg.ChunkRef) error
	if r.OnStored != nil {
		onStored = func(refs []volimg.ChunkRef) error {
			out := make([]ChunkRef, len(refs))
			for i, k := range refs {
				out[i] = ChunkRef{Sha: Sha(k.Sha), Pack: Sha(k.Pack), Off: k.Off, Stored: k.Stored, FrameRaw: k.FrameRaw, At: k.At, Raw: k.Raw}
			}
			return r.OnStored(out)
		}
	}
	prefetch := make([]volimg.SHA, len(r.Prefetch))
	for i, p := range r.Prefetch {
		prefetch[i] = volimg.SHA(p)
	}
	splitSpans := int64(-1)
	if r.DenseRecipes {
		splitSpans = 0
	}
	res, err := volimg.WriteChunked(ctx, volimg.ChunkedWrite{
		Org: r.Org, VolumeID: r.VolumeID, Upload: r.CommitID, Store: c.st, Catalog: c.cat, Shas: shas, Known: known,
		OnStored: onStored, Prefetch: prefetch, Reported: r.Reported, Keep: r.Seed,
		Plan: volimg.ChunkPlanIn{
			Blocks: blocks, Files: files, Dirty: r.Dirty, Whole: r.Whole, SplitSpans: splitSpans,
			Read: func(off int64, p []byte) error { return r.Image.ReadAt(ctx, p, off) },
			Base: func(blk int64) (*volimg.Recipe, error) {
				b := r.Base[blk]
				if b.IsZero() {
					return nil, nil
				}
				var rec *volimg.Recipe
				var err error
				if fs, ok := any(c.st).(volimg.FreshRecipeStore); ok {
					rec, err = fs.GetRecipeFresh(ctx, r.Org, b.String())
				} else {
					rec, err = c.st.GetRecipe(ctx, r.Org, b.String())
				}
				if err != nil {
					if !errors.Is(err, volimg.ErrNotFound) {
						return nil, nil
					}
					return nil, nil
				}
				if r.ClaimBase {
					for _, p := range rec.Packs() {
						if cerr := c.st.ClaimPack(ctx, r.Org, p); cerr != nil {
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
	return ChunkedResult{Seeded: seeded, Prepared: len(prepared), Recipes: res.Recipes + len(prepared), RawBlocks: res.RawBlocks, Packs: res.Packs,
		NewChunks: res.NewChunks, DedupChunks: res.DedupChunks, WaitedChunks: res.WaitedChunks, CatalogErrors: res.CatalogErrors,
		NewBytes: res.NewBytes, UploadedBytes: res.UploadedBytes, PlanMs: res.PlanDur.Milliseconds(), WaitMs: res.WaitDur.Milliseconds()}, err
}

// fsCatalog is the control plane's chunk catalog for one org in memory, with a
// round trip per call: a chunk stored once is answered to every later claim.
type fsCatalog struct {
	rtt time.Duration
	mu  sync.Mutex
	m   map[volimg.SHA]volimg.ChunkRef
}

func (c *fsCatalog) Claim(_ context.Context, _, _, _ string, chunks []volimg.CatalogChunk, _ []volimg.SHA) ([]volimg.CatalogEntry, error) {
	time.Sleep(c.rtt)
	c.mu.Lock()
	defer c.mu.Unlock()
	var out []volimg.CatalogEntry
	for _, ch := range chunks {
		if ref, ok := c.m[ch.Sha]; ok {
			out = append(out, volimg.CatalogEntry{Sha: ch.Sha, State: volimg.CatalogStored, Ref: ref})
		}
	}
	return out, nil
}

func (c *fsCatalog) Stored(_ context.Context, _, _, _ string, refs []volimg.ChunkRef) error {
	time.Sleep(c.rtt)
	c.mu.Lock()
	defer c.mu.Unlock()
	for _, r := range refs {
		c.m[r.Sha] = r
	}
	return nil
}

// fsL2 is the regional cache node of the rig (holder pins, extend) with a
// delay on each write.
type fsL2 struct {
	*pinL2
	delay time.Duration
}

func (l *fsL2) PutPinned(ctx context.Context, key string, blob []byte, until time.Time) (string, error) {
	time.Sleep(l.delay)
	return l.pinL2.PutPinned(ctx, key, blob, until)
}

func (l *fsL2) Put(ctx context.Context, key string, b []byte) error {
	time.Sleep(l.delay)
	return l.pinL2.PutProducer(ctx, key, b)
}

func (l *fsL2) PutProducer(ctx context.Context, key string, b []byte) error {
	time.Sleep(l.delay)
	return l.pinL2.PutProducer(ctx, key, b)
}

// fsGen is the image of a source volume, generated, never held: a block of
// a source file's data is text-like (about threefold compressible) seven
// times in ten, incompressible otherwise.
const fsBaseFirstBlk = 64 // the source's data starts at 64 MiB
const fsBaseFileBlks = 8  // in files of 8 MiB

func fsFill(blk int64, salt uint64, text bool, p []byte) {
	r := mrand.New(mrand.NewPCG(uint64(blk), salt))
	if text {
		copy(p, rfText(r, len(p)))
		return
	}
	for i := 0; i+8 <= len(p); i += 8 {
		binary.LittleEndian.PutUint64(p[i:], r.Uint64())
	}
}

func fsBaseBlock(blk int64, p []byte) {
	fsFill(blk, 99, (blk/fsBaseFileBlks)%10 < 7, p)
}

type fsBaseView struct {
	size int64
	last int64 // blocks from fsBaseFirstBlk
}

func (v fsBaseView) Size() int64 { return v.size }
func (v fsBaseView) ReadAt(_ context.Context, p []byte, off int64) error {
	for n := 0; n < len(p); {
		blk := (off + int64(n)) / BlockSize
		in := (off + int64(n)) % BlockSize
		buf := make([]byte, BlockSize)
		if blk >= fsBaseFirstBlk && blk < fsBaseFirstBlk+v.last {
			fsBaseBlock(blk, buf)
		}
		n += copy(p[n:], buf[in:])
	}
	return nil
}

// fsSeedBase stores a source volume of gib GiB as format 2 blocks (recipes of
// chunks in packs) under st, as a format 2 commit leaves them, and returns its
// image. The shas are those of the generated data.
func fsSeedBase(t *testing.T, ch fsChunker, shas []Sha, gib int64) *ImageMap {
	t.Helper()
	nblk := gib << 10
	img := EmptyImage(16 << 30)
	copy(img.Blocks[fsBaseFirstBlk:], shas[:nblk])
	view := fsBaseView{size: 16 << 30, last: nblk}
	const batch = 256
	for lo := int64(0); lo < nblk; lo += batch {
		hi := min(lo+batch, nblk)
		req := ChunkedReq{Org: "org", VolumeID: "vol_fsb", CommitID: fmt.Sprintf("base%d", lo), Image: view, Dirty: func(int64) bool { return true },
			Blocks: map[int64]Sha{}, Base: map[int64]Sha{}}
		for b := lo; b < hi; b++ {
			req.Blocks[fsBaseFirstBlk+b] = shas[b]
			if b%fsBaseFileBlks == 0 {
				req.Files = append(req.Files, FileExtents{Ino: uint64(1000 + b/fsBaseFileBlks), Extents: []FileExtent{{FileOff: 0, ImageOff: (fsBaseFirstBlk + b) * BlockSize, Len: fsBaseFileBlks * BlockSize}}})
			}
		}
		if _, err := ch.WriteChunked(context.Background(), req); err != nil {
			t.Fatalf("seed the source: %v", err)
		}
	}
	return img
}

// fsPacer spreads a job's writes over its duration.
type fsPacer struct {
	start       time.Time
	total, done int64
	dur         time.Duration
}

func (p *fsPacer) wait(n int64) {
	p.done += n
	if d := time.Until(p.start.Add(time.Duration(float64(p.dur) * float64(p.done) / float64(p.total)))); d > 0 {
		time.Sleep(d)
	}
}

type fsJob struct {
	name  string
	size  int64
	bytes int64 // what the job writes, for pacing
	run   func(t *testing.T, m *Mount, p *fsPacer, seed uint64) []FileExtents
}

func fsWrite(t *testing.T, m *Mount, p *fsPacer, buf []byte, off int64) {
	if err := m.writeAt(context.Background(), buf, off); err != nil {
		t.Fatal(err)
	}
	p.wait(int64(len(buf)))
}

// fsMeta is the metadata around n files: an inode table block per 16, a
// directory block per 64, the block bitmap and the journal.
func fsMeta(t *testing.T, m *Mount, p *fsPacer, r *mrand.Rand, i int, last bool) {
	if i%16 == 15 || last {
		fsWrite(t, m, p, rfText(r, 4096), 8<<20+int64(i/16)*4096)
	}
	if i%64 == 63 || last {
		fsWrite(t, m, p, rfText(r, 4096), 12<<20+int64(i/64)*4096)
		fsWrite(t, m, p, rfText(r, 4096), 4<<20)
	}
	if i%200 == 199 || last {
		fsWrite(t, m, p, rfText(r, 128<<10), 16<<20+int64(i*128<<10)%(32<<20))
	}
}

// fsVulcan: gib GiB in 256 MiB files, half text-like and half incompressible,
// written in order from 1 GiB in 1 MiB writes.
func fsVulcan(gib int64, secs time.Duration) fsJob {
	return fsJob{name: "vulcan", size: 8 << 30, bytes: gib << 30, run: func(t *testing.T, m *Mount, p *fsPacer, seed uint64) []FileExtents {
		r := mrand.New(mrand.NewPCG(seed, 5))
		var files []FileExtents
		off := int64(1 << 30)
		nfiles := int(gib * 4)
		buf := make([]byte, BlockSize)
		for i := 0; i < nfiles; i++ {
			fo := off
			for b := int64(0); b < 256; b++ {
				fsFill(off/BlockSize, seed, i%2 == 0, buf)
				fsWrite(t, m, p, buf, off)
				off += BlockSize
			}
			files = append(files, FileExtents{Ino: uint64(100 + i), Extents: []FileExtent{{FileOff: 0, ImageOff: fo, Len: 256 << 20}}})
			fsMeta(t, m, p, r, i, i == nfiles-1)
		}
		return files
	}}
}

// fsDocker: twelve 40 MiB layer tarballs (incompressible), each followed by
// the extraction of 1250 files of 1 KiB to 256 KiB (log-uniform, 60% text-like;
// dupPct percent of them the same bytes as the start of a source file, as a
// package installed twice is), then 64 in-place edits of 256 KiB, not block aligned, inside source files.
func fsDocker(baseGiB, dupPct int64) fsJob {
	return fsJob{name: "docker", size: 16 << 30, bytes: 12*(40<<20) + 15000*46<<10 + 64*(256<<10), run: func(t *testing.T, m *Mount, p *fsPacer, seed uint64) []FileExtents {
		r := mrand.New(mrand.NewPCG(seed, 7))
		var files []FileExtents
		off := (fsBaseFirstBlk + baseGiB<<10 + 64) * BlockSize
		ino, nf := uint64(100000), 0
		for l := 0; l < 12; l++ {
			tb := make([]byte, 1<<20)
			for b := 0; b < 40; b++ {
				fsFill(off/BlockSize, seed, false, tb)
				fsWrite(t, m, p, tb, off)
				off += BlockSize
			}
			for f := 0; f < 1250; f++ {
				n := int(math.Exp(math.Log(1024) + r.Float64()*(math.Log(256<<10)-math.Log(1024))))
				al := int64(n+4095) &^ 4095
				buf := make([]byte, al)
				if int64(r.IntN(100)) < dupPct {
					sb := make([]byte, BlockSize)
					fsBaseBlock(fsBaseFirstBlk+r.Int64N(baseGiB<<10/fsBaseFileBlks)*fsBaseFileBlks, sb)
					copy(buf, sb[:n])
				} else if r.IntN(10) < 6 {
					copy(buf, rfText(r, n))
				} else {
					for i := 0; i+8 <= n; i += 8 {
						binary.LittleEndian.PutUint64(buf[i:], r.Uint64())
					}
				}
				fsWrite(t, m, p, buf, off)
				files = append(files, FileExtents{Ino: ino, Extents: []FileExtent{{FileOff: 0, ImageOff: off, Len: al}}})
				ino++
				off += al
				fsMeta(t, m, p, r, nf, false)
				nf++
			}
		}
		fsMeta(t, m, p, r, nf, true)
		nfiles := baseGiB << 10 / fsBaseFileBlks
		for e := 0; e < 64; e++ {
			k := r.Int64N(nfiles)
			in := int64(r.IntN(7*1024/4)) * 4096 // 4 KiB aligned, within the first 7 MiB
			at := (fsBaseFirstBlk+k*fsBaseFileBlks)*BlockSize + in
			buf := make([]byte, 256<<10)
			for i := 0; i+8 <= len(buf); i += 8 {
				binary.LittleEndian.PutUint64(buf[i:], r.Uint64())
			}
			fsWrite(t, m, p, buf, at)
			files = append(files, FileExtents{Ino: uint64(1000 + k), Extents: []FileExtent{{FileOff: 0, ImageOff: (fsBaseFirstBlk + k*fsBaseFileBlks) * BlockSize, Len: fsBaseFileBlks * BlockSize}}})
		}
		return files
	}}
}

type fsArm struct {
	name    string
	chunked bool
}

type fsRun struct {
	write, ack, durable time.Duration
	pendingBlocks       int
	stagedBlocks        int64 // staged on L1 and the regional cache before the commit
	wbUploaded          int64 // whole blocks the write-behind stored before the commit
	stored              int64 // bytes the save added to S3, from the first write to durable
	objects             int
	peakDisk            int64
}

func fsDiskUse(dir string) int64 {
	var n int64
	_ = filepath.WalkDir(dir, func(p string, d os.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return nil
		}
		var st syscall.Stat_t
		if syscall.Lstat(p, &st) == nil {
			n += st.Blocks * 512
		}
		return nil
	})
	return n
}

func TestForkSaveBench(t *testing.T) {
	if os.Getenv("PT_FORKSAVE_BENCH") == "" {
		t.Skip("set PT_FORKSAVE_BENCH=1 and the PT_S3_* keys")
	}
	cfg := pts3.FromEnv()
	if !cfg.Enabled() {
		t.Fatal("PT_S3_* not set")
	}
	scen := envStr("PT_FORKSAVE_SCENARIO", "vulcan")
	runs := int(benchEnvInt("PT_FORKSAVE_RUNS", 2))
	rtt := time.Duration(benchEnvInt("PT_FORKSAVE_RTT_MS", 14)) * time.Millisecond
	l2delay := time.Duration(benchEnvInt("PT_FORKSAVE_L2_MS", 3)) * time.Millisecond
	baseGiB := benchEnvInt("PT_FORKSAVE_BASE_GIB", 10)
	var job fsJob
	var secs time.Duration
	switch scen {
	case "vulcan":
		secs = time.Duration(benchEnvInt("PT_FORKSAVE_SECS", 45)) * time.Second
		job = fsVulcan(benchEnvInt("PT_FORKSAVE_GIB", 3), secs)
		baseGiB = 0
	case "docker":
		secs = time.Duration(benchEnvInt("PT_FORKSAVE_SECS", 30)) * time.Second
		dup := int64(25)
		if v := os.Getenv("PT_FORKSAVE_DUP_PCT"); v != "" {
			if _, err := fmt.Sscan(v, &dup); err != nil {
				t.Fatal(err)
			}
		}
		job = fsDocker(baseGiB, dup)
	default:
		t.Fatalf("unknown scenario %q", scen)
	}
	var tag [4]byte
	_, _ = rand.Read(tag[:])
	root := "vfs-" + hex.EncodeToString(tag[:])
	if p := os.Getenv("PT_S3_PREFIX"); p != "" {
		root = p + "/" + root
	}
	client, err := pts3.New(cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { removePrefix(t, client, root+"/") })
	ctx := context.Background()
	sizeOf := func(prefix string) (n int64, objs int) {
		for o := range client.Mc().ListObjects(ctx, client.Bucket(), minio.ListObjectsOptions{Prefix: prefix + "/", Recursive: true}) {
			if o.Err == nil {
				n += o.Size
				objs++
			}
		}
		return
	}

	// The source's block shas, once: the data is generated.
	var baseShas []Sha
	if baseGiB > 0 {
		nblk := baseGiB << 10
		baseShas = make([]Sha, nblk)
		var next atomic.Int64
		var wg sync.WaitGroup
		for w := 0; w < runtime.NumCPU(); w++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				buf := make([]byte, BlockSize)
				for {
					b := next.Add(1) - 1
					if b >= nblk {
						return
					}
					fsBaseBlock(fsBaseFirstBlk+b, buf)
					baseShas[b] = sum(buf)
				}
			}()
		}
		wg.Wait()
		t.Logf("source %d GiB: %d block shas", baseGiB, nblk)
	}

	arms := []fsArm{{"whole blocks (shortcut)", false}, {"chunked behind the ack", true}}
	one := func(arm fsArm, rep int) fsRun {
		prefix := fmt.Sprintf("%s/%s-%d", root, map[bool]string{false: "whole", true: "chunked"}[arm.chunked], rep)
		st := volimg.NewS3Store(volimg.S3Config{Client: client.Mc(), Bucket: client.Bucket(), Root: prefix + "/vol", Parallelism: 64, BlockCache: -1})
		objs := &memObjects{m: map[string][]byte{}}
		dd := filepath.Join(os.TempDir(), "vfs-"+hex.EncodeToString(tag[:])+fmt.Sprintf("-%d-%t", rep, arm.chunked))
		t.Cleanup(func() { os.RemoveAll(dd) })
		d := benchDaemon(t, dd, st, objs)
		idx := &rfIndex{}
		d.cfg.Index = idx
		ch := fsChunker{st: st, cat: &fsCatalog{rtt: rtt, m: map[volimg.SHA]volimg.ChunkRef{}}}
		d.cfg.Chunks = ch
		cp := &rttCP{idxCP: &idxCP{fastCP: newFastCP(), indexed: map[string]IndexReport{}}, rtt: rtt}
		d.cfg.CP = cp
		l2 := &fsL2{pinL2: newPinL2(), delay: l2delay}
		d.cfg.L2 = l2
		d.l2 = newL2Tier(d.ctx, l2)
		base := EmptyImage(job.size)
		if baseGiB > 0 {
			base = fsSeedBase(t, ch, baseShas, baseGiB)
		}
		m := benchMount(t, d, job.size, base, CommitRef{})
		m.st.MountPath = "/mnt/fork"
		// The policy a fork's mount is sent (vol/mounts.ts mountPolicy): both
		// arms inline metadata, fast ack and the regional cache; whole blocks
		// add write-behind and no format, chunked adds format 2 and none.
		m.st.Policy.AsyncIndex = false
		m.st.Policy.L2, m.st.Policy.FastAck = true, true
		m.st.Policy.Format, m.st.Policy.WriteBehind = 0, true
		if arm.chunked {
			m.st.Policy.Format, m.st.Policy.WriteBehind = FormatChunked, false
		}
		d.mu.Lock()
		d.mounts[m.key()] = m
		d.mu.Unlock()

		var peak atomic.Int64
		stop := make(chan struct{})
		var sampler sync.WaitGroup
		sampler.Add(1)
		go func() {
			defer sampler.Done()
			for {
				if n := fsDiskUse(dd); n > peak.Load() {
					peak.Store(n)
				}
				select {
				case <-stop:
					return
				case <-time.After(2 * time.Second):
				}
			}
		}()
		before, objsBefore := sizeOf(prefix)
		w0 := time.Now()
		pace := &fsPacer{start: w0, total: job.bytes, dur: secs}
		files := job.run(t, m, pace, uint64(rep)+1)
		out := fsRun{write: time.Since(w0)}
		idx.mu.Lock()
		idx.files = files
		idx.mu.Unlock()
		out.stagedBlocks = int64(m.stagedBytes() / BlockSize)
		out.wbUploaded = d.wb.uploaded.Load()
		e := takeEpoch(t, m)
		t0 := time.Now()
		res, err := m.commitEpoch(d.lane(ctx, "c/"+m.key()), e)
		out.ack = time.Since(t0)
		if err != nil {
			t.Fatalf("%s: commit: %v", arm.name, err)
		}
		req := cp.reqs[len(cp.reqs)-1]
		out.pendingBlocks = len(req.PendingBlocks)
		for {
			cp.idxCP.fastCP.mu.Lock()
			seen := map[string]bool{}
			for _, sha := range cp.blocks[res.CommitID] {
				seen[sha] = true
			}
			cp.idxCP.fastCP.mu.Unlock()
			n, b := d.BehindBacklog()
			if len(seen) >= len(req.PendingBlocks) && n == 0 && b == 0 {
				break
			}
			if time.Since(t0) > 20*time.Minute {
				t.Fatalf("%s: %d of %d pending blocks flushed, %d behind jobs", arm.name, len(seen), len(req.PendingBlocks), n)
			}
			time.Sleep(5 * time.Millisecond)
		}
		out.durable = time.Since(t0)
		after, objsAfter := sizeOf(prefix)
		out.stored, out.objects = after-before, objsAfter-objsBefore
		close(stop)
		sampler.Wait()
		out.peakDisk = peak.Load()
		t.Logf("%-24s rep %d: wrote %s | staged %d blocks, write-behind stored %d | commit of %d pending blocks: ack %s, durable %s | stored %.1f MiB in %d objects | peak disk %.2f GiB",
			arm.name, rep, out.write.Round(time.Millisecond), out.stagedBlocks, out.wbUploaded, out.pendingBlocks, out.ack.Round(time.Millisecond),
			out.durable.Round(time.Millisecond), float64(out.stored)/(1<<20), out.objects, float64(out.peakDisk)/(1<<30))
		d.cancel()
		m.baseWG.Wait()
		// The test's cleanups hold the daemon to the end of the bench: let go of
		// the regional cache's copies (the whole job) now.
		l2.pinL2.memL2.mu.Lock()
		l2.pinL2.memL2.m = map[string][]byte{}
		l2.pinL2.memL2.mu.Unlock()
		os.RemoveAll(dd)
		removePrefix(t, client, prefix+"/")
		debug.FreeOSMemory()
		return out
	}

	got := map[string][]fsRun{}
	for rep := 0; rep < runs; rep++ {
		for i := range arms {
			arm := arms[(i+rep)%len(arms)]
			got[arm.name] = append(got[arm.name], one(arm, rep))
		}
	}
	med := func(ds []time.Duration) (time.Duration, time.Duration, time.Duration) {
		sort.Slice(ds, func(i, j int) bool { return ds[i] < ds[j] })
		return ds[0], ds[len(ds)/2], ds[len(ds)-1]
	}
	for _, arm := range arms {
		var acks, durs []time.Duration
		var stored int64
		var peak int64
		for _, r := range got[arm.name] {
			acks, durs = append(acks, r.ack), append(durs, r.durable)
			stored += r.stored
			peak = max(peak, r.peakDisk)
		}
		a0, a1, a2 := med(acks)
		_, d1, d2 := med(durs)
		t.Logf("%s %-24s ack min/median/max %7s %7s %7s | durable median/max %7s %7s | stored %.1f MiB | peak disk %.2f GiB",
			strings.ToUpper(scen), arm.name, a0.Round(time.Millisecond), a1.Round(time.Millisecond), a2.Round(time.Millisecond),
			d1.Round(time.Millisecond), d2.Round(time.Millisecond), float64(stored)/float64(len(got[arm.name]))/(1<<20), float64(peak)/(1<<30))
	}
}
