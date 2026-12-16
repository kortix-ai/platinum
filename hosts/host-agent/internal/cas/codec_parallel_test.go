package cas

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"math/rand"
	"runtime"
	"sync"
	"testing"
	"time"
)

// parallelChunk is one full chunk that compresses about as well as a guest
// memory page run does: half zeros and half short repeated records, so the
// decoder does real work and the test does not time a memcpy.
func parallelChunk() []byte {
	r := rand.New(rand.NewSource(1))
	var b bytes.Buffer
	b.Grow(int(ChunkSize))
	var rec [64]byte
	for b.Len() < int(ChunkSize) {
		r.Read(rec[:])
		for i := 0; i < 8; i++ {
			binary.LittleEndian.PutUint64(rec[:8], r.Uint64())
			b.Write(rec[:])
		}
		b.Write(make([]byte, 512))
	}
	return b.Bytes()[:ChunkSize]
}

func decodeLoop(t testing.TB, blob []byte, n int) {
	for i := 0; i < n; i++ {
		if _, err := decodeChunk(blob); err != nil {
			t.Error(err)
			return
		}
	}
}

// THE PROCESS HAS ONE DECODER, AND IT MUST NOT BE ONE AT A TIME.
//
// DecodeAll takes a block decoder from a channel sized by
// WithDecoderConcurrency. Sized 1, every fetched chunk on the host queues for
// that one slot while holding a fetch slot: prod averaged 45 ms per chunk, and
// a Mac at a fan-out of 64 went from 3,217 to 8,995 chunks/s with this fixed.
//
// Timing, because the queue is inside the library and only shows up as wall
// clock. Best of three so a noisy runner cannot fail it: a serial decoder can
// never get below 1.0, and a parallel one sits near 1/workers.
//
// Not under the race detector: tests.yml runs go (hosts/host-agent) with -race on a 4-vCPU runner beside
// other packages, and there the wall clock judges the detector and the neighbours, not the decoder
// (2026-11-09, #3156's run: 0.89 with the hash baseline passing; that PR changed no Go).
// TestDecoderHasMoreThanOneSlot guards the same bug without a clock.
func TestDecodeChunkRunsInParallel(t *testing.T) {
	const workers = 4
	if raceEnabled {
		t.Skip("wall-clock parallelism under -race measures the race detector; TestDecoderHasMoreThanOneSlot runs instead")
	}
	if runtime.GOMAXPROCS(0) < workers {
		t.Skipf("needs %d procs, have %d", workers, runtime.GOMAXPROCS(0))
	}
	blob := encodeChunk(parallelChunk())
	const rounds = 40
	decode := func(n int) { decodeLoop(t, blob, n) }
	// Plain hashing, timed the same way and right beside each decode measurement: a runner that
	// cannot run 4 CPU-bound goroutines at once cannot show 4 decoders in parallel either (#3108's
	// go (hosts/host-agent), 2026-11-08: best of three 1.05 on a shared CI runner). An attempt counts
	// only when the machine showed real parallelism in that same attempt.
	hash := func(n int) {
		b := make([]byte, 64<<10)
		for i := 0; i < n; i++ {
			sum := sha256.Sum256(b)
			b[0] = sum[0]
		}
	}
	best, counted := 10.0, 0
	for attempt := 0; attempt < 5 && counted < 3; attempt++ {
		if cpu := parallelRatio(workers, hash, 400); cpu > 0.6 {
			continue
		}
		counted++
		if r := parallelRatio(workers, decode, rounds); r < best {
			best = r
		}
	}
	if counted == 0 {
		t.Skipf("this machine never ran %d CPU-bound goroutines in parallel: no baseline to judge the decoder against", workers)
	}
	if best > 0.8 {
		t.Fatalf("%d parallel decoders took %.2f of the serial wall time; decodes are queueing on one slot", workers, best)
	}
}

// The decoder #3048 fixed had one slot: every fetched chunk on a host queued for it. Without a clock:
// the decoder is built with as many slots as the process has procs, up to zstdDecodeMax, never one
// on a machine with more than one proc.
func TestDecoderHasMoreThanOneSlot(t *testing.T) {
	procs := runtime.GOMAXPROCS(0)
	got := zstdDecodeConcurrency()
	if want := min(zstdDecodeMax, procs); got != want {
		t.Fatalf("decoder slots = %d, want min(%d, GOMAXPROCS %d) = %d", got, zstdDecodeMax, procs, want)
	}
	if procs > 1 && got < 2 {
		t.Fatalf("decoder has %d slot(s) on %d procs: decodes queue one at a time", got, procs)
	}
	prev := runtime.GOMAXPROCS(32)
	defer runtime.GOMAXPROCS(prev)
	if got := zstdDecodeConcurrency(); got != zstdDecodeMax {
		t.Fatalf("on 32 procs the decoder has %d slots, want the bound %d", got, zstdDecodeMax)
	}
}

func TestEncoderHasMoreThanOneSlot(t *testing.T) {
	procs := runtime.GOMAXPROCS(0)
	got := zstdEncodeConcurrency()
	if want := min(zstdEncodeMax, procs); got != want {
		t.Fatalf("encoder slots = %d, want min(%d, GOMAXPROCS %d) = %d", got, zstdEncodeMax, procs, want)
	}
	if procs > 1 && got < 2 {
		t.Fatalf("encoder has %d slot(s) on %d procs: encodes queue one at a time", got, procs)
	}
	prev := runtime.GOMAXPROCS(32)
	defer runtime.GOMAXPROCS(prev)
	if got := zstdEncodeConcurrency(); got != zstdEncodeMax {
		t.Fatalf("on 32 procs the encoder has %d slots, want the bound %d", got, zstdEncodeMax)
	}
}

// parallelRatio: (wall time of `workers` goroutines each doing work(n)) over (one goroutine doing
// work(workers*n)). Near 1/workers where the cores exist, near 1 where they do not.
func parallelRatio(workers int, work func(n int), n int) float64 {
	start := time.Now()
	work(workers * n)
	serial := time.Since(start)
	start = time.Now()
	var wg sync.WaitGroup
	for w := 0; w < workers; w++ {
		wg.Add(1)
		go func() { defer wg.Done(); work(n) }()
	}
	wg.Wait()
	return float64(time.Since(start)) / float64(serial)
}

// BenchmarkDecodeChunkFanout reports chunks/s at the fetch fan-out the host
// runs, so a change here can be read in the unit the host is capped in.
func BenchmarkDecodeChunkFanout(b *testing.B) {
	blob := encodeChunk(parallelChunk())
	b.ReportMetric(float64(len(blob))/float64(ChunkSize), "ratio")
	for _, fan := range []int{1, 8, 32, 64} {
		b.Run(map[int]string{1: "fan1", 8: "fan8", 32: "fan32", 64: "fan64"}[fan], func(b *testing.B) {
			work := make(chan struct{}, b.N)
			for i := 0; i < b.N; i++ {
				work <- struct{}{}
			}
			close(work)
			b.ResetTimer()
			start := time.Now()
			var wg sync.WaitGroup
			for w := 0; w < fan; w++ {
				wg.Add(1)
				go func() {
					defer wg.Done()
					for range work {
						if _, err := decodeChunk(blob); err != nil {
							b.Error(err)
							return
						}
					}
				}()
			}
			wg.Wait()
			b.ReportMetric(float64(b.N)/time.Since(start).Seconds(), "chunks/s")
		})
	}
}

func BenchmarkEncodeChunkFanout(b *testing.B) {
	raw := parallelChunk()
	for _, fan := range []int{1, 4, 8, 16} {
		b.Run(map[int]string{1: "fan1", 4: "fan4", 8: "fan8", 16: "fan16"}[fan], func(b *testing.B) {
			work := make(chan struct{}, b.N)
			for i := 0; i < b.N; i++ {
				work <- struct{}{}
			}
			close(work)
			b.ResetTimer()
			start := time.Now()
			var wg sync.WaitGroup
			for w := 0; w < fan; w++ {
				wg.Add(1)
				go func() {
					defer wg.Done()
					for range work {
						_ = encodeChunk(raw)
					}
				}()
			}
			wg.Wait()
			b.ReportMetric(float64(b.N)/time.Since(start).Seconds(), "chunks/s")
		})
	}
}

func BenchmarkDecodeVerifyEncodedChunk(b *testing.B) {
	raw := parallelChunk()
	wantSHA := hexSHA(raw)
	blob := encodeChunk(raw)
	b.SetBytes(int64(len(raw)))
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if _, err := DecodeVerifyEncodedChunk(wantSHA, blob); err != nil {
			b.Fatal(err)
		}
	}
}
