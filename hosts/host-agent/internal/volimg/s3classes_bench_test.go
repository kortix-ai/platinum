package volimg

import (
	"context"
	"fmt"
	"os"
	"sort"
	"sync"
	"testing"
	"time"

	"github.com/minio/minio-go/v7"
	"github.com/minio/minio-go/v7/pkg/credentials"
)

// TestS3ClassesLatencyUnderSave measures a cold read and a small commit write
// against a real bucket while a large save (a flood of 2 MiB PUTs) and a
// prefetch flood (background GETs) run on the same store. Skipped unless
// PT_B4_BENCH=1 and the PT_S3_* variables are set; it writes under its own
// random prefix and deletes it.
func TestS3ClassesLatencyUnderSave(t *testing.T) {
	if os.Getenv("PT_B4_BENCH") != "1" {
		t.Skip("PT_B4_BENCH not set")
	}
	mc, err := minio.New(os.Getenv("PT_S3_ENDPOINT"), &minio.Options{
		Creds:  credentials.NewStaticV4(os.Getenv("PT_S3_ACCESS_KEY"), os.Getenv("PT_S3_SECRET_KEY"), ""),
		Secure: true,
		Region: os.Getenv("PT_S3_REGION"),
	})
	if err != nil {
		t.Fatal(err)
	}
	bucket := os.Getenv("PT_S3_BUCKET")
	root := fmt.Sprintf("vn-b4/%d", time.Now().UnixNano())
	st := NewS3Store(S3Config{Client: mc, Bucket: bucket, Root: root, Parallelism: 64, BlockCache: -1})
	ctx := context.Background()
	defer func() {
		for o := range mc.ListObjects(ctx, bucket, minio.ListObjectsOptions{Prefix: root + "/", Recursive: true}) {
			_ = mc.RemoveObject(ctx, bucket, o.Key, minio.RemoveObjectOptions{})
		}
	}()

	const seed = 400
	small := make([]byte, 64<<10)
	var wg sync.WaitGroup
	sem := make(chan struct{}, 32)
	for i := 0; i < seed; i++ {
		wg.Add(1)
		sem <- struct{}{}
		go func() {
			defer wg.Done()
			defer func() { <-sem }()
			if err := st.PutFile(ctx, fmt.Sprintf("seed/%d", i), small); err != nil {
				t.Error(err)
			}
		}()
	}
	wg.Wait()

	big := make([]byte, 2<<20)
	for i := range big {
		big[i] = byte(i * 7)
	}
	stop := make(chan struct{})
	var flood sync.WaitGroup
	// The save: 1500 PUTs of 2 MiB on a commit lane, 128 at a time.
	saveCtx := WithLane(ctx, "c/save")
	saveStart := time.Now()
	var saved sync.WaitGroup
	puts := make(chan int, 1500)
	for i := 0; i < 1500; i++ {
		puts <- i
	}
	close(puts)
	for w := 0; w < 128; w++ {
		saved.Add(1)
		go func() {
			defer saved.Done()
			for i := range puts {
				_ = st.PutFile(saveCtx, fmt.Sprintf("save/%d", i), big)
			}
		}()
	}
	// The prefetch: 128 workers GET seeded objects on a background lane.
	for w := 0; w < 128; w++ {
		flood.Add(1)
		go func() {
			defer flood.Done()
			for i := w; ; i += 128 {
				select {
				case <-stop:
					return
				default:
				}
				_, _ = st.GetFile(WithLane(ctx, "pw/vol"), fmt.Sprintf("seed/%d", i%seed))
			}
		}()
	}
	time.Sleep(500 * time.Millisecond) // let the floods fill the store

	var dem, com []time.Duration
	var mu sync.Mutex
	done := make(chan struct{})
	go func() { saved.Wait(); close(done) }()
	var probes sync.WaitGroup
	// Eight probers (four cold readers, four small committers), back to back.
	for w := 0; w < 8; w++ {
		probes.Add(1)
		go func() {
			defer probes.Done()
			for n := w; ; n += 8 {
				select {
				case <-done:
					return
				default:
				}
				t0 := time.Now()
				if w%2 == 0 {
					if _, err := st.GetFile(WithLane(ctx, DemandLanePrefix+"m"), fmt.Sprintf("seed/%d", n%seed)); err != nil {
						t.Error(err)
						return
					}
					mu.Lock()
					dem = append(dem, time.Since(t0))
					mu.Unlock()
				} else {
					if err := st.PutFile(WithLane(ctx, "c/small"), fmt.Sprintf("small/%d", n), small[:4096]); err != nil {
						t.Error(err)
						return
					}
					mu.Lock()
					com = append(com, time.Since(t0))
					mu.Unlock()
				}
				time.Sleep(10 * time.Millisecond)
			}
		}()
	}
	probes.Wait()
	saveDur := time.Since(saveStart)
	close(stop)
	flood.Wait()
	pct := func(d []time.Duration, p float64) time.Duration {
		sort.Slice(d, func(i, j int) bool { return d[i] < d[j] })
		return d[min(len(d)-1, int(float64(len(d))*p))]
	}
	t.Logf("save of 3 GB took %s", saveDur.Round(time.Millisecond))
	t.Logf("cold read (demand) n=%d p50=%s p99=%s max=%s", len(dem), pct(dem, .5), pct(dem, .99), pct(dem, 1))
	t.Logf("small commit PUT   n=%d p50=%s p99=%s max=%s", len(com), pct(com, .5), pct(com, .99), pct(com, 1))
}
