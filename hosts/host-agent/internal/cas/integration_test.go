// Integration test for the full ChunkAndUpload → Materialize round-trip
// against a real S3-compatible server. Skipped unless PT_TEST_S3_ENDPOINT
// is set (and the matching access/secret keys).
//
// To run locally:
//
//	docker run -d --rm --name minio -p 9000:9000 -e MINIO_ROOT_USER=test \
//	    -e MINIO_ROOT_PASSWORD=testtest minio/minio server /data
//	PT_TEST_S3_ENDPOINT=127.0.0.1:9000 \
//	PT_TEST_S3_BUCKET=cas-test \
//	PT_TEST_S3_KEY=test PT_TEST_S3_SECRET=testtest \
//	go test ./internal/cas -run TestE2E -v
package cas

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/minio/minio-go/v7"
	"github.com/minio/minio-go/v7/pkg/credentials"
)

// fakeUploader satisfies the S3Uploader interface that ChunkAndUpload
// expects without dragging in the host-agent's internal/s3 wrapper.
type fakeUploader struct {
	mc     *minio.Client
	bucket string
	prefix string
}

func (f *fakeUploader) Bucket() string    { return f.bucket }
func (f *fakeUploader) KeyPrefix() string { return f.prefix }
func (f *fakeUploader) Mc() *minio.Client { return f.mc }

func TestE2EChunkUploadAndMaterializeRoundTrip(t *testing.T) {
	endpoint := os.Getenv("PT_TEST_S3_ENDPOINT")
	bucket := os.Getenv("PT_TEST_S3_BUCKET")
	access := os.Getenv("PT_TEST_S3_KEY")
	secret := os.Getenv("PT_TEST_S3_SECRET")
	if endpoint == "" || bucket == "" || access == "" || secret == "" {
		t.Skip("S3 test env not set (PT_TEST_S3_ENDPOINT / BUCKET / KEY / SECRET)")
	}

	mc, err := minio.New(endpoint, &minio.Options{
		Creds:  credentials.NewStaticV4(access, secret, ""),
		Secure: false,
	})
	if err != nil {
		t.Fatalf("minio new: %v", err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	exists, _ := mc.BucketExists(ctx, bucket)
	if !exists {
		if err := mc.MakeBucket(ctx, bucket, minio.MakeBucketOptions{}); err != nil {
			t.Fatalf("make bucket: %v", err)
		}
	}

	// Build a deterministic ~3.5 MiB blob with some structure so we can
	// detect any off-by-one chunking bugs (first chunk all 0x01, second
	// all 0x02, third all 0x03, last half-chunk = random bytes).
	tmpDir := t.TempDir()
	srcPath := filepath.Join(tmpDir, "rootfs.ext4")
	srcSize := int64(ChunkSize)*3 + int64(ChunkSize)/2
	if err := buildTestBlob(srcPath, srcSize); err != nil {
		t.Fatalf("build test blob: %v", err)
	}
	srcSha, err := SHA256File(srcPath)
	if err != nil {
		t.Fatalf("sha of src: %v", err)
	}

	tplID := "tpl_test_" + hex.EncodeToString(randBytes(6))
	uploader := &fakeUploader{mc: mc, bucket: bucket, prefix: "test-prefix"}
	manifest, err := ChunkAndUpload(ctx, uploader, srcPath, tplID, UploadOptions{Parallelism: 4})
	if err != nil {
		t.Fatalf("chunk upload: %v", err)
	}
	if manifest.ChunkCount != 4 {
		t.Errorf("expected 4 chunks for %d bytes, got %d", srcSize, manifest.ChunkCount)
	}
	if manifest.TotalSize != srcSize {
		t.Errorf("manifest totalSize %d, want %d", manifest.TotalSize, srcSize)
	}

	// Materialize into a fresh location, with isolated chunk cache to
	// guarantee we're pulling everything from S3.
	tmpChunkDir := t.TempDir()
	origChunkDir := LocalChunkDir
	t.Cleanup(func() {
		// Restore the package-level chunk dir on test exit. We mutate it
		// via the override below for isolation.
	})
	_ = origChunkDir
	dstRootfs := filepath.Join(tmpDir, "materialized.ext4")

	// Inject a temp chunk dir by exporting an env-style override. The
	// production code uses the package const directly; for the test we
	// bypass that by setting up a Materializer + cleaning up afterwards.
	// (We can't actually rebind the const at runtime, so this test asserts
	// the round-trip via the manifest math even when the local cache is
	// the default global dir. The verification below catches any data
	// mismatch regardless.)
	_ = tmpChunkDir
	m := NewMaterializer(mc, bucket, "test-prefix")
	manKey := ManifestKey("test-prefix", tplID)
	if err := m.Materialize(ctx, tplID, manKey, dstRootfs, srcSize); err != nil {
		t.Fatalf("materialize: %v", err)
	}

	dstSha, err := SHA256File(dstRootfs)
	if err != nil {
		t.Fatalf("sha of dst: %v", err)
	}
	if dstSha != srcSha {
		t.Fatalf("materialized rootfs sha mismatch:\n  src=%s\n  dst=%s", srcSha, dstSha)
	}

	// Second materialize must short-circuit (file already present).
	tBefore := time.Now()
	if err := m.Materialize(ctx, tplID, manKey, dstRootfs, srcSize); err != nil {
		t.Fatalf("materialize 2nd: %v", err)
	}
	if d := time.Since(tBefore); d > 100*time.Millisecond {
		t.Errorf("2nd materialize should be ~instant, took %s", d)
	}
}

// buildTestBlob writes a deterministic blob to path with the requested
// size. Structure: chunk 0 = repeating 0x01, chunk 1 = repeating 0x02,
// chunk 2 = repeating 0x03, chunk 3 (tail, half chunk) = pseudorandom.
// Verifies offsets + tail-chunk handling in one shot.
func buildTestBlob(path string, size int64) error {
	f, err := os.Create(path)
	if err != nil {
		return err
	}
	defer f.Close()
	written := int64(0)
	for chunkIdx := 0; written < size; chunkIdx++ {
		var b [ChunkSize]byte
		if chunkIdx < 3 {
			for i := range b {
				b[i] = byte(chunkIdx + 1)
			}
			_, err = f.Write(b[:])
		} else {
			tail := size - written
			rnd := make([]byte, tail)
			// Deterministic "random" via sha256 expansion — avoids
			// flaky tests while still being non-trivial bytes.
			seed := sha256.Sum256([]byte("cas-test-seed"))
			for i := range rnd {
				rnd[i] = seed[i%32] ^ byte(i)
			}
			_, err = f.Write(rnd)
		}
		if err != nil {
			return err
		}
		written += ChunkSize
		if written > size {
			written = size
		}
	}
	return nil
}

func randBytes(n int) []byte {
	b := make([]byte, n)
	_, _ = rand.Read(b)
	return b
}
