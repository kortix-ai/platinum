//go:build linux

package vold

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"math/rand"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/minio/minio-go/v7"
	"github.com/minio/minio-go/v7/pkg/credentials"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// bucketS3 is one bucket of S3 that several hosts' stores share: PUT, HEAD
// and GET, counting the bytes PUT and the HEADs.
type bucketS3 struct {
	mu       sync.Mutex
	objs     map[string][]byte
	putBytes int64
	puts     int
	heads    int
}

func (f *bucketS3) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	parts := strings.SplitN(strings.TrimPrefix(r.URL.Path, "/"), "/", 2)
	if len(parts) < 2 {
		w.WriteHeader(http.StatusOK) // bucket-level probes
		return
	}
	key := parts[1]
	f.mu.Lock()
	defer f.mu.Unlock()
	switch r.Method {
	case http.MethodPut:
		b, err := io.ReadAll(r.Body)
		if err != nil {
			http.Error(w, "incomplete PUT body", http.StatusBadRequest)
			return
		}
		if strings.HasPrefix(r.Header.Get("X-Amz-Content-Sha256"), "STREAMING-") {
			if b, err = unchunkS3(b); err != nil {
				http.Error(w, "incomplete streaming PUT", http.StatusBadRequest)
				return
			}
		}
		f.objs[key] = b
		f.putBytes += int64(len(b))
		f.puts++
		w.Header().Set("ETag", `"x"`)
		w.WriteHeader(http.StatusOK)
	case http.MethodHead, http.MethodGet:
		if r.Method == http.MethodHead {
			f.heads++
		}
		b, ok := f.objs[key]
		if !ok {
			w.Header().Set("Content-Type", "application/xml")
			w.WriteHeader(http.StatusNotFound)
			_, _ = io.WriteString(w, `<Error><Code>NoSuchKey</Code><Message>no</Message></Error>`)
			return
		}
		w.Header().Set("Last-Modified", time.Now().UTC().Format(http.TimeFormat))
		w.Header().Set("ETag", `"x"`)
		w.Header().Set("Content-Length", strconv.Itoa(len(b)))
		w.WriteHeader(http.StatusOK)
		if r.Method == http.MethodGet {
			_, _ = w.Write(b)
		}
	default:
		w.WriteHeader(http.StatusMethodNotAllowed)
	}
}

func (f *bucketS3) counts() (int64, int, int) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.putBytes, f.puts, f.heads
}

// unchunkS3 strips the aws-chunked framing of a streaming-signed PUT body.
func unchunkS3(b []byte) ([]byte, error) {
	var out []byte
	for len(b) > 0 {
		i := bytes.Index(b, []byte("\r\n"))
		if i < 0 {
			return nil, io.ErrUnexpectedEOF
		}
		hdr, _, _ := strings.Cut(string(b[:i]), ";")
		n, err := strconv.ParseInt(hdr, 16, 64)
		if err != nil || n < 0 {
			return nil, fmt.Errorf("invalid streaming chunk length %q", hdr)
		}
		if n == 0 {
			return out, nil
		}
		b = b[i+2:]
		if len(b) < 2 || n > int64(len(b)-2) || string(b[n:n+2]) != "\r\n" {
			return nil, io.ErrUnexpectedEOF
		}
		out = append(out, b[:n]...)
		b = b[n+2:]
	}
	return nil, io.ErrUnexpectedEOF
}

// hostStore is one host's store (its own known set) over the shared bucket.
func hostStore(t *testing.T, srv *httptest.Server) *volimg.S3Store {
	t.Helper()
	u, _ := url.Parse(srv.URL)
	mc, err := minio.New(u.Host, &minio.Options{Creds: credentials.NewStaticV4("k", "secretsecret", ""), Region: "us-east-1",
		BucketLookup: minio.BucketLookupPath})
	if err != nil {
		t.Fatal(err)
	}
	return volimg.NewS3Store(volimg.S3Config{Client: mc, Bucket: "bkt", Root: "vol", Parallelism: 4, BlockCache: -1})
}

// A drive mount on another host that a sync brought head's file into stores
// none of the file's blocks again: the writer's commit stored them, and the
// receiver checks storage for each instead of PUTting it blind. A block of
// its own is still PUT, and so is a block head names that storage no longer
// holds.
func TestSyncedBlocksAreNotUploadedAgain(t *testing.T) {
	const nBlocks = 16
	const size = (nBlocks + 4) * BlockSize
	ctx := context.Background()
	fake := &bucketS3{objs: map[string][]byte{}}
	srv := httptest.NewServer(fake)
	t.Cleanup(srv.Close)

	// Host A writes a 16 MiB file and commits it.
	a, _, _ := newFastMount(t, size, true)
	a.d.cfg.Store = hostStore(t, srv)
	file := make([]byte, nBlocks*BlockSize)
	rand.New(rand.NewSource(7)).Read(file)
	if err := a.writeAt(ctx, file, BlockSize); err != nil {
		t.Fatal(err)
	}
	if _, err := a.commitEpoch(ctx, takeEpoch(t, a)); err != nil {
		t.Fatal(err)
	}
	aBytes, _, _ := fake.counts()
	if aBytes < nBlocks*BlockSize {
		t.Fatalf("the writer stored %d bytes of a %d-byte file", aBytes, nBlocks*BlockSize)
	}
	head := a.ls.Load().base

	// Storage loses one of head's blocks (a sweep, a lifecycle rule).
	lost := blockAt(t, head, 5)
	fake.mu.Lock()
	for k := range fake.objs {
		if strings.HasSuffix(k, lost.String()) {
			delete(fake.objs, k)
		}
	}
	fake.mu.Unlock()

	// Host B's sync names head's blocks under the file, copies it in at the
	// same place, and its guest writes one block of its own.
	b, _, _ := newFastMount(t, size, true)
	b.d.cfg.Store = hostStore(t, srv)
	b.FromHead(blocksOf(t, head)[1 : nBlocks+1])
	b.Adopt([]AdoptEntry{{Path: "big.bin", Vid: "v1", Size: int64(len(file)), MtimeMs: 1}})
	if err := b.writeAt(ctx, file, BlockSize); err != nil {
		t.Fatal(err)
	}
	own := make([]byte, BlockSize)
	rand.New(rand.NewSource(8)).Read(own)
	if err := b.writeAt(ctx, own, (nBlocks+2)*BlockSize); err != nil {
		t.Fatal(err)
	}
	p0, n0, h0 := fake.counts()
	if _, err := b.commitEpoch(ctx, takeEpoch(t, b)); err != nil {
		t.Fatal(err)
	}
	p1, n1, h1 := fake.counts()
	t.Logf("writer PUT %d bytes; receiver PUT %d bytes in %d PUTs, %d HEADs", aBytes, p1-p0, n1-n0, h1-h0)
	if got, want := p1-p0, int64(2*BlockSize); got > want+64<<10 {
		t.Fatalf("the receiver PUT %d bytes, want ~%d (its own block and the lost one)", got, want)
	}
	for _, sha := range []Sha{lost, sum(own)} {
		fake.mu.Lock()
		found := false
		for k := range fake.objs {
			if strings.HasSuffix(k, sha.String()) {
				found = true
			}
		}
		fake.mu.Unlock()
		if !found {
			t.Fatalf("block %s is not in storage after the receiver's commit", sha)
		}
	}
}
