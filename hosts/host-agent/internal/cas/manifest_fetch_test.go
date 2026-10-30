package cas

import (
	"bytes"
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"sync/atomic"
	"testing"

	"github.com/minio/minio-go/v7"
	"github.com/minio/minio-go/v7/pkg/credentials"
)

func TestManifestFetchPreservesBodyAndRejectsIncompleteObjects(t *testing.T) {
	payload := bytes.Repeat([]byte("manifest-body-boundary\n"), 32768)
	for _, test := range []struct {
		name     string
		declared int64
		body     []byte
		chunked  bool
		refused  bool
	}{
		{name: "declared", declared: int64(len(payload)), body: payload},
		{name: "chunked", body: payload, chunked: true},
		{name: "truncated", declared: int64(len(payload)), body: payload[:17], refused: true},
		{name: "oversize-header", declared: maxManifestBytes + 1, body: []byte("x"), refused: true},
	} {
		t.Run(test.name, func(t *testing.T) {
			var gets, heads atomic.Int64
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method == http.MethodHead {
					heads.Add(1)
					w.WriteHeader(http.StatusMethodNotAllowed)
					return
				}
				if r.Method != http.MethodGet || r.URL.Path != "/cas-test/manifest.json" {
					w.WriteHeader(http.StatusNotFound)
					return
				}
				gets.Add(1)
				w.Header().Set("ETag", `"manifest"`)
				w.Header().Set("Last-Modified", "Thu, 29 Oct 2026 00:00:00 GMT")
				if test.chunked {
					w.(http.Flusher).Flush()
				} else {
					w.Header().Set("Content-Length", fmt.Sprint(test.declared))
				}
				_, _ = w.Write(test.body)
			}))
			defer server.Close()
			endpoint, err := url.Parse(server.URL)
			if err != nil {
				t.Fatal(err)
			}
			client, err := minio.New(endpoint.Host, &minio.Options{
				Creds:  credentials.NewStaticV4("test", "testtest", ""),
				Region: "us-east-1", BucketLookup: minio.BucketLookupPath,
			})
			if err != nil {
				t.Fatal(err)
			}
			materializer := NewMaterializer(client, "cas-test", "")
			body, err := materializer.fetchManifestOnce(context.Background(), "cas-test", "manifest.json")
			if test.refused {
				if err == nil || body != nil {
					t.Fatalf("incomplete/oversized manifest accepted: len=%d err=%v", len(body), err)
				}
			} else if err != nil || !bytes.Equal(body, payload) {
				t.Fatalf("manifest bytes lost or altered: len=%d err=%v", len(body), err)
			}
			if gets.Load() != 1 || heads.Load() != 0 {
				t.Fatalf("one manifest fetch added network requests: GET=%d HEAD=%d", gets.Load(), heads.Load())
			}
		})
	}
}
