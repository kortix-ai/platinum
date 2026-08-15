package cas

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/minio/minio-go/v7"
	"github.com/minio/minio-go/v7/pkg/credentials"
)

type producerFillRecorder struct {
	store   *fakeS3
	prefix  string
	entered chan struct{}
	release chan struct{}
	once    sync.Once
	mu      sync.Mutex
	shas    []string
	err     error
}

func (r *producerFillRecorder) PutProducer(ctx context.Context, sha string, encoded []byte) error {
	if !r.store.has(ChunkKey(r.prefix, sha)) {
		return errors.New("producer fill ran before S3 became authoritative")
	}
	decoded, err := DecodeVerifyEncodedChunk(sha, encoded)
	if err != nil {
		return err
	}
	sum := sha256.Sum256(decoded)
	if hex.EncodeToString(sum[:]) != sha {
		return errors.New("producer fill body did not match its SHA")
	}
	r.mu.Lock()
	r.shas = append(r.shas, sha)
	r.mu.Unlock()
	if r.entered != nil {
		r.once.Do(func() { close(r.entered) })
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-r.release:
		}
	}
	return r.err
}

func (r *producerFillRecorder) count() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return len(r.shas)
}

func newUploadTestStore(t *testing.T) (*fakeS3, *fakeUploader) {
	t.Helper()
	store := &fakeS3{bucket: "upload-test", objs: map[string][]byte{}}
	server := httptest.NewServer(store)
	t.Cleanup(server.Close)
	u, err := url.Parse(server.URL)
	if err != nil {
		t.Fatal(err)
	}
	mc, err := minio.New(u.Host, &minio.Options{
		Creds:        credentials.NewStaticV4("test", "testtest", ""),
		Secure:       false,
		Region:       "us-east-1",
		BucketLookup: minio.BucketLookupPath,
	})
	if err != nil {
		t.Fatal(err)
	}
	return store, &fakeUploader{mc: mc, bucket: store.bucket, prefix: "producer-test"}
}

func waitForUploadPrimers(t *testing.T, manifest *Manifest) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for _, sha := range manifest.Chunks {
		for {
			if _, err := os.Stat(LocalChunkPath(sha)); err == nil {
				break
			}
			if time.Now().After(deadline) {
				t.Fatalf("local cache primer for %s did not finish", sha)
			}
			time.Sleep(time.Millisecond)
		}
	}
}

func TestChunkUploadFillsProducerCacheAfterS3AndBeforeManifest(t *testing.T) {
	withChunkCache(t, filepath.Join(t.TempDir(), "chunks"))
	store, uploader := newUploadTestStore(t)
	source := append(make([]byte, ChunkSize), make([]byte, ChunkSize)...)
	for i := range source {
		source[i] = byte((i / ChunkSize) + 1)
	}
	localPath := filepath.Join(t.TempDir(), "source.ext4")
	if err := os.WriteFile(localPath, source, 0o600); err != nil {
		t.Fatal(err)
	}

	recorder := &producerFillRecorder{
		store: store, prefix: uploader.prefix,
		entered: make(chan struct{}), release: make(chan struct{}),
	}
	type result struct {
		manifest *Manifest
		err      error
	}
	done := make(chan result, 1)
	go func() {
		manifest, err := ChunkAndUpload(context.Background(), uploader, localPath, "fresh-snapshot", UploadOptions{
			Parallelism: 2, ProducerEncodedChunkCache: recorder,
		})
		done <- result{manifest: manifest, err: err}
	}()

	select {
	case <-recorder.entered:
	case <-time.After(5 * time.Second):
		t.Fatal("producer fill did not start")
	}
	if store.has(ManifestKey(uploader.prefix, "fresh-snapshot")) {
		t.Fatal("manifest was published before producer fills completed")
	}
	close(recorder.release)
	res := <-done
	if res.err != nil {
		t.Fatal(res.err)
	}
	if res.manifest.ChunkCount != 2 || recorder.count() != 2 {
		t.Fatalf("chunks=%d producer fills=%d, want 2/2", res.manifest.ChunkCount, recorder.count())
	}
	if !store.has(ManifestKey(uploader.prefix, "fresh-snapshot")) {
		t.Fatal("authoritative manifest was not published")
	}
	waitForUploadPrimers(t, res.manifest)
}

func TestChunkUploadProducerFillFailureFailsOpenAndHeadHitsRefill(t *testing.T) {
	withChunkCache(t, filepath.Join(t.TempDir(), "chunks"))
	store, uploader := newUploadTestStore(t)
	source := make([]byte, ChunkSize)
	for i := range source {
		source[i] = 0x5a
	}
	localPath := filepath.Join(t.TempDir(), "source.ext4")
	if err := os.WriteFile(localPath, source, 0o600); err != nil {
		t.Fatal(err)
	}

	failing := &producerFillRecorder{store: store, prefix: uploader.prefix, err: errors.New("cache unavailable")}
	firstManifest, err := ChunkAndUpload(context.Background(), uploader, localPath, "fail-open", UploadOptions{
		ProducerEncodedChunkCache: failing,
	})
	if err != nil {
		t.Fatalf("optional producer fill failed authoritative upload: %v", err)
	}
	waitForUploadPrimers(t, firstManifest)
	putsAfterFirst := store.putCount()
	refill := &producerFillRecorder{store: store, prefix: uploader.prefix}
	secondManifest, err := ChunkAndUpload(context.Background(), uploader, localPath, "head-hit", UploadOptions{
		ProducerEncodedChunkCache: refill,
	})
	if err != nil {
		t.Fatal(err)
	}
	waitForUploadPrimers(t, secondManifest)
	if refill.count() != 1 {
		t.Fatalf("S3 HEAD hit producer fills=%d, want one", refill.count())
	}
	// The second upload only replaces its manifest. The chunk was discovered by
	// HEAD and sent to L2 without another authoritative chunk PUT.
	if got := store.putCount() - putsAfterFirst; got != 1 {
		t.Fatalf("second upload added %d S3 PUTs, want manifest only", got)
	}
}
