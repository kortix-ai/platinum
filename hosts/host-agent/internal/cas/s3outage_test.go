package cas

import (
	"bytes"
	"context"
	"io"
	"net/http"
	"sync/atomic"
	"testing"
	"time"

	"github.com/minio/minio-go/v7"

	pts3 "github.com/kortix-ai/platinum/hosts/host-agent/internal/s3"
)

// The S3 client sends a request at most twice, so the patience its ten sends
// gave each round of these loops now comes from the rounds: a bucket down
// for ~3 s is ridden out, with a bounded number of requests.

var errInternal = minio.ErrorResponse{StatusCode: http.StatusInternalServerError, Code: "InternalError"}

func TestChunkFetchRidesOutAShortOutage(t *testing.T) {
	raw := bytes.Repeat([]byte{0x42}, 32*1024)
	sha := testChunk(raw)
	good := encodeChunk(raw)
	withChunkCache(t, t.TempDir())
	m := newL2TestMaterializer(&fakeEncodedChunkCache{getErr: ErrEncodedChunkCacheMiss}, 20*time.Millisecond)
	until := time.Now().Add(3 * time.Second)
	var calls atomic.Int64
	m.getChunkBlob = func(context.Context, string, string) ([]byte, error) {
		calls.Add(1)
		if time.Now().Before(until) {
			return nil, errInternal
		}
		return good, nil
	}
	data, source, _, err := m.fetchChunkTraced(context.Background(), "resolved-bucket", sha, len(raw), "foreign-prefix")
	if err != nil || source != ChunkSourceS3 || !bytes.Equal(data, raw) {
		t.Fatalf("fetch through a 3 s outage: source=%v err=%v", source, err)
	}
	// Each round may carry one hedge.
	if n := calls.Load(); n > 2*pts3.ServerRounds {
		t.Fatalf("chunk GETs = %d, want at most %d", n, 2*pts3.ServerRounds)
	}
}

func TestManifestHeadRidesOutAShortOutage(t *testing.T) {
	m := newL2TestMaterializer(&fakeEncodedChunkCache{getErr: ErrEncodedChunkCacheMiss}, 20*time.Millisecond)
	until := time.Now().Add(3 * time.Second)
	var calls atomic.Int64
	m.statObject = func(context.Context, string, string) (minio.ObjectInfo, error) {
		calls.Add(1)
		if time.Now().Before(until) {
			return minio.ObjectInfo{}, errInternal
		}
		return minio.ObjectInfo{ETag: "e"}, nil
	}
	etag, err := m.headManifestETag(context.Background(), "b", "k")
	if err != nil || etag != "e" {
		t.Fatalf("HEAD through a 3 s outage: %q, %v", etag, err)
	}
	if n := calls.Load(); n > pts3.ServerRounds {
		t.Fatalf("HEADs = %d, want at most %d", n, pts3.ServerRounds)
	}
}

func TestPutWithRetryRidesOutAShortOutage(t *testing.T) {
	until := time.Now().Add(3 * time.Second)
	var puts atomic.Int64
	up, _ := newCancelRig(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		if r.Method == http.MethodPut {
			puts.Add(1)
			if time.Now().Before(until) {
				w.Header().Set("Content-Type", "application/xml")
				w.WriteHeader(http.StatusInternalServerError)
				_, _ = io.WriteString(w, `<Error><Code>InternalError</Code><Message>x</Message></Error>`)
				return
			}
		}
		w.Header().Set("ETag", `"x"`)
		w.WriteHeader(http.StatusOK)
	}), 1)
	err := putWithRetry(context.Background(), up, up.Bucket(), "test-prefix/chunks/ab/abc", []byte("x"), "application/octet-stream", 10*time.Second, 3)
	if err != nil {
		t.Fatalf("PUT through a 3 s outage: %v", err)
	}
	// Each round may carry twins; the client sends each request at most twice.
	if n, limit := puts.Load(), int64(pts3.ServerRounds*pts3.ClientAttempts*(1+maxTwins)); n > limit {
		t.Fatalf("PUTs = %d, want at most %d", n, limit)
	}
}
