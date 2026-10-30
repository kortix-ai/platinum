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
//
// A real-lane run can additionally set PT_TEST_S3_USE_SSL, REGION and PREFIX.
// PT_TEST_CACHE_CONFIG_FILE plus PT_TEST_CACHE_ENDPOINT optionally enables the
// signed L2 producer-fill and S3-vs-L2 comparison. With neither setting, the test
// exercises S3 directly without a producer-cache interface. Every random chunk
// and manifest created by this test is removed from Object Storage during cleanup.
package cas

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/regionalcache"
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

	secure := strings.EqualFold(os.Getenv("PT_TEST_S3_USE_SSL"), "true") || os.Getenv("PT_TEST_S3_USE_SSL") == "1"
	mc, err := minio.New(endpoint, &minio.Options{
		Creds:  credentials.NewStaticV4(access, secret, ""),
		Secure: secure,
		Region: os.Getenv("PT_TEST_S3_REGION"),
	})
	if err != nil {
		t.Fatalf("minio new: %v", err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	exists, _ := mc.BucketExists(ctx, bucket)
	if !exists {
		if os.Getenv("PT_TEST_S3_CREATE_BUCKET") != "1" {
			t.Fatal("S3 bucket is absent or unreadable; set PT_TEST_S3_CREATE_BUCKET=1 only for a disposable local test server")
		}
		if err := mc.MakeBucket(ctx, bucket, minio.MakeBucketOptions{Region: os.Getenv("PT_TEST_S3_REGION")}); err != nil {
			t.Fatalf("make bucket: %v", err)
		}
	}

	// The default retains the original boundary test. Live performance runs can
	// request a larger file without changing source or silently reusing a chunk
	// that may already belong to another test.
	tmpDir := t.TempDir()
	srcPath := filepath.Join(tmpDir, "rootfs.ext4")
	srcSize := int64(ChunkSize)*3 + int64(ChunkSize)/2
	if raw := strings.TrimSpace(os.Getenv("PT_TEST_S3_BENCH_MIB")); raw != "" {
		mib, err := strconv.ParseInt(raw, 10, 32)
		if err != nil || mib < 1 || mib > 1024 {
			t.Fatalf("PT_TEST_S3_BENCH_MIB must be 1..1024, got %q", raw)
		}
		srcSize = mib << 20
	}
	if err := buildTestBlob(srcPath, srcSize); err != nil {
		t.Fatalf("build test blob: %v", err)
	}
	srcSha, err := SHA256File(srcPath)
	if err != nil {
		t.Fatalf("sha of src: %v", err)
	}

	tplID := "tpl_test_" + hex.EncodeToString(randBytes(6))
	prefix := strings.Trim(strings.TrimSpace(os.Getenv("PT_TEST_S3_PREFIX")), "/")
	if prefix == "" {
		prefix = "test-prefix"
	}
	uploader := &fakeUploader{mc: mc, bucket: bucket, prefix: prefix}
	l2 := liveProducerCache(t)
	opts := UploadOptions{Parallelism: 8}
	if l2 != nil {
		opts.ProducerEncodedChunkCache = l2
	}
	uploadStarted := time.Now()
	manifest, err := ChunkAndUpload(ctx, uploader, srcPath, tplID, opts)
	uploadElapsed := time.Since(uploadStarted)
	if err != nil {
		t.Fatalf("chunk upload: %v", err)
	}
	t.Cleanup(func() {
		cleanupCtx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		for _, sha := range manifest.Chunks {
			if err := mc.RemoveObject(cleanupCtx, bucket, ChunkKey(prefix, sha), minio.RemoveObjectOptions{}); err != nil {
				t.Errorf("remove live-test chunk: %v", err)
			}
		}
		if err := mc.RemoveObject(cleanupCtx, bucket, ManifestKey(prefix, tplID), minio.RemoveObjectOptions{}); err != nil {
			t.Errorf("remove live-test manifest: %v", err)
		}
	})
	if want := int((srcSize + ChunkSize - 1) / ChunkSize); manifest.ChunkCount != want {
		t.Errorf("expected %d chunks for %d bytes, got %d", want, srcSize, manifest.ChunkCount)
	}
	if manifest.TotalSize != srcSize {
		t.Errorf("manifest totalSize %d, want %d", manifest.TotalSize, srcSize)
	}
	if l2 != nil {
		metrics := l2.Snapshot()
		if metrics.FillsStored != uint64(manifest.ChunkCount) || metrics.FillErrors != 0 {
			t.Fatalf("producer fill did not warm every unique live chunk before manifest use: manifest=%d metrics=%+v", manifest.ChunkCount, metrics)
		}
	}

	// Materialize into fresh L1 directories so every measured run is genuinely
	// remote. The old test claimed isolation but never changed LocalChunkDir.
	origChunkDir := LocalChunkDir
	t.Cleanup(func() { LocalChunkDir = origChunkDir })
	manKey := ManifestKey(prefix, tplID)
	repetitions := 1
	if raw := strings.TrimSpace(os.Getenv("PT_TEST_S3_BENCH_REPETITIONS")); raw != "" {
		parsed, err := strconv.Atoi(raw)
		if err != nil || parsed < 1 || parsed > 50 {
			t.Fatalf("PT_TEST_S3_BENCH_REPETITIONS must be 1..50, got %q", raw)
		}
		repetitions = parsed
	}
	materialize := func(label string, cache EncodedChunkCache, iteration int) time.Duration {
		t.Helper()
		LocalChunkDir = t.TempDir()
		dstRootfs := filepath.Join(tmpDir, label+"-"+strconv.Itoa(iteration)+".ext4")
		m := NewMaterializerWithOptions(mc, bucket, prefix, MaterializerOptions{
			Parallelism:              64,
			EncodedChunkCache:        cache,
			EncodedChunkCacheTimeout: time.Second,
		})
		started := time.Now()
		if err := m.Materialize(ctx, tplID, manKey, dstRootfs, srcSize); err != nil {
			t.Fatalf("%s materialize %d: %v", label, iteration, err)
		}
		elapsed := time.Since(started)
		dstSha, err := SHA256File(dstRootfs)
		if err != nil {
			t.Fatalf("sha of %s destination: %v", label, err)
		}
		if dstSha != srcSha {
			t.Fatalf("%s materialized rootfs sha mismatch:\n  src=%s\n  dst=%s", label, srcSha, dstSha)
		}
		return elapsed
	}

	s3Durations := make([]time.Duration, repetitions)
	for i := range s3Durations {
		s3Durations[i] = materialize("s3", nil, i)
	}
	l2Durations := make([]time.Duration, 0, repetitions)
	var l2Metrics regionalcache.Metrics
	if l2 != nil {
		for i := 0; i < repetitions; i++ {
			l2Durations = append(l2Durations, materialize("l2", l2, i))
		}
		l2Metrics = l2.Snapshot()
		if os.Getenv("PT_TEST_CACHE_REQUIRE_ALL_HITS") == "1" && l2Metrics.Hits < uint64(manifest.ChunkCount*repetitions) {
			t.Fatalf("L2 materialize did not hit every chunk: metrics=%+v", l2Metrics)
		}
	}
	t.Logf("LIVE_CAS bytes=%d chunks=%d upload=%s s3=%s l2=%s l2_metrics=%+v", srcSize, manifest.ChunkCount,
		uploadElapsed, durationSummary(s3Durations), durationSummary(l2Durations), l2Metrics)

	// Second materialize must short-circuit (file already present).
	LocalChunkDir = t.TempDir()
	dstRootfs := filepath.Join(tmpDir, "short-circuit.ext4")
	m := NewMaterializer(mc, bucket, prefix)
	if err := m.Materialize(ctx, tplID, manKey, dstRootfs, srcSize); err != nil {
		t.Fatalf("short-circuit primer: %v", err)
	}
	tBefore := time.Now()
	if err := m.Materialize(ctx, tplID, manKey, dstRootfs, srcSize); err != nil {
		t.Fatalf("materialize 2nd: %v", err)
	}
	if d := time.Since(tBefore); d > 100*time.Millisecond {
		t.Errorf("2nd materialize should be ~instant, took %s", d)
	}
}

func liveProducerCache(t *testing.T) *regionalcache.Client {
	t.Helper()
	configPath := strings.TrimSpace(os.Getenv("PT_TEST_CACHE_CONFIG_FILE"))
	endpoint := strings.TrimSpace(os.Getenv("PT_TEST_CACHE_ENDPOINT"))
	if configPath == "" && endpoint == "" {
		return nil
	}
	if configPath == "" || endpoint == "" {
		t.Fatal("PT_TEST_CACHE_CONFIG_FILE and PT_TEST_CACHE_ENDPOINT must be supplied together")
	}
	raw, err := os.ReadFile(configPath)
	if err != nil {
		t.Fatal(err)
	}
	var cfg struct {
		Endpoints []regionalcache.Endpoint `json:"endpoints"`
		Grant     string                   `json:"grant"`
	}
	if err := json.Unmarshal(raw, &cfg); err != nil {
		t.Fatal(err)
	}
	selected := cfg.Endpoints
	if endpoint != "all" {
		selected = nil
		for _, candidate := range cfg.Endpoints {
			if candidate.URL == endpoint {
				selected = append(selected, candidate)
				break
			}
		}
	}
	if len(selected) == 0 || cfg.Grant == "" {
		t.Fatalf("live cache endpoint %q or signed grant is absent", endpoint)
	}
	hostID := strings.TrimSpace(os.Getenv("PT_TEST_CACHE_HOST_ID"))
	if hostID == "" {
		hostID = "host_allen_pr650_live"
	}
	client, err := regionalcache.NewClient(regionalcache.Config{
		Endpoints:      selected,
		BearerToken:    cfg.Grant,
		HostID:         hostID,
		RequestTimeout: 200 * time.Millisecond,
		FillTimeout:    2 * time.Second,
		SlowThreshold:  100 * time.Millisecond,
	})
	if err != nil {
		t.Fatal(err)
	}
	client.SetVerifier(DecodeVerifyEncodedChunk)
	t.Cleanup(client.Close)
	return client
}

func durationSummary(samples []time.Duration) string {
	if len(samples) == 0 {
		return "disabled"
	}
	sorted := append([]time.Duration(nil), samples...)
	sort.Slice(sorted, func(i, j int) bool { return sorted[i] < sorted[j] })
	percentile := func(p float64) time.Duration {
		return sorted[int(float64(len(sorted)-1)*p+0.5)]
	}
	return "p50=" + percentile(.50).String() + " p95=" + percentile(.95).String() + " p99=" + percentile(.99).String()
}

// buildTestBlob writes unique random chunks so a real-bucket run can safely
// remove every exact object it created without risking a pre-existing shared
// chunk. The requested size still exercises full and tail-chunk boundaries.
func buildTestBlob(path string, size int64) error {
	f, err := os.Create(path)
	if err != nil {
		return err
	}
	defer f.Close()
	for written := int64(0); written < size; {
		n := int64(ChunkSize)
		if remaining := size - written; remaining < n {
			n = remaining
		}
		chunk := make([]byte, int(n))
		if _, err := rand.Read(chunk); err != nil {
			return err
		}
		if _, err := f.Write(chunk); err != nil {
			return err
		}
		written += n
	}
	return nil
}

func randBytes(n int) []byte {
	b := make([]byte, n)
	_, _ = rand.Read(b)
	return b
}
