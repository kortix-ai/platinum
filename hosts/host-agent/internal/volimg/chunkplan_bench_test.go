package volimg

import (
	"encoding/binary"
	"flag"
	"math/rand/v2"
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

var planBenchMiB = flag.Int("planbench.mib", 256, "image size BenchmarkPlanChunks plans, in MiB")

// benchImage is a commit's worth of files over a fresh image: files of
// many sizes (1 KiB..128 MiB, log-uniform), metadata units between them,
// every unit dirty. Laid out in runs of up to 16 MiB, or, fragmented, in
// runs of 1-8 units scattered over the image (a file written in random
// order, or rewritten in place piece by piece).
type benchImage struct {
	img    []byte
	files  []FileExtents
	blocks []int64
}

func newBenchImage(mib int, seed uint64, frag bool) *benchImage {
	r := rand.New(rand.NewPCG(seed, seed^0x5bd1e995))
	b := &benchImage{img: make([]byte, mib<<20)}
	for i := 0; i+8 <= len(b.img); i += 8 {
		binary.LittleEndian.PutUint64(b.img[i:], r.Uint64())
	}
	type run struct {
		file   int // -1: metadata
		fu, n  int64
		placed int64
	}
	nunits := int64(len(b.img) / UnitSize)
	var runs []run
	for u := int64(0); u < nunits; {
		if r.IntN(4) == 0 {
			runs = append(runs, run{file: -1, n: 1})
			u++
			continue
		}
		size := int64(1<<10) << r.IntN(17) // 1 KiB .. 64 MiB
		size += r.Int64N(size)
		units := min((size+UnitSize-1)/UnitSize, nunits-u)
		fi := len(b.files)
		b.files = append(b.files, FileExtents{Ino: uint64(fi + 1)})
		for fu := int64(0); fu < units; {
			n := min(units-fu, 1+r.Int64N(4096))
			if frag {
				n = min(units-fu, 1+r.Int64N(8))
			}
			runs = append(runs, run{file: fi, fu: fu, n: n})
			fu += n
		}
		u += units
	}
	if frag {
		r.Shuffle(len(runs), func(i, j int) { runs[i], runs[j] = runs[j], runs[i] })
	}
	at := int64(0)
	for _, x := range runs {
		if x.file >= 0 {
			f := &b.files[x.file]
			f.Extents = append(f.Extents, Extent{FileOff: uint64(x.fu * UnitSize), ImageOff: uint64(at * UnitSize), Len: uint64(x.n * UnitSize)})
		}
		at += x.n
	}
	for blk := int64(0); blk < int64(len(b.img)/BlockSize); blk++ {
		b.blocks = append(b.blocks, blk)
	}
	return b
}

func (b *benchImage) in(read func(off int64, p []byte) error) ChunkPlanIn {
	var keep []byte
	return ChunkPlanIn{
		Blocks: b.blocks, Files: b.files, Read: read,
		Dirty: func(int64) bool { return true },
		// The writer keeps a copy of each new chunk.
		New: func(_ int, _ SHA, raw []byte) error { keep = append(keep[:0], raw...); return nil },
	}
}

// claimRTT is the catalog round trip the claim mode's New waits once per
// chunkBatchBytes, as the writer's flushBatch does.
const claimRTT = 30 * time.Millisecond

// go test -run '^$' -bench PlanChunks -planbench.mib 4096 ./internal/volimg
//
// mem reads the image from memory; cold from a file whose pages are
// dropped before each plan, as a commit reads an epoch overlay that left
// the page cache; claim is mem with a catalog round trip per batch in New.
func BenchmarkPlanChunks(b *testing.B) {
	for _, frag := range []bool{false, true} {
		img := newBenchImage(*planBenchMiB, 1, frag)
		name := "contig"
		if frag {
			name = "frag"
		}
		path := filepath.Join(b.TempDir(), "img")
		if err := os.WriteFile(path, img.img, 0o600); err != nil {
			b.Fatal(err)
		}
		f, err := os.Open(path)
		if err != nil {
			b.Fatal(err)
		}
		defer f.Close()
		for _, mode := range []string{"mem", "cold", "claim"} {
			b.Run(name+"/"+mode, func(b *testing.B) {
				read := func(off int64, p []byte) error { copy(p, img.img[off:]); return nil }
				if mode == "cold" {
					read = func(off int64, p []byte) error { _, err := f.ReadAt(p, off); return err }
				}
				b.SetBytes(int64(len(img.img)))
				for i := 0; i < b.N; i++ {
					if mode == "cold" {
						b.StopTimer()
						_ = unix.Fdatasync(int(f.Fd()))
						_ = unix.Fadvise(int(f.Fd()), 0, 0, unix.FADV_DONTNEED)
						b.StartTimer()
					}
					in := img.in(read)
					if mode == "claim" {
						var batch int
						in.New = func(_ int, _ SHA, raw []byte) error {
							if batch += len(raw); batch >= chunkBatchBytes {
								batch = 0
								time.Sleep(claimRTT)
							}
							return nil
						}
					}
					b.StopTimer()
					peak := heapPeak()
					b.StartTimer()
					plan, err := PlanChunks(in)
					if err != nil {
						b.Fatal(err)
					}
					b.ReportMetric(float64(peak())/(1<<20), "peak-heap-MiB")
					if i == 0 {
						b.Logf("%d MiB, %d files: %s", *planBenchMiB, len(img.files), plan.Stats)
					}
				}
			})
		}
	}
}

// heapPeak samples the heap until the returned func is called, which
// reports its peak above where it started.
func heapPeak() func() uint64 {
	var ms runtime.MemStats
	runtime.GC()
	runtime.ReadMemStats(&ms)
	base, peak := ms.HeapInuse, ms.HeapInuse
	stop, done := make(chan struct{}), make(chan struct{})
	go func() {
		defer close(done)
		t := time.NewTicker(10 * time.Millisecond)
		defer t.Stop()
		for {
			select {
			case <-stop:
				return
			case <-t.C:
				var ms runtime.MemStats
				runtime.ReadMemStats(&ms)
				peak = max(peak, ms.HeapInuse)
			}
		}
	}()
	return func() uint64 {
		close(stop)
		<-done
		return peak - base
	}
}
