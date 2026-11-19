package volimg

import (
	"context"
	"math/rand"
	"net/http"
	"net/http/httptest"
	"net/url"
	"sync/atomic"
	"testing"
	"time"

	"github.com/minio/minio-go/v7"
	"github.com/minio/minio-go/v7/pkg/credentials"
)

// A format 2 receiver on another host, which a sync brought a writer's file
// into, stores none of the file's chunks again: each host has its own store
// (its own known set) over one bucket, and the org's catalog names the
// writer's packs.
func TestChunkedSyncedCopyOnAnotherHostStoresNoChunks(t *testing.T) {
	const nBlocks = 16
	fake := &fakeS3{objs: map[string][]byte{}, mod: map[string]time.Time{}}
	var putBytes atomic.Int64
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPut && r.Header.Get("X-Amz-Copy-Source") == "" {
			putBytes.Add(max(r.ContentLength, 0))
		}
		fake.ServeHTTP(w, r)
	}))
	t.Cleanup(srv.Close)
	host := func() *S3Store {
		u, _ := url.Parse(srv.URL)
		mc, err := minio.New(u.Host, &minio.Options{Creds: credentials.NewStaticV4("k", "secretsecret", ""), Region: "us-east-1",
			BucketLookup: minio.BucketLookupPath})
		if err != nil {
			t.Fatal(err)
		}
		return NewS3Store(S3Config{Client: mc, Bucket: "bkt", Root: "vol", Parallelism: 4})
	}
	cat := newMemCatalog()
	img := make([]byte, (nBlocks+1)*BlockSize)
	rand.New(rand.NewSource(9)).Read(img[BlockSize:])
	shas := map[int64]SHA{}
	var blocks []int64
	for blk := int64(1); blk <= nBlocks; blk++ {
		shas[blk] = Sum(img[blk*BlockSize : (blk+1)*BlockSize])
		blocks = append(blocks, blk)
	}
	file := FileExtents{Ino: 12, Extents: []Extent{{FileOff: 0, ImageOff: BlockSize, Len: nBlocks * BlockSize}}}
	write := func(st *S3Store, upload string) ChunkedResult {
		t.Helper()
		res, err := WriteChunked(context.Background(), ChunkedWrite{
			Org: "org", VolumeID: "vol", Upload: upload, Store: st, Catalog: cat, Shas: shas, Logf: testLogf(t),
			Plan: ChunkPlanIn{
				Blocks: blocks, Files: []FileExtents{file},
				Read:  func(off int64, p []byte) error { copy(p, img[off:]); return nil },
				Dirty: func(int64) bool { return true },
				Base:  func(int64) (*Recipe, error) { return nil, nil },
			},
		})
		if err != nil {
			t.Fatal(err)
		}
		return res
	}
	a := write(host(), "vc_writer")
	aBytes := putBytes.Swap(0)
	b := write(host(), "vc_receiver")
	bBytes := putBytes.Load()
	t.Logf("writer PUT %d bytes (%d new chunks); receiver PUT %d bytes (%d new, %d dedup)",
		aBytes, a.NewChunks, bBytes, b.NewChunks, b.DedupChunks)
	if aBytes < nBlocks*BlockSize/2 {
		t.Fatalf("the writer stored %d bytes of a %d-byte file", aBytes, nBlocks*BlockSize)
	}
	if b.NewChunks != 0 || bBytes > 256<<10 {
		t.Fatalf("the receiver stored %d chunks (%d bytes) again", b.NewChunks, bBytes)
	}
}
