package cas

import (
	"bytes"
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
func TestDecodeChunkRunsInParallel(t *testing.T) {
	const workers = 4
	if runtime.GOMAXPROCS(0) < workers {
		t.Skipf("needs %d procs, have %d", workers, runtime.GOMAXPROCS(0))
	}
	blob := encodeChunk(parallelChunk())
	const rounds = 40

	best := 10.0
	for attempt := 0; attempt < 3; attempt++ {
		start := time.Now()
		decodeLoop(t, blob, workers*rounds)
		serial := time.Since(start)

		start = time.Now()
		var wg sync.WaitGroup
		for w := 0; w < workers; w++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				decodeLoop(t, blob, rounds)
			}()
		}
		wg.Wait()
		parallel := time.Since(start)

		if ratio := float64(parallel) / float64(serial); ratio < best {
			best = ratio
		}
	}
	if best > 0.8 {
		t.Fatalf("%d parallel decoders took %.2f of the serial wall time; decodes are queueing on one slot", workers, best)
	}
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
