package main

import (
	"bytes"
	"crypto/md5"
	"encoding/hex"
	"fmt"
	"hash/crc32"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/minio/minio-go/v7/pkg/signer"
)

type fakeObject struct {
	body []byte
	etag string
}

// fakeUpstream stands in for Scaleway S3. It records every request it is
// handed, which is how the tests prove both that a pass-through reached the
// provider and that a cache hit did not.
type fakeUpstream struct {
	*httptest.Server
	mu       sync.Mutex
	objects  map[string]fakeObject
	requests []*http.Request
	bodies   []string
	gets     atomic.Int64
	// handler, when set, answers instead of the object table.
	handler func(http.ResponseWriter, *http.Request) bool
}

func newFakeUpstream(t *testing.T) *fakeUpstream {
	t.Helper()
	u := &fakeUpstream{objects: map[string]fakeObject{}}
	u.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		u.mu.Lock()
		u.requests = append(u.requests, r.Clone(r.Context()))
		u.bodies = append(u.bodies, string(body))
		handler := u.handler
		object, known := u.objects[r.URL.Path]
		u.mu.Unlock()
		if handler != nil && handler(w, r) {
			return
		}
		switch r.Method {
		case http.MethodGet, http.MethodHead:
			u.gets.Add(1)
			if !known {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			if match := r.Header.Get("If-None-Match"); match != "" && normalizeETag(match) == object.etag {
				w.Header().Set("ETag", `"`+object.etag+`"`)
				w.WriteHeader(http.StatusNotModified)
				return
			}
			// If-Match and Range, because a real provider implements both and
			// the node's whole design for them is "the provider decides". A
			// fake that ignored them made every such request look like a plain
			// 200 with a full body, which is precisely the answer a broken
			// proxy would give — so the tests could not tell the two apart.
			if match := r.Header.Get("If-Match"); match != "" && normalizeETag(match) != object.etag {
				w.WriteHeader(http.StatusPreconditionFailed)
				return
			}
			if spec := r.Header.Get("Range"); spec != "" {
				start, length, ok := parseSingleRange(spec, int64(len(object.body)))
				if !ok {
					// A multi-range is answered with the whole object here, as
					// S3 itself does; anything unsatisfiable is a 416.
					if strings.HasPrefix(spec, "bytes=") && !strings.Contains(spec, ",") {
						w.Header().Set("Content-Range", fmt.Sprintf("bytes */%d", len(object.body)))
						w.WriteHeader(http.StatusRequestedRangeNotSatisfiable)
						return
					}
				} else {
					w.Header().Set("ETag", `"`+object.etag+`"`)
					w.Header().Set("Content-Type", "application/octet-stream")
					w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", start, start+length-1, len(object.body)))
					w.Header().Set("Content-Length", strconv.FormatInt(length, 10))
					w.WriteHeader(http.StatusPartialContent)
					if r.Method == http.MethodGet {
						_, _ = w.Write(object.body[start : start+length])
					}
					return
				}
			}
			w.Header().Set("ETag", `"`+object.etag+`"`)
			w.Header().Set("Content-Type", "application/octet-stream")
			w.Header().Set("Content-Length", strconv.Itoa(len(object.body)))
			w.WriteHeader(http.StatusOK)
			if r.Method == http.MethodGet {
				_, _ = w.Write(object.body)
			}
		default:
			// A real provider APPLIES an accepted mutation. The fake used to
			// answer 201 and leave its object table untouched, which meant a
			// test could not tell a node that invalidated a stale entry from
			// one that did not: the re-read returned the pre-write bytes
			// either way, from here.
			u.mu.Lock()
			switch r.Method {
			case http.MethodPut, http.MethodPost, http.MethodPatch:
				sum := md5.Sum(body)
				u.objects[r.URL.Path] = fakeObject{body: body, etag: hex.EncodeToString(sum[:])}
			case http.MethodDelete:
				delete(u.objects, r.URL.Path)
			}
			u.mu.Unlock()
			w.Header().Set("X-Upstream-Answered", r.Method)
			w.Header().Set("ETag", `"upstream-mutation"`)
			w.WriteHeader(http.StatusCreated)
			_, _ = io.WriteString(w, "upstream says "+r.Method)
		}
	}))
	t.Cleanup(u.Close)
	return u
}

func (u *fakeUpstream) put(path string, body []byte) string {
	sum := md5.Sum(body)
	etag := hex.EncodeToString(sum[:])
	u.mu.Lock()
	u.objects[path] = fakeObject{body: body, etag: etag}
	u.mu.Unlock()
	return etag
}

// putWithETag installs bytes under an ETag the caller chooses. This is the
// metadata-restore scenario in a single call: the same key, the same ETag,
// different bytes.
func (u *fakeUpstream) putWithETag(path string, body []byte, etag string) {
	u.mu.Lock()
	u.objects[path] = fakeObject{body: body, etag: etag}
	u.mu.Unlock()
}

func (u *fakeUpstream) methods() []string {
	u.mu.Lock()
	defer u.mu.Unlock()
	out := make([]string, 0, len(u.requests))
	for _, r := range u.requests {
		out = append(out, r.Method)
	}
	return out
}

type rig struct {
	t        *testing.T
	proxy    *proxy
	store    *store
	upstream *fakeUpstream
	cfg      *config
	server   *httptest.Server
	free     atomic.Int64
	total    atomic.Int64
}

func newRig(t *testing.T) *rig {
	t.Helper()
	upstream := newFakeUpstream(t)
	cfg := &config{
		root:             t.TempDir(),
		capacityBytes:    1 << 20,
		minFreeBytes:     1 << 20,
		maxObjectBytes:   1 << 18,
		highWatermark:    0.85,
		lowWatermark:     0.75,
		revalidateTTL:    300,
		upstreamEndpoint: upstream.URL,
		upstreamRegion:   "fr-par",
		upstream:         credential{AccessKey: "UPSTREAMKEY", SecretKey: "upstream-secret-value"},
		local:            credential{AccessKey: "LOCALKEY", SecretKey: "local-secret-value"},
		nodeID:           "snode_testnode01",
	}
	s, err := newStore(cfg)
	if err != nil {
		t.Fatalf("newStore: %v", err)
	}
	r := &rig{t: t, store: s, upstream: upstream, cfg: cfg}
	r.free.Store(1 << 30)
	r.total.Store(4 << 30)
	s.statfs = func(string) (fsStats, error) {
		return fsStats{TotalBytes: r.total.Load(), FreeBytes: r.free.Load(), TotalInodes: 1 << 20, FreeInodes: 1 << 19}, nil
	}
	// Purge synchronously so a test can assert on the filesystem straight
	// after a generation bump.
	s.purgeDir = func(dir string) { _ = os.RemoveAll(dir) }
	s.refreshFilesystem()

	p, err := newProxy(cfg, s)
	if err != nil {
		t.Fatalf("newProxy: %v", err)
	}
	r.proxy = p
	r.server = httptest.NewServer(p.Handler())
	t.Cleanup(r.server.Close)
	return r
}

// do signs a request with the LOCAL caller identity and sends it to the node.
func (r *rig) do(method, path string, body []byte) *http.Response {
	r.t.Helper()
	var reader io.Reader
	if body != nil {
		reader = bytes.NewReader(body)
	}
	req, err := http.NewRequest(method, r.server.URL+path, reader)
	if err != nil {
		r.t.Fatalf("new request: %v", err)
	}
	if body != nil {
		req.ContentLength = int64(len(body))
	}
	req.Header.Set("X-Amz-Content-Sha256", "UNSIGNED-PAYLOAD")
	signed := signer.SignV4(*req, r.cfg.local.AccessKey, r.cfg.local.SecretKey, "", r.cfg.upstreamRegion)
	resp, err := http.DefaultClient.Do(signed)
	if err != nil {
		r.t.Fatalf("%s %s: %v", method, path, err)
	}
	return resp
}

func (r *rig) get(path string) (int, []byte, http.Header) {
	r.t.Helper()
	resp := r.do(http.MethodGet, path, nil)
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		r.t.Fatalf("read body: %v", err)
	}
	return resp.StatusCode, body, resp.Header
}

// localFileCount counts every regular file under the cache root. A
// pass-through test asserts this never moves.
// waitAdmitted blocks until the proxy has published `n` cache entries.
//
// A GET commits its spool AFTER the client already holds the whole body
// (proxy.go writes the response, then calls spool.Commit), which is deliberate:
// a commit must never be mistaken for a response the client did not receive.
// The consequence is that `r.get()` can return before the entry is visible, so
// a test that reads again immediately races the commit and sees a miss. That
// race is in the test's assumption, not in the server: production simply misses
// a cache hit it could have had, which costs latency and nothing else.
func (r *rig) waitAdmitted(n uint64) {
	r.t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if r.proxy.metrics.admitted.Load() >= n {
			return
		}
		time.Sleep(time.Millisecond)
	}
	r.t.Fatalf("cache never admitted %d entries (admitted=%d)", n, r.proxy.metrics.admitted.Load())
}

func (r *rig) localFileCount() int {
	count := 0
	_ = filepath.WalkDir(r.cfg.root, func(_ string, d os.DirEntry, err error) error {
		if err == nil && d != nil && !d.IsDir() {
			count++
		}
		return nil
	})
	return count
}

func (r *rig) advance(d time.Duration) {
	base := time.Now().Add(d)
	r.store.now = func() time.Time { return base }
}

// chunkKey turns a readable test name into a REAL JuiceFS slice-block key —
// chunks/<id/1000/1000>/<id/1000>/<id>_<index>_<length> — which, together with
// the content-addressed CAS form, is the only shape this node admits to its
// cache.
//
// A test whose subject is the cache MUST use one. `/bucket/some-name` is not an
// immutable object: it is proxied uncached, so a cache test written against one
// passes while proving nothing. That is exactly how the earlier fixtures read.
func chunkKey(name string) string {
	id := int(crc32.ChecksumIEEE([]byte(name)) % 1_000_000_000)
	return fmt.Sprintf("/juicefs/chunks/%d/%d/%d_0_1024", id/1_000_000, id/1_000, id)
}

// failNextWrite makes the fake provider refuse exactly one mutating request,
// which is how a test tells a mutation the provider ACCEPTED from one it did
// not.
func (u *fakeUpstream) failNextWrite() {
	u.mu.Lock()
	defer u.mu.Unlock()
	u.handler = func(w http.ResponseWriter, r *http.Request) bool {
		switch r.Method {
		case http.MethodGet, http.MethodHead:
			return false
		}
		u.mu.Lock()
		u.handler = nil
		u.mu.Unlock()
		w.WriteHeader(http.StatusForbidden)
		return true
	}
}

// cachedBodies / cachedMeta name the on-disk halves of every cache entry, so a
// test can corrupt or edit one the way a failing disk would.
func (r *rig) cachedFiles(suffix string) []string {
	var out []string
	_ = filepath.WalkDir(r.cfg.root, func(path string, d os.DirEntry, err error) error {
		if err == nil && d != nil && !d.IsDir() && strings.HasSuffix(path, suffix) {
			out = append(out, path)
		}
		return nil
	})
	return out
}

func (r *rig) cachedBodies() []string { return r.cachedFiles(".bin") }
func (r *rig) cachedMeta() []string   { return r.cachedFiles(".json") }
