package metad

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"os"
	"sync"
	"testing"
	"time"
)

// TestS3DurablePutThroughput measures how fast -durability s3 acks 1 MiB
// chunk PUTs, SFS_WIDTH in flight (default 64; a client keeps putWidth),
// when every S3 object PUT takes SFS_S3_LAT (default 30ms). A measurement,
// not a check:
//
//	SFS_TPUT=1 SFS_WIDTH=128 SFS_S3_LAT=100ms go test ./internal/metad -run TestS3DurablePutThroughput -v
func TestS3DurablePutThroughput(t *testing.T) {
	if os.Getenv("SFS_TPUT") == "" {
		t.Skip("set SFS_TPUT=1")
	}
	lat := 30 * time.Millisecond
	if v := os.Getenv("SFS_S3_LAT"); v != "" {
		lat, _ = time.ParseDuration(v)
	}
	f, url := newFakeS3(t)
	f.putDelay = lat
	cs, quit := s3Store(t, t.TempDir(), url, "s3", 0)
	defer close(quit)
	n, width := 512, 64
	if v := os.Getenv("SFS_WIDTH"); v != "" {
		fmt.Sscan(v, &width)
		n = max(n, 8*width)
	}
	chunks := make([][]byte, n)
	shas := make([]string, n)
	for i := range chunks {
		chunks[i] = randChunk(1 << 20)
		h := sha256.Sum256(chunks[i])
		shas[i] = hex.EncodeToString(h[:])
	}
	t0 := time.Now()
	sem := make(chan struct{}, width)
	var wg sync.WaitGroup
	for i := range chunks {
		sem <- struct{}{}
		wg.Add(1)
		go func(i int) {
			defer func() { <-sem; wg.Done() }()
			if err := cs.putReplicated(shas[i], chunks[i]); err != nil {
				t.Error(err)
			}
		}(i)
	}
	wg.Wait()
	el := time.Since(t0)
	t.Logf("S3 PUT latency %v, %d x 1 MiB, %d in flight: %.0f MB/s; %d S3 PUTs (%d packs)",
		lat, n, width, float64(n<<20)/el.Seconds()/1e6, f.puts.Load(), cs.packPuts.Load())
}
