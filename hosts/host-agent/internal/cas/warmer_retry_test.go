package cas

import (
	"context"
	"net/http"
	"net/http/httptest"
	"net/url"
	"sync/atomic"
	"testing"

	"github.com/minio/minio-go/v7"
	"github.com/minio/minio-go/v7/pkg/credentials"
)

// The S3 client sends a request at most twice, so a warm's manifest GET
// retries in rounds of its own: a bucket that answers SlowDown for a few
// requests is ridden out instead of failing the warm until the next
// heartbeat.
func TestWarmerManifestGetRidesOutThrottling(t *testing.T) {
	const prefix = "test-prefix"
	fake := &fakeS3{bucket: "cas-test", objs: map[string][]byte{}}
	key := ManifestKey(prefix, "tpl-warm-retry")
	publishSmallChunks(t, fake, prefix, key, 0x3D, 2, 512)
	var refused atomic.Int64
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet && r.URL.Path == "/cas-test/"+key && refused.Add(1) <= 3 {
			w.Header().Set("Content-Type", "application/xml")
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte(`<?xml version="1.0" encoding="UTF-8"?><Error><Code>SlowDown</Code><Message>Please reduce your request rate.</Message></Error>`))
			return
		}
		fake.ServeHTTP(w, r)
	}))
	t.Cleanup(srv.Close)
	u, err := url.Parse(srv.URL)
	if err != nil {
		t.Fatal(err)
	}
	mc, err := minio.New(u.Host, &minio.Options{
		Creds:        credentials.NewStaticV4("test", "testtest", ""),
		Region:       "us-east-1",
		BucketLookup: minio.BucketLookupPath,
	})
	if err != nil {
		t.Fatal(err)
	}
	prev := LocalChunkDir
	LocalChunkDir = t.TempDir()
	t.Cleanup(func() { LocalChunkDir = prev })
	w := NewWarmerWithMaterializer(mc, "cas-test", nil, NewMaterializer(mc, "cas-test", prefix))
	if err := w.warmOne(context.Background(), WarmTarget{TemplateID: "tpl-warm-retry", ManifestS3Key: key}); err != nil {
		t.Fatalf("a manifest GET throttled 3 times failed the warm: %v", err)
	}
	if n := refused.Load(); n < 4 {
		t.Fatalf("manifest GETs = %d, want the 3 refused and one more", n)
	}
}
