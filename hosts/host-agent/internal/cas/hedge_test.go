package cas

import (
	"bytes"
	"context"
	"errors"
	"io"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/minio/minio-go/v7"
)

// stallFirst returns a getChunkBlob seam whose first call for any key matching
// `match` stalls until its context ends, and whose other calls answer `blob`.
func stallFirst(match string, blob []byte, primaryErr *atomic.Value) func(ctx context.Context, bucket, key string) ([]byte, error) {
	var once sync.Once
	return func(ctx context.Context, _, key string) ([]byte, error) {
		stall := false
		if strings.Contains(key, match) {
			once.Do(func() { stall = true })
		}
		if stall {
			<-ctx.Done()
			if primaryErr != nil {
				primaryErr.Store(ctx.Err())
			}
			return nil, ctx.Err()
		}
		return append([]byte(nil), blob...), nil
	}
}

func hedgeTestMaterializer(delay time.Duration, budget int) *Materializer {
	m := NewMaterializer(nil, "b", "p")
	m.hedgeDelay = delay
	m.hedgeSlots = make(chan struct{}, budget)
	return m
}

func TestHedgedGetBeatsAStalledPrimary(t *testing.T) {
	m := hedgeTestMaterializer(30*time.Millisecond, 4)
	var primaryErr atomic.Value
	m.getChunkBlob = stallFirst("k", []byte("blob"), &primaryErr)
	var tr fetchTrace
	start := time.Now()
	got, err := m.s3GetChunkBlobHedged(withChunkHedging(context.Background()), "b", "k", 5*time.Second, &tr)
	if err != nil || string(got) != "blob" {
		t.Fatalf("got %q, %v; want blob, nil", got, err)
	}
	if el := time.Since(start); el > time.Second {
		t.Fatalf("hedged GET took %v; the stalled primary must not hold it", el)
	}
	if tr.s3Hedges != 1 || tr.s3HedgeWins != 1 {
		t.Fatalf("trace hedges=%d wins=%d, want 1/1", tr.s3Hedges, tr.s3HedgeWins)
	}
	// The loser is cancelled, not left running to its timeout.
	deadline := time.Now().Add(time.Second)
	for primaryErr.Load() == nil && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if e, _ := primaryErr.Load().(error); !errors.Is(e, context.Canceled) {
		t.Fatalf("stalled primary ended with %v, want context.Canceled", e)
	}
	if n := len(m.hedgeSlots); n != 0 {
		t.Fatalf("hedge slot leaked: %d in use", n)
	}
}

func TestBackgroundFetchIsNeverHedged(t *testing.T) {
	m := hedgeTestMaterializer(10*time.Millisecond, 4)
	m.getChunkBlob = stallFirst("k", []byte("blob"), nil)
	var tr fetchTrace
	_, err := m.s3GetChunkBlobHedged(context.Background(), "b", "k", 150*time.Millisecond, &tr)
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("background stalled GET returned %v, want its own timeout", err)
	}
	if tr.s3Hedges != 0 {
		t.Fatalf("background fetch hedged %d times", tr.s3Hedges)
	}
}

func TestHedgeBudgetExhaustedWaitsForPrimary(t *testing.T) {
	m := hedgeTestMaterializer(10*time.Millisecond, 1)
	m.hedgeSlots <- struct{}{} // another fetch holds the only slot
	m.getChunkBlob = stallFirst("k", []byte("blob"), nil)
	var tr fetchTrace
	_, err := m.s3GetChunkBlobHedged(withChunkHedging(context.Background()), "b", "k", 150*time.Millisecond, &tr)
	if !errors.Is(err, context.DeadlineExceeded) || tr.s3Hedges != 0 {
		t.Fatalf("with no budget got err=%v hedges=%d; want the primary's timeout and no hedge", err, tr.s3Hedges)
	}
}

func TestPrimaryFastFailureIsNotHedged(t *testing.T) {
	m := hedgeTestMaterializer(200*time.Millisecond, 4)
	calls := atomic.Int32{}
	m.getChunkBlob = func(context.Context, string, string) ([]byte, error) {
		calls.Add(1)
		return nil, errors.New("503 SlowDown")
	}
	var tr fetchTrace
	start := time.Now()
	_, err := m.s3GetChunkBlobHedged(withChunkHedging(context.Background()), "b", "k", time.Second, &tr)
	if err == nil || time.Since(start) > 100*time.Millisecond || calls.Load() != 1 || tr.s3Hedges != 0 {
		t.Fatalf("fast failure: err=%v took=%v calls=%d hedges=%d; want the error at once, one call, no hedge",
			err, time.Since(start), calls.Load(), tr.s3Hedges)
	}
}

// End to end: a foreground materialize whose one chunk GET stalls must finish
// near the hedge delay, not after chunkGetTimeout(0) (8 s) plus a retry, which
// is what the load lane measured on every slow remote resume.
func TestForegroundMaterializeIsNotHeldByOneStalledChunkGet(t *testing.T) {
	r := newRig(t, "hedge-stall")
	content := bytes.Repeat([]byte("hedged chunk payload "), 3*ChunkSize/21+1)
	r.publish(content)

	// Stall the first GET of exactly one chunk object; serve the rest (and the
	// retry or hedge of that chunk) from the fake endpoint as production does.
	var once sync.Once
	stalled := atomic.Bool{}
	r.m.getChunkBlob = func(ctx context.Context, bucket, key string) ([]byte, error) {
		stall := false
		if strings.Contains(key, ChunkKeyPrefix) {
			once.Do(func() { stall = true })
		}
		if stall {
			stalled.Store(true)
			<-ctx.Done()
			return nil, ctx.Err()
		}
		obj, err := r.m.mc.GetObject(ctx, bucket, key, minio.GetObjectOptions{})
		if err != nil {
			return nil, err
		}
		defer obj.Close()
		return io.ReadAll(obj)
	}
	var stats MaterializeStats
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	start := time.Now()
	if err := r.m.MaterializeWith(ctx, MaterializeRequest{
		Bucket: r.bucket, TemplateID: r.tplID, ManifestS3Key: r.manifest,
		RootfsPath: r.rootfs, ExpectedSize: int64(len(content)), Stats: &stats,
	}); err != nil {
		t.Fatalf("materialize: %v", err)
	}
	el := time.Since(start)
	if !stalled.Load() {
		t.Fatal("test bug: no chunk GET was stalled")
	}
	// The claim is "a stalled GET is hedged, not waited out": the bound must sit clearly below the
	// 8 s first-attempt timeout, not near the hedge delay — a loaded CI runner took 4.7 s (#1673).
	if lim := chunkGetTimeout(0) * 3 / 4; el > lim {
		t.Fatalf("materialize took %v: one stalled chunk GET held the whole restore (want < %v; the first-attempt timeout is %v)", el, lim, chunkGetTimeout(0))
	}
	if !bytes.Equal(r.rootfsBytes(), content) {
		t.Fatal("materialized bytes differ from the published content")
	}
	if stats.S3Hedges != 1 || stats.S3HedgeWins != 1 {
		t.Fatalf("stats hedges=%d wins=%d, want 1/1", stats.S3Hedges, stats.S3HedgeWins)
	}
}
