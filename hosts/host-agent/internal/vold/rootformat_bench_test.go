//go:build linux

package vold

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	mrand "math/rand/v2"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/minio/minio-go/v7"

	pts3 "github.com/kortix-ai/platinum/hosts/host-agent/internal/s3"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// A root disk's save, format 1 against format 2, through the daemon's own
// commit pipeline over a real S3 bucket: the writer's compose, upload (format
// 1) or index and chunk write (format 2), the head CAS, and, with fast ack,
// the settle behind the acknowledgement. A control plane round trip is added
// to every call as the hosts see it (PT_ROOTFMT_RTT_MS, 14).
//
//	PT_ROOTFMT_BENCH=1 PT_S3_*=... TMPDIR=/tmp/vn-x go test -run '^TestRootFormatSaveBench$' -v ./internal/vold
//
// PT_ROOTFMT_FILES: a comma list of new-file counts, one workload each (the
// files are 1-8 KiB of text-like bytes, 4 KiB aligned; the ext4 metadata
// around them is written as an allocator does). PT_ROOTFMT_RUNS: repeats (3).
// Everything goes under <PT_S3_PREFIX>/vrf-<random>/ and is removed after.
// The regional cache is in memory (its round trip is not modelled), the file
// index is a stand-in that costs nothing (its real build is measured by
// cmd/host-agent TestRootInlineIndexBench), and the chunk catalog answers
// every chunk "yours to store" after a round trip.

// rfCatalog is the chunk catalog with a round trip and no memory.
type rfCatalog struct{ rtt time.Duration }

func (c rfCatalog) Claim(_ context.Context, _, _, _ string, _ []volimg.CatalogChunk, _ []volimg.SHA) ([]volimg.CatalogEntry, error) {
	time.Sleep(c.rtt)
	return nil, nil
}

func (c rfCatalog) Stored(_ context.Context, _, _, _ string, _ []volimg.ChunkRef) error {
	time.Sleep(c.rtt)
	return nil
}

// rfChunker is cmd/host-agent's volChunker in miniature over the S3 store.
type rfChunker struct {
	st  *volimg.S3Store
	cat volimg.ChunkCatalog
}

func (c rfChunker) WriteChunked(ctx context.Context, r ChunkedReq) (ChunkedResult, error) {
	shas := map[int64]volimg.SHA{}
	var blocks []int64
	for b, s := range r.Blocks {
		shas[b] = volimg.SHA(s)
		blocks = append(blocks, b)
	}
	sort.Slice(blocks, func(i, j int) bool { return blocks[i] < blocks[j] })
	var files []volimg.FileExtents
	for _, f := range r.Files {
		fe := volimg.FileExtents{Ino: f.Ino}
		for _, x := range f.Extents {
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
	var prefetch []volimg.SHA
	for _, p := range r.Prefetch {
		prefetch = append(prefetch, volimg.SHA(p))
	}
	res, err := volimg.WriteChunked(ctx, volimg.ChunkedWrite{Org: r.Org, VolumeID: r.VolumeID, Upload: r.CommitID, Store: c.st, Catalog: c.cat, Shas: shas,
		Known: known, OnStored: onStored, Prefetch: prefetch, Reported: r.Reported,
		Plan: volimg.ChunkPlanIn{Blocks: blocks, Files: files, Dirty: r.Dirty,
			Read: func(off int64, p []byte) error { return r.Image.ReadAt(ctx, p, off) },
			Base: func(blk int64) (*volimg.Recipe, error) {
				if r.Base[blk].IsZero() {
					return nil, nil
				}
				rec, err := c.st.GetRecipe(ctx, r.Org, r.Base[blk].String())
				if errors.Is(err, volimg.ErrNotFound) {
					return nil, nil
				}
				if err == nil && r.ClaimBase {
					for _, p := range rec.Packs() {
						if cerr := c.st.ClaimPack(ctx, r.Org, p); cerr != nil {
							return nil, nil
						}
					}
				}
				return rec, err
			}}})
	return ChunkedResult{Recipes: res.Recipes, RawBlocks: res.RawBlocks, Packs: res.Packs, NewChunks: res.NewChunks,
		DedupChunks: res.DedupChunks, NewBytes: res.NewBytes, UploadedBytes: res.UploadedBytes}, err
}

// rfIndex names the files of the workload, as pt-volfs would, at no cost.
type rfIndex struct {
	mu    sync.Mutex
	files []FileExtents
}

func (x *rfIndex) Build(ctx context.Context, r IndexReq) (IndexResult, error) {
	res, err := fakeIndex{pageBytes: 64}.Build(ctx, r)
	if r.Files {
		x.mu.Lock()
		res.Files = append([]FileExtents(nil), x.files...)
		x.mu.Unlock()
	}
	return res, err
}

type rfArm struct {
	name    string
	format  int
	fastAck bool
}

type rfRun struct {
	ack, settle time.Duration
	// read is a cold read of every block the commit wrote, on another daemon.
	read   time.Duration
	stored int64
	blocks int
}

var rfVocab = func() []string {
	r := mrand.New(mrand.NewPCG(5, 6))
	w := make([]string, 4000)
	for i := range w {
		b := make([]byte, 3+r.IntN(9))
		for j := range b {
			b[j] = byte('a' + r.IntN(26))
		}
		w[i] = string(b)
	}
	return w
}()

// rfText is n bytes of word-salad: it compresses about threefold, as source
// trees and package data do.
func rfText(r *mrand.Rand, n int) []byte {
	var sb strings.Builder
	for sb.Len() < n {
		sb.WriteString(rfVocab[r.IntN(len(rfVocab))])
		sb.WriteByte(' ')
	}
	return []byte(sb.String()[:n])
}

// rfWorkload writes nFiles new files and the metadata around them: data from
// 128 MiB on, the inode table and directory blocks from 8 MiB, the block
// bitmap at 4 MiB and the journal ring in 16-48 MiB. It returns the files.
func rfWorkload(t *testing.T, m *Mount, r *mrand.Rand, nFiles int) []FileExtents {
	ctx := context.Background()
	const dataAt = 128 << 20
	off := int64(dataAt)
	var files []FileExtents
	var jrn int64
	for i := 0; i < nFiles; i++ {
		n := 1024 + r.IntN(7*1024)
		al := int64(n+4095) &^ 4095
		buf := make([]byte, al)
		copy(buf, rfText(r, n))
		if err := m.writeAt(ctx, buf, off); err != nil {
			t.Fatal(err)
		}
		files = append(files, FileExtents{Ino: uint64(100 + i), Extents: []FileExtent{{FileOff: 0, ImageOff: off, Len: al}}})
		off += al
		if i%16 == 15 || i == nFiles-1 { // an inode table block
			if err := m.writeAt(ctx, rfText(r, 4096), 8<<20+int64(i/16)*4096); err != nil {
				t.Fatal(err)
			}
		}
		if i%64 == 63 || i == nFiles-1 { // a directory block, the bitmap
			if err := m.writeAt(ctx, rfText(r, 4096), 12<<20+int64(i/64)*4096); err != nil {
				t.Fatal(err)
			}
			if err := m.writeAt(ctx, rfText(r, 4096), 4<<20); err != nil {
				t.Fatal(err)
			}
		}
		if i%200 == 199 || i == nFiles-1 { // the journal
			if err := m.writeAt(ctx, rfText(r, 128<<10), 16<<20+jrn%(32<<20)); err != nil {
				t.Fatal(err)
			}
			jrn += 128 << 10
		}
	}
	return files
}

func TestRootFormatSaveBench(t *testing.T) {
	if os.Getenv("PT_ROOTFMT_BENCH") == "" {
		t.Skip("set PT_ROOTFMT_BENCH=1 and the PT_S3_* keys")
	}
	cfg := pts3.FromEnv()
	if !cfg.Enabled() {
		t.Fatal("PT_S3_* not set")
	}
	var counts []int
	for _, s := range strings.Split(envStr("PT_ROOTFMT_FILES", "40,2000,20000"), ",") {
		var n int
		if _, err := fmt.Sscan(strings.TrimSpace(s), &n); err != nil {
			t.Fatal(err)
		}
		counts = append(counts, n)
	}
	runs := int(benchEnvInt("PT_ROOTFMT_RUNS", 3))
	rtt := time.Duration(benchEnvInt("PT_ROOTFMT_RTT_MS", 14)) * time.Millisecond
	var tag [4]byte
	_, _ = rand.Read(tag[:])
	root := "vrf-" + hex.EncodeToString(tag[:])
	if p := os.Getenv("PT_S3_PREFIX"); p != "" {
		root = p + "/" + root
	}
	client, err := pts3.New(cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { removePrefix(t, client, root+"/") })
	arms := []rfArm{{"f1 sync", 1, false}, {"f2 sync", 2, false}, {"f1 fast ack", 1, true}, {"f2 fast ack", 2, true}}
	const size = int64(1 << 30)
	ctx := context.Background()

	one := func(arm rfArm, n, rep int) rfRun {
		prefix := fmt.Sprintf("%s/%s-%d-%d", root, strings.ReplaceAll(arm.name, " ", "_"), n, rep)
		st := volimg.NewS3Store(volimg.S3Config{Client: client.Mc(), Bucket: client.Bucket(), Root: prefix + "/vol", Parallelism: 64, BlockCache: -1})
		objs := &memObjects{m: map[string][]byte{}}
		dd := filepath.Join(os.TempDir(), "vrf-"+hex.EncodeToString(tag[:])+fmt.Sprintf("-%d-%d-%s", n, rep, strings.ReplaceAll(arm.name, " ", "_")))
		t.Cleanup(func() { os.RemoveAll(dd) })
		d := benchDaemon(t, dd, st, objs)
		idx := &rfIndex{}
		d.cfg.Index = idx
		if arm.format >= FormatChunked {
			d.cfg.Chunks = rfChunker{st: st, cat: rfCatalog{rtt: rtt}}
		}
		cp := &rttCP{idxCP: &idxCP{fastCP: newFastCP(), indexed: map[string]IndexReport{}}, rtt: rtt}
		d.cfg.CP = cp
		if arm.fastAck {
			l2 := &memL2{m: map[string][]byte{}}
			d.cfg.L2 = l2
			d.l2 = newL2Tier(d.ctx, l2)
			go d.flushedLoop()
			go d.fastAckLoop()
		}
		m := benchMount(t, d, size, EmptyImage(size), CommitRef{})
		m.st.MountPath = "/"
		m.st.Policy.Format = 0
		if arm.format >= FormatChunked {
			m.st.Policy.Format = arm.format
		}
		m.st.Policy.L2, m.st.Policy.FastAck = arm.fastAck, arm.fastAck
		r := mrand.New(mrand.NewPCG(uint64(n*100+rep), 77))
		files := rfWorkload(t, m, r, n)
		idx.mu.Lock()
		idx.files = files
		idx.mu.Unlock()
		e := takeEpoch(t, m)
		t0 := time.Now()
		res, err := m.commitEpoch(d.lane(ctx, "c/"+m.key()), e)
		ack := time.Since(t0)
		if err != nil {
			t.Fatalf("%s n=%d: commit: %v", arm.name, n, err)
		}
		settle := ack
		if arm.fastAck {
			req := cp.reqs[len(cp.reqs)-1]
			want := len(req.PendingBlocks) // distinct shas
			for {
				cp.mu.Lock()
				seen := map[string]bool{}
				for _, sha := range cp.blocks[res.CommitID] {
					seen[sha] = true
				}
				got := len(seen)
				cp.mu.Unlock()
				if got >= want {
					break
				}
				if time.Since(t0) > 10*time.Minute {
					t.Fatalf("%s n=%d: %d of %d pending blocks never flushed", arm.name, n, got, want)
				}
				time.Sleep(5 * time.Millisecond)
			}
			settle = time.Since(t0)
		}
		out := rfRun{ack: ack, settle: settle, blocks: cp.reqs[len(cp.reqs)-1].Stats.DirtyBlocks}
		// A boot or a resume on another host: a daemon with no cache and no
		// recipe cache opens the commit and reads what it wrote.
		img := m.ls.Load().base.Clone()
		ref := *res.Ref
		rst := volimg.NewS3Store(volimg.S3Config{Client: client.Mc(), Bucket: client.Bucket(), Root: prefix + "/vol", Parallelism: 64, BlockCache: -1})
		rd := benchDaemon(t, dd+"-r", rst, objs)
		rm := benchMount(t, rd, size, img, ref)
		rm.st.MountPath = "/"
		if arm.format >= FormatChunked {
			rm.st.Policy.Format = arm.format
		}
		var written []int64
		for blk, sha := range img.Range(0, img.NBlocks()) {
			if !sha.IsZero() {
				written = append(written, int64(blk))
			}
		}
		sort.Slice(written, func(i, j int) bool { return written[i] < written[j] })
		var rdWG sync.WaitGroup
		var nextW atomic.Int64
		t1 := time.Now()
		for w := 0; w < 4; w++ {
			rdWG.Add(1)
			go func() {
				defer rdWG.Done()
				buf := make([]byte, BlockSize)
				for {
					i := int(nextW.Add(1)) - 1
					if i >= len(written) {
						return
					}
					if err := rm.readAt(ctx, buf, written[i]*BlockSize); err != nil {
						t.Errorf("%s n=%d rep=%d: read block %d: %v", arm.name, n, rep, written[i], err)
						return
					}
					if sum(buf) != img.At(written[i]) {
						t.Errorf("block %d reads back wrong", written[i])
						return
					}
				}
			}()
		}
		rdWG.Wait()
		out.read = time.Since(t1)
		rd.cancel()
		rm.baseWG.Wait()
		os.RemoveAll(dd + "-r")
		for o := range client.Mc().ListObjects(ctx, client.Bucket(), minio.ListObjectsOptions{Prefix: prefix + "/", Recursive: true}) {
			if o.Err == nil {
				out.stored += o.Size
			}
		}
		d.cancel()
		m.baseWG.Wait()
		os.RemoveAll(dd)
		return out
	}

	type key struct {
		arm string
		n   int
	}
	got := map[key][]rfRun{}
	// A warm-up of each arm (connections, pools), not counted.
	for _, arm := range arms {
		one(arm, 40, 99)
	}
	for _, n := range counts {
		for rep := 0; rep < runs; rep++ {
			for i := range arms {
				arm := arms[(i+rep)%len(arms)]
				got[key{arm.name, n}] = append(got[key{arm.name, n}], one(arm, n, rep))
			}
		}
	}
	med := func(ds []time.Duration) (time.Duration, time.Duration, time.Duration) {
		sort.Slice(ds, func(i, j int) bool { return ds[i] < ds[j] })
		return ds[0], ds[len(ds)/2], ds[len(ds)-1]
	}
	for _, n := range counts {
		for _, arm := range arms {
			rs := got[key{arm.name, n}]
			var acks, settles, reads []time.Duration
			var stored int64
			for _, r := range rs {
				acks, settles, reads = append(acks, r.ack), append(settles, r.settle), append(reads, r.read)
				stored += r.stored
			}
			a0, a1, a2 := med(acks)
			_, s1, s2 := med(settles)
			_, r1, _ := med(reads)
			t.Logf("files=%-6d %-12s ack min/median/max %7s %7s %7s | settled median/max %7s %7s | cold read of the %d blocks %7s | stored in S3 %6.1f MiB",
				n, arm.name, a0.Round(time.Millisecond), a1.Round(time.Millisecond), a2.Round(time.Millisecond),
				s1.Round(time.Millisecond), s2.Round(time.Millisecond), rs[0].blocks, r1.Round(time.Millisecond), float64(stored)/float64(len(rs))/(1<<20))
		}
	}
}

func envStr(k, d string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return d
}

// A root disk's cold read of its template seed's blocks, which live whole
// under _platform: with the seed hint (volimg.WithSeed) the store asks for the
// org's recipe and then the seed block; without it a format 2 read also asks
// for the recipe's trash copy and the org's whole block and its trash copy
// first. PT_ROOTFMT_SEED_BLOCKS (256) blocks, read PT_ROOTFMT_SEED_PAR (8) at
// a time, three times each way, each time through a store with no cache.
func TestRootSeedReadBench(t *testing.T) {
	if os.Getenv("PT_ROOTFMT_BENCH") == "" {
		t.Skip("set PT_ROOTFMT_BENCH=1 and the PT_S3_* keys")
	}
	cfg := pts3.FromEnv()
	if !cfg.Enabled() {
		t.Fatal("PT_S3_* not set")
	}
	var tag [4]byte
	_, _ = rand.Read(tag[:])
	root := "vrs-" + hex.EncodeToString(tag[:])
	if p := os.Getenv("PT_S3_PREFIX"); p != "" {
		root = p + "/" + root
	}
	client, err := pts3.New(cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { removePrefix(t, client, root+"/") })
	n := int(benchEnvInt("PT_ROOTFMT_SEED_BLOCKS", 256))
	par := int(benchEnvInt("PT_ROOTFMT_SEED_PAR", 8))
	newStore := func() *volimg.S3Store {
		return volimg.NewS3Store(volimg.S3Config{Client: client.Mc(), Bucket: client.Bucket(), Root: root + "/vol", Parallelism: 64, BlockCache: -1})
	}
	ctx := context.Background()
	r := mrand.New(mrand.NewPCG(3, 4))
	shas := make([]string, n)
	seed := newStore()
	for i := range shas {
		sha, _, err := seed.Put(ctx, volimg.PlatformOrg, rfText(r, volimg.BlockSize))
		if err != nil {
			t.Fatal(err)
		}
		shas[i] = sha
	}
	const org = "org_seedread"
	read := func(rc context.Context) time.Duration {
		st := newStore()
		var wg sync.WaitGroup
		var mu sync.Mutex
		i := 0
		t0 := time.Now()
		for w := 0; w < par; w++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				for {
					mu.Lock()
					k := i
					i++
					mu.Unlock()
					if k >= n {
						return
					}
					if _, err := st.Get(rc, org, shas[k]); err != nil {
						t.Errorf("block %d: %v", k, err)
						return
					}
				}
			}()
		}
		wg.Wait()
		return time.Since(t0)
	}
	plain := volimg.WithFormat(ctx, volimg.FormatChunked)
	hinted := volimg.WithSeed(plain)
	var a, b []time.Duration
	for i := 0; i < 3; i++ {
		a = append(a, read(plain))
		b = append(b, read(hinted))
	}
	sort.Slice(a, func(i, j int) bool { return a[i] < a[j] })
	sort.Slice(b, func(i, j int) bool { return b[i] < b[j] })
	t.Logf("%d seed blocks, %d at a time: without the seed hint median %s (%.1f ms a block), with it %s (%.1f ms a block)",
		n, par, a[1].Round(time.Millisecond), float64(a[1].Milliseconds())*float64(par)/float64(n),
		b[1].Round(time.Millisecond), float64(b[1].Milliseconds())*float64(par)/float64(n))
}
