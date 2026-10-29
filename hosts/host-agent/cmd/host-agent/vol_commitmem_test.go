package main

// A memory study of one large format 2 commit, the shape that OOM-killed
// the volume daemon on a 30 GiB host: a tree that gains millions of small
// files in one commit. It runs the daemon's own index builder (volIndexer)
// and chunk writer (volChunker) over a real ext4 image, logs the peak heap
// and RSS of each stage and writes heap profiles into the directory.
//
//	PT_VOLFS_TEST_HELPER=pt-volfs PT_COMMIT_MEM_DIR=/data/study PT_COMMIT_MEM_FILES=1000000 \
//	  go test -run '^TestCommitMemoryStudy$' -v -timeout 2h ./cmd/host-agent
//
// The image (PT_COMMIT_MEM_GIB, sparse) and its base copy are built once and
// reused; PT_COMMIT_MEM_REBUILD=1 builds them again.

import (
	"bytes"
	"context"
	"crypto/sha256"
	"fmt"
	"io"
	"math/rand/v2"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"runtime/debug"
	"runtime/pprof"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

func cmEnvInt(k string, d int) int {
	if v, err := strconv.Atoi(os.Getenv(k)); err == nil {
		return v
	}
	return d
}

type cmFile struct{ f *os.File }

func (x cmFile) ReadAt(p []byte, off int64) (int, error)  { return x.f.ReadAt(p, off) }
func (x cmFile) WriteAt(p []byte, off int64) (int, error) { return x.f.WriteAt(p, off) }
func (x cmFile) Size() int64 {
	st, err := x.f.Stat()
	if err != nil {
		return 0
	}
	return st.Size()
}

// cmView is the frozen image as vold hands it to the index and the writer.
type cmView struct{ f *os.File }

func (v cmView) ReadAt(_ context.Context, p []byte, off int64) error {
	_, err := v.f.ReadAt(p, off)
	if err == io.EOF {
		err = nil
	}
	return err
}
func (v cmView) Size() int64 { st, _ := v.f.Stat(); return st.Size() }

// cmStore keeps index pages and (while keepRecipes) recipes, and drops
// pack bodies: what S3 holds is not vold's memory.
type cmStore struct {
	*volimg.MemStore
	keepRecipes atomic.Bool
	packs       atomic.Int64
	packBytes   atomic.Int64
	recipes     atomic.Int64
}

func (s *cmStore) PutPack(_ context.Context, _ string, _ volimg.SHA, body []byte) error {
	s.packs.Add(1)
	s.packBytes.Add(int64(len(body)))
	return nil
}

func (s *cmStore) PutRecipe(ctx context.Context, org, sha string, rec *volimg.Recipe) error {
	s.recipes.Add(1)
	if s.keepRecipes.Load() {
		return s.MemStore.PutRecipe(ctx, org, sha, rec)
	}
	return nil
}

// cmSampler tracks the peak heap and RSS, and writes a heap profile at
// each new peak (10% past the last one written).
type cmSampler struct {
	dir                string
	stop, done         chan struct{}
	mu                 sync.Mutex
	phase              string
	peakInuse, peakSys uint64
	peakRSS            int64
	dumped             uint64
}

func cmRSS() (rss, hwm int64) {
	b, _ := os.ReadFile("/proc/self/status")
	for _, l := range strings.Split(string(b), "\n") {
		f := strings.Fields(l)
		if len(f) < 2 {
			continue
		}
		n, _ := strconv.ParseInt(f[1], 10, 64)
		switch f[0] {
		case "VmRSS:":
			rss = n << 10
		case "VmHWM:":
			hwm = n << 10
		}
	}
	return
}

func newCMSampler(dir string) *cmSampler {
	s := &cmSampler{dir: dir, stop: make(chan struct{}), done: make(chan struct{})}
	go func() {
		defer close(s.done)
		t := time.NewTicker(250 * time.Millisecond)
		defer t.Stop()
		for {
			select {
			case <-s.stop:
				return
			case <-t.C:
			}
			var ms runtime.MemStats
			runtime.ReadMemStats(&ms)
			rss, _ := cmRSS()
			s.mu.Lock()
			s.peakInuse = max(s.peakInuse, ms.HeapInuse)
			s.peakSys = max(s.peakSys, ms.HeapSys)
			s.peakRSS = max(s.peakRSS, rss)
			dump := ms.HeapInuse > s.dumped+s.dumped/10 && ms.HeapInuse > 256<<20
			phase := s.phase
			if dump {
				s.dumped = ms.HeapInuse
			}
			s.mu.Unlock()
			if dump {
				s.write(fmt.Sprintf("heap-peak-%s.pb.gz", phase))
			}
		}
	}()
	return s
}

func (s *cmSampler) write(name string) {
	f, err := os.Create(filepath.Join(s.dir, name))
	if err != nil {
		return
	}
	_ = pprof.Lookup("heap").WriteTo(f, 0)
	f.Close()
}

// mark ends a phase: the peaks since the last mark, and the live heap now.
func (s *cmSampler) mark(t *testing.T, phase, next string) {
	var ms runtime.MemStats
	runtime.ReadMemStats(&ms)
	rss, hwm := cmRSS()
	s.mu.Lock()
	pi, ps, pr := s.peakInuse, s.peakSys, s.peakRSS
	s.peakInuse, s.peakSys, s.peakRSS = ms.HeapInuse, ms.HeapSys, rss
	s.phase = next
	s.dumped = 0
	s.mu.Unlock()
	runtime.GC()
	var live runtime.MemStats
	runtime.ReadMemStats(&live)
	t.Logf("phase=%s peakHeapInuse=%dMiB peakHeapSys=%dMiB peakRSS=%dMiB hwm=%dMiB liveAfterGC=%dMiB",
		phase, pi>>20, ps>>20, pr>>20, hwm>>20, live.HeapAlloc>>20)
	s.write(fmt.Sprintf("heap-end-%s.pb.gz", phase))
}

// cmPath is a pnpm-style path (about 135 bytes, the mean measured on such
// trees) for file i of a tree tag.
func cmDirs(tag string, i int) []string {
	pkg := i / 400
	sub := (i / 100) % 4
	p1 := "node_modules"
	p2 := p1 + "/.pnpm"
	p3 := fmt.Sprintf("%s/@scope-%s+package-name-%05d@1.0.%d_peer@2.3.4", p2, tag, pkg, pkg%7)
	p4 := p3 + "/node_modules"
	p5 := p4 + "/@scope-" + tag
	p6 := fmt.Sprintf("%s/package-name-%05d", p5, pkg)
	p7 := p6 + "/dist"
	p8 := p7 + "/esm"
	p9 := fmt.Sprintf("%s/sub%02d", p8, sub)
	return []string{p1, p2, p3, p4, p5, p6, p7, p8, p9}
}

// cmPopulate creates n files of 1..8 KiB of random bytes under tag.
func cmPopulate(t *testing.T, helper string, f *os.File, tag string, n int, seed uint64) {
	ctx := context.Background()
	fs, err := volimg.StartVolfs(ctx, volimg.VolfsOptions{Helper: helper, RW: true}, cmFile{f})
	if err != nil {
		t.Fatal(err)
	}
	made := map[string]bool{}
	r := rand.New(rand.NewPCG(seed, seed^0x9e3779b97f4a7c15))
	buf := make([]byte, 8<<10)
	ts := time.Now().UnixNano()
	t0 := time.Now()
	for i := 0; i < n; i++ {
		ds := cmDirs(tag, i)
		for _, d := range ds {
			if !made[d] {
				if _, err := fs.Mkdir(d, volimg.Attrs{Mode: 0o755, MtimeNs: ts, CtimeNs: ts}); err != nil && !strings.Contains(err.Error(), "exist") {
					t.Fatalf("mkdir %s: %v", d, err)
				}
				made[d] = true
			}
		}
		size := 1024 + r.IntN(7*1024)
		p := fmt.Sprintf("%s/file-%07d.js", ds[len(ds)-1], i)
		nb := uint64((size + 4095) / 4096)
		e, err := fs.Create(p, volimg.Attrs{Mode: 0o644, MtimeNs: ts, CtimeNs: ts}, uint64(size), []volimg.AllocRun{{LBlk: 0, NBlk: nb, Phase: volimg.NoPhase}})
		if err != nil {
			t.Fatalf("create %s: %v", p, err)
		}
		for j := 0; j+8 <= len(buf); j += 8 {
			v := r.Uint64()
			for k := 0; k < 8; k++ {
				buf[j+k] = byte(v >> (8 * k))
			}
		}
		left := size
		for _, x := range e.Extents {
			n := min(int(x.Len), left)
			if n <= 0 {
				break
			}
			w := make([]byte, (n+4095)/4096*4096)
			copy(w, buf[int(x.FileOff):int(x.FileOff)+n])
			if _, err := f.WriteAt(w, int64(x.ImageOff)); err != nil {
				t.Fatal(err)
			}
			left -= n
		}
		if i%200000 == 0 && i > 0 {
			t.Logf("populate %s: %d files in %s", tag, i, time.Since(t0).Round(time.Second))
		}
	}
	if err := fs.Close(); err != nil {
		t.Fatal(err)
	}
	t.Logf("populate %s: %d files in %s", tag, n, time.Since(t0).Round(time.Second))
}

// cmDiff compares two images unit by unit over their data regions.
func cmDiff(t *testing.T, a, b string, units int64) (dirty []bool, ext []vold.Extent) {
	fa, err := os.Open(a)
	if err != nil {
		t.Fatal(err)
	}
	defer fa.Close()
	fb, err := os.Open(b)
	if err != nil {
		t.Fatal(err)
	}
	defer fb.Close()
	dirty = make([]bool, units)
	ba := make([]byte, 1<<20)
	bb := make([]byte, 1<<20)
	zero := make([]byte, 4096)
	for off := int64(0); off < units*4096; off += 1 << 20 {
		na, _ := fa.ReadAt(ba, off)
		nb, _ := fb.ReadAt(bb, off)
		for i := 0; i < len(ba); i += 4096 {
			pa, pb := zero, zero
			if i < na {
				pa = ba[i : i+4096]
			}
			if i < nb {
				pb = bb[i : i+4096]
			}
			if !bytes.Equal(pa, pb) {
				u := (off + int64(i)) / 4096
				dirty[u] = true
				if l := len(ext); l > 0 && ext[l-1].Off+ext[l-1].Len == u*4096 {
					ext[l-1].Len += 4096
				} else {
					ext = append(ext, vold.Extent{Off: u * 4096, Len: 4096})
				}
			}
		}
	}
	return
}

func cmBlockShas(t *testing.T, path string, blocks []int64) map[int64]vold.Sha {
	f, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	out := make(map[int64]vold.Sha, len(blocks))
	buf := make([]byte, 1<<20)
	zero := make([]byte, 1<<20)
	for _, blk := range blocks {
		n, _ := f.ReadAt(buf, blk<<20)
		clear(buf[n:])
		if bytes.Equal(buf, zero) {
			continue
		}
		out[blk] = vold.Sha(sha256.Sum256(buf))
	}
	return out
}

func TestCommitMemoryStudy(t *testing.T) {
	if os.Getenv("PT_COMMIT_MEM_DIR") == "" {
		t.Skip("PT_COMMIT_MEM_DIR is not set")
	}
	helper := os.Getenv("PT_VOLFS_TEST_HELPER")
	dir := os.Getenv("PT_COMMIT_MEM_DIR")
	if helper == "" || dir == "" {
		t.Fatal("PT_VOLFS_TEST_HELPER is not set")
	}
	nBase := cmEnvInt("PT_COMMIT_MEM_BASE", 100_000)
	nNew := cmEnvInt("PT_COMMIT_MEM_FILES", 1_000_000)
	gib := int64(cmEnvInt("PT_COMMIT_MEM_GIB", 100))
	mapGiB := int64(cmEnvInt("PT_COMMIT_MEM_MAP_GIB", 500))
	ctx := context.Background()
	const org, vol = "org_vv", "vol_vv"
	c1, c2 := "vc_01J00000000000000000000001", "vc_01J00000000000000000000002"
	img := filepath.Join(dir, "img")
	baseImg := filepath.Join(dir, "img.base")
	size := gib << 30
	units := size / 4096

	if _, err := os.Stat(baseImg); err != nil || os.Getenv("PT_COMMIT_MEM_REBUILD") != "" {
		if out, err := exec.Command(helper, "mkfs", "--size", fmt.Sprint(size), "--out", img).CombinedOutput(); err != nil {
			t.Fatalf("mkfs: %v %s", err, out)
		}
		f, err := os.OpenFile(img, os.O_RDWR, 0)
		if err != nil {
			t.Fatal(err)
		}
		cmPopulate(t, helper, f, "base", nBase, 1)
		f.Close()
		if out, err := exec.Command("cp", "--sparse=always", img, baseImg).CombinedOutput(); err != nil {
			t.Fatalf("cp: %v %s", err, out)
		}
		f, err = os.OpenFile(img, os.O_RDWR, 0)
		if err != nil {
			t.Fatal(err)
		}
		cmPopulate(t, helper, f, "new", nNew, 2)
		f.Close()
	}

	st := &cmStore{MemStore: volimg.NewMemStore()}
	x := volIndexer{st: st}
	ch := volChunker{st: st}

	// Commit 1: the base tree, full index, every block chunked (its recipes
	// kept: commit 2 inherits from them).
	fb, err := os.Open(baseImg)
	if err != nil {
		t.Fatal(err)
	}
	var allBlocks []int64
	for b := int64(0); b < size>>20; b++ {
		allBlocks = append(allBlocks, b)
	}
	baseShas := cmBlockShas(t, baseImg, allBlocks)
	r1, err := x.Build(ctx, vold.IndexReq{Org: org, VolumeID: vol, CommitID: c1, Image: cmView{fb}, Helper: helper, Files: true})
	if err != nil {
		t.Fatal(err)
	}
	ref1 := vold.CommitRef{CommitID: c1, IndexSha: fmt.Sprintf("%x", sha256.Sum256(r1.Root)), SizeBytes: size}
	st.keepRecipes.Store(true)
	if _, err := ch.WriteChunked(ctx, vold.ChunkedReq{Org: org, VolumeID: vol, CommitID: c1, Image: cmView{fb}, Dirty: func(int64) bool { return true },
		Blocks: baseShas, Base: map[int64]vold.Sha{}, Files: r1.Files}); err != nil {
		t.Fatal(err)
	}
	st.keepRecipes.Store(false)
	fb.Close()
	t.Logf("base: files=%d blocks=%d recipes=%d", r1.FileCount, len(baseShas), st.recipes.Load())

	// Commit 2's dirty set, as vold's bitmap would hold it.
	dirtyU, ext := cmDiff(t, baseImg, img, units)
	blkSet := map[int64]bool{}
	for _, e := range ext {
		for b := e.Off >> 20; b <= (e.Off+e.Len-1)>>20; b++ {
			blkSet[b] = true
		}
	}
	dirtyBlocks := make([]int64, 0, len(blkSet))
	for b := range blkSet {
		dirtyBlocks = append(dirtyBlocks, b)
	}
	sort.Slice(dirtyBlocks, func(i, j int) bool { return dirtyBlocks[i] < dirtyBlocks[j] })
	t.Logf("commit 2: dirty units=%d extents=%d blocks=%d", func() (n int) {
		for _, d := range dirtyU {
			if d {
				n++
			}
		}
		return
	}(), len(ext), len(dirtyBlocks))
	runtime.GC()
	debug.FreeOSMemory()

	fi, err := os.Open(img)
	if err != nil {
		t.Fatal(err)
	}
	defer fi.Close()
	s := newCMSampler(dir)
	defer func() { close(s.stop); <-s.done }()
	s.mark(t, "before", "compose")

	// compose: the commit's copy of the base map (a mapGiB volume) and the
	// dirty blocks' shas.
	baseMap := make([]vold.Sha, mapGiB<<10)
	newMap := make([]vold.Sha, len(baseMap))
	copy(newMap, baseMap)
	newShas := cmBlockShas(t, img, dirtyBlocks)
	blocks := map[int64]vold.Sha{}
	bases := map[int64]vold.Sha{}
	for _, b := range dirtyBlocks {
		if sha, ok := newShas[b]; ok && sha != baseShas[b] {
			blocks[b] = sha
			bases[b] = baseShas[b]
			newMap[b] = sha
		}
	}
	s.mark(t, "compose", "index")

	t0 := time.Now()
	idx, err := x.Build(ctx, vold.IndexReq{Org: org, VolumeID: vol, CommitID: c2, Base: ref1, Image: cmView{fi}, Dirty: ext, Helper: helper,
		NoUpload: true, DriveLog: true, Files: true})
	if err != nil {
		t.Fatal(err)
	}
	var pageBytes int
	for _, p := range idx.Pages {
		pageBytes += len(p)
	}
	tIndex := time.Since(t0)
	t.Logf("index: %s changed=%d files=%d pages=%d (%d MiB) logChanges=%d fileCount=%d", tIndex.Round(time.Millisecond),
		idx.ChangedPaths, len(idx.Files), len(idx.Pages), pageBytes>>20, len(idx.LogChanges), idx.FileCount)
	s.mark(t, "index", "chunks")

	// As commitEpoch does since the fix: the pages go to their upload,
	// which drops each once stored, and the writer takes the files over.
	// PT_COMMIT_MEM_KEEP=1 holds both through the chunk write, as before it.
	files := idx.Files
	if os.Getenv("PT_COMMIT_MEM_KEEP") == "" {
		idx.Pages, idx.Files = nil, nil
	}
	t1 := time.Now()
	res, err := ch.WriteChunked(ctx, vold.ChunkedReq{Org: org, VolumeID: vol, CommitID: c2, Image: cmView{fi},
		Dirty:  func(u int64) bool { return u < int64(len(dirtyU)) && dirtyU[u] },
		Blocks: blocks, Base: bases, Files: files})
	if err != nil {
		t.Fatal(err)
	}
	// The epoch remembers what it stored, for a retry (vold epochChunksMax).
	known := make(map[vold.Sha]vold.ChunkRef, min(len(res.Stored), 1<<20))
	for _, r := range res.Stored {
		if len(known) >= 1<<20 {
			break
		}
		known[r.Sha] = r
	}
	t.Logf("chunks: %s recipes=%d packs=%d new=%d dedup=%d newBytes=%dMiB stored=%d packBytes=%dMiB",
		time.Since(t1).Round(time.Millisecond), res.Recipes, res.Packs, res.NewChunks, res.DedupChunks, res.NewBytes>>20, len(res.Stored), st.packBytes.Load()>>20)
	s.mark(t, "chunks", "end")
	runtime.KeepAlive(idx)
	runtime.KeepAlive(newMap)
	runtime.KeepAlive(known)
}
