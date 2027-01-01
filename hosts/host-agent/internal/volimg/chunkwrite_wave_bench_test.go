package volimg

import (
	"context"
	"math/rand/v2"
	"os"
	"sort"
	"strconv"
	"testing"
	"time"
)

// A format 2 commit of many small files against the control plane's claim
// round trip and the store's request latency, simulated: the commit's time
// is the claims, the pack claims and the PUTs, not the planning. Takes real
// time, so it runs only with PT_COMMITWAVE_BENCH=1; PT_COMMITWAVE_RUNS (3)
// repeats each case, and the minimum, median and maximum are logged.

// waveCatalog answers claims after delay (the rig's ~340 ms round trip).
type waveCatalog struct {
	*memCatalog
	delay time.Duration
}

func (c *waveCatalog) Claim(ctx context.Context, org, vol, upload string, chunks []CatalogChunk, gone []SHA) ([]CatalogEntry, error) {
	time.Sleep(c.delay)
	return c.memCatalog.Claim(ctx, org, vol, upload, chunks, gone)
}

func (c *waveCatalog) Stored(ctx context.Context, org, vol, upload string, refs []ChunkRef) error {
	time.Sleep(c.delay / 2)
	return c.memCatalog.Stored(ctx, org, vol, upload, refs)
}

// waveStore adds a HEAD's latency to ClaimPack and an S3 PUT's to PutPack.
type waveStore struct {
	*MemStore
	head, put time.Duration
}

func (s *waveStore) ClaimPack(ctx context.Context, org string, sha SHA) error {
	time.Sleep(s.head)
	return s.MemStore.ClaimPack(ctx, org, sha)
}

func (s *waveStore) PutPack(ctx context.Context, org string, sha SHA, body []byte) error {
	time.Sleep(s.put)
	return s.MemStore.PutPack(ctx, org, sha, body)
}

type waveImg struct {
	img    []byte
	files  []FileExtents
	blocks []int64
	shas   map[int64]SHA
}

func newWaveImg(nfiles int, avg int, seed uint64) *waveImg {
	r := rand.New(rand.NewPCG(seed, 1))
	sizes := make([]int, nfiles)
	total := 0
	for i := range sizes {
		sizes[i] = 200 + r.IntN(2*avg-200)
		total += (sizes[i] + 4095) &^ 4095
	}
	nb := (total + BlockSize - 1) / BlockSize
	b := &waveImg{img: make([]byte, nb*BlockSize), shas: map[int64]SHA{}}
	data := textData(seed, 1<<20)
	off := 0
	for i, sz := range sizes {
		// compressible, unique per file
		for j := 0; j < sz; j++ {
			b.img[off+j] = data[(j*7+i*131)%len(data)] ^ byte(i>>3) ^ byte(j>>9)
		}
		b.files = append(b.files, FileExtents{Ino: uint64(100 + i), Extents: []Extent{{ImageOff: uint64(off), Len: uint64(sz)}}})
		off += (sz + 4095) &^ 4095
	}
	for k := int64(0); k < int64(nb); k++ {
		b.blocks = append(b.blocks, k)
		b.shas[k] = Sum(b.img[k*BlockSize : (k+1)*BlockSize])
	}
	return b
}

func (b *waveImg) write(upload string, st ChunkWriteStore, cat ChunkCatalog) (ChunkedResult, time.Duration, error) {
	t0 := time.Now()
	w := ChunkedWrite{Org: "org", VolumeID: "vol", Upload: upload, Store: st, Catalog: cat, Shas: b.shas, Parallel: 8,
		Plan: ChunkPlanIn{Blocks: b.blocks, Files: b.files,
			Read:  func(off int64, p []byte) error { copy(p, b.img[off:]); return nil },
			Dirty: func(int64) bool { return true }}}
	res, err := WriteChunked(context.Background(), w)
	return res, time.Since(t0), err
}

func spread(d []time.Duration) string {
	sort.Slice(d, func(i, j int) bool { return d[i] < d[j] })
	r := func(x time.Duration) time.Duration { return x.Round(10 * time.Millisecond) }
	return r(d[0]).String() + " / " + r(d[len(d)/2]).String() + " / " + r(d[len(d)-1]).String()
}

func TestBenchCommitWave(t *testing.T) {
	if os.Getenv("PT_COMMITWAVE_BENCH") == "" {
		t.Skip("PT_COMMITWAVE_BENCH unset")
	}
	runs := 3
	if n, err := strconv.Atoi(os.Getenv("PT_COMMITWAVE_RUNS")); err == nil && n > 0 {
		runs = n
	}
	for _, sh := range []struct {
		name       string
		files, avg int
	}{{"303MiB-23k-files", 23000, 11600}, {"6MiB-500-files", 500, 12000}} {
		b := newWaveImg(sh.files, sh.avg, 5)
		var fresh, dedup []time.Duration
		var fr, dd ChunkedResult
		for i := 0; i < runs; i++ {
			cat := &waveCatalog{memCatalog: newMemCatalog(), delay: 340 * time.Millisecond}
			st := &waveStore{MemStore: NewMemStore(), head: 15 * time.Millisecond, put: 120 * time.Millisecond}
			res, d, err := b.write("vc_fresh_"+sh.name, st, cat)
			if err != nil {
				t.Fatal(err)
			}
			fresh, fr = append(fresh, d), res
			// A second volume of the same data: every chunk is stored in the catalog.
			res, d, err = b.write("vc_dedup_"+sh.name, st, cat)
			if err != nil {
				t.Fatal(err)
			}
			dedup, dd = append(dedup, d), res
		}
		t.Logf("%s (%d MiB, %d blocks): fresh min/median/max over %d runs %s (new %d chunks, %d packs); dedup-heavy second volume %s (dedup %d chunks)",
			sh.name, len(b.img)>>20, len(b.blocks), runs, spread(fresh), fr.NewChunks, fr.Packs, spread(dedup), dd.DedupChunks)
	}
}
