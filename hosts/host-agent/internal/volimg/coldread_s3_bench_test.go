package volimg

import (
	"context"
	"crypto/sha256"
	"encoding/binary"
	"fmt"
	"math/rand"
	"os"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/minio/minio-go/v7"
	"github.com/minio/minio-go/v7/pkg/credentials"
)

// TestColdReadSweepS3 measures cold batched reads against a real bucket. It
// runs only with PT_COLDREAD_S3=1 and the PT_S3_* variables of a host, writes
// under a prefix of its own and removes it. PT_COLDREAD_MIB sets the volume
// size; the sweep prints MB/s per coalescing setting.
func TestColdReadSweepS3(t *testing.T) {
	if os.Getenv("PT_COLDREAD_S3") != "1" {
		t.Skip("PT_COLDREAD_S3 not set")
	}
	ep := strings.TrimPrefix(strings.TrimPrefix(os.Getenv("PT_S3_ENDPOINT"), "https://"), "http://")
	mc, err := minio.New(ep, &minio.Options{Creds: credentials.NewStaticV4(os.Getenv("PT_S3_ACCESS_KEY"), os.Getenv("PT_S3_SECRET_KEY"), ""),
		Region: os.Getenv("PT_S3_REGION"), Secure: true})
	if err != nil {
		t.Fatal(err)
	}
	bucket := os.Getenv("PT_S3_BUCKET")
	top := fmt.Sprintf("%s/coldread-bench-%d/", strings.Trim(os.Getenv("PT_S3_PREFIX"), "/"), time.Now().UnixNano())
	root := top + "vol"
	ctx := context.Background()
	defer func() {
		for o := range mc.ListObjects(ctx, bucket, minio.ListObjectsOptions{Prefix: top, Recursive: true}) {
			_ = mc.RemoveObject(ctx, bucket, o.Key, minio.RemoveObjectOptions{})
		}
	}()
	mib := 216
	if v := os.Getenv("PT_COLDREAD_MIB"); v != "" {
		fmt.Sscan(v, &mib)
	}
	gens := 4
	if v := os.Getenv("PT_COLDREAD_GENS"); v != "" {
		fmt.Sscan(v, &gens)
	}
	SetBatchMemory(2 << 30)
	wr := NewS3Store(S3Config{Client: mc, Bucket: bucket, Root: root, Parallelism: 64, BlockCache: -1})
	org := "b6"

	// gens generations of the same volume's chunks, each written in block
	// order into packs; the volume then takes each chunk from a generation
	// chosen per chunk, so a run of blocks touches a fraction of each
	// region's frames (what dedupe leaves behind). gens==1 is a volume whose
	// packs are read straight through.
	rng := rand.New(rand.NewSource(7))
	nblk := mib
	cuts := make([][]int, nblk)
	for b := range cuts {
		for left := BlockSize; left > 0; {
			n := min(left, 8<<10+rng.Intn(56<<10))
			cuts[b] = append(cuts[b], n)
			left -= n
		}
	}
	gen := make([][][]ChunkRef, gens)
	var mu sync.Mutex
	var wg sync.WaitGroup
	sem := make(chan struct{}, 16)
	for g := 0; g < gens; g++ {
		gen[g] = make([][]ChunkRef, nblk)
		for b := range gen[g] {
			gen[g][b] = make([]ChunkRef, len(cuts[b]))
		}
		pb := NewPackBuilder()
		var owners [][2]int
		flush := func() {
			body, sha, refs := pb.Finish()
			own := owners
			owners = nil
			pb = NewPackBuilder()
			sem <- struct{}{}
			wg.Add(1)
			go func() {
				defer func() { <-sem; wg.Done() }()
				if err := wr.PutPack(ctx, org, sha, body); err != nil {
					t.Error(err)
				}
				mu.Lock()
				for i, o := range own {
					gen[g][o[0]][o[1]] = refs[i]
				}
				mu.Unlock()
			}()
		}
		for b := 0; b < nblk; b++ {
			for j, n := range cuts[b] {
				raw := make([]byte, n)
				rng.Read(raw[:n/2]) // half random, half zero: compresses
				binary.LittleEndian.PutUint64(raw[n/2:], uint64(g*1e9+b*1e4+j))
				pb.Add(sha256.Sum256(raw), raw)
				owners = append(owners, [2]int{b, j})
				if pb.Len() >= PackTarget {
					flush()
				}
			}
		}
		if pb.Count() > 0 {
			flush()
		}
	}
	wg.Wait()
	if t.Failed() {
		return
	}
	shas := make([]string, nblk)
	for b := 0; b < nblk; b++ {
		rec := &Recipe{}
		off := uint32(0)
		for j, n := range cuts[b] {
			g := rng.Intn(gens)
			rec.Chunks = append(rec.Chunks, gen[g][b][j])
			rec.Spans = append(rec.Spans, RecipeSpan{Off: off, Len: uint32(n), Chunk: uint32(j), ChunkOff: 0})
			off += uint32(n)
		}
		buf := make([]byte, BlockSize)
		if err := rec.Assemble(ctx, buf, func(_ context.Context, rs []ChunkRef) ([][]byte, error) { return wr.ReadChunks(ctx, org, rs) }); err != nil {
			t.Fatal(err)
		}
		shas[b] = Sum(buf).String()
		if err := wr.PutRecipe(ctx, org, shas[b], rec); err != nil {
			t.Fatal(err)
		}
	}
	t.Logf("fixture: %d blocks, %d generations", nblk, gens)

	type cfg struct {
		gap, max uint64
		width    int
		batch    int
		slots    int
	}
	cfgs := []cfg{
		{64 << 10, 4 << 20, 8, 8, 128},
		{512 << 10, 12 << 20, 32, 8, 128},
		{512 << 10, 12 << 20, 32, 16, 64},
		{256 << 10, 8 << 20, 32, 16, 64},
		{1 << 20, 16 << 20, 32, 16, 64},
	}
	reps := 4
	rates := make([][]float64, len(cfgs))
	for rep := 0; rep < reps; rep++ {
		for ci, c := range cfgs {
			coalesceGap, coalesceMax, readWidth = c.gap, c.max, c.width
			st := NewS3Store(S3Config{Client: mc, Bucket: bucket, Root: root, Parallelism: 64, BlockCache: -1})
			for _, s := range shas { // recipes warm: this measures chunk reads
				if _, err := st.GetRecipe(ctx, org, s); err != nil {
					t.Fatal(err)
				}
			}
			var got int64
			var gmu sync.Mutex
			start := time.Now()
			var rw sync.WaitGroup
			slot := make(chan struct{}, c.slots)
			for i := 0; i < nblk; i += c.batch {
				grp := shas[i:min(i+c.batch, nblk)]
				slot <- struct{}{}
				rw.Add(1)
				go func() {
					defer func() { <-slot; rw.Done() }()
					st.GetBlocks(ctx, org, grp, func(_ int, raw []byte, err error) {
						if err != nil {
							t.Error(err)
							return
						}
						gmu.Lock()
						got += int64(len(raw))
						gmu.Unlock()
					})
				}()
			}
			rw.Wait()
			el := time.Since(start)
			rates[ci] = append(rates[ci], float64(got)/1e6/el.Seconds())
		}
	}
	for ci, c := range cfgs {
		r := append([]float64(nil), rates[ci]...)
		sort.Float64s(r)
		t.Logf("gap=%dK max=%dM width=%d batch=%d slots=%d: median %.0f MB/s, runs %.0f", c.gap>>10, c.max>>20, c.width, c.batch, c.slots, r[len(r)/2], rates[ci])
	}
}
