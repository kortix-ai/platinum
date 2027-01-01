package metad

import (
	"encoding/xml"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// fakeS3: in-memory bucket honoring If-None-Match: *, ranged GETs, HEAD
// with Last-Modified, server-side copy, DELETE and ListObjectsV2, with
// injectable 503s. Keys are the URL path (/bucket/key).
type fakeS3 struct {
	mu    sync.Mutex
	objs  map[string][]byte
	mtime map[string]time.Time
	fail  atomic.Int32 // fail the next N requests with 503
	down  atomic.Bool  // fail everything
	puts  atomic.Int32
	// packGets, packGetBytes: GETs of pack objects (piece reads) and their bytes
	packGets     atomic.Int32
	packGetBytes atomic.Int64
	putBytes     atomic.Int64 // bytes of every object PUT (copies excluded)
	p412         atomic.Int32
	authBad      atomic.Int32
	reject       atomic.Bool  // answer every PUT with a non-transient 400
	hang         atomic.Int32 // hold the next N requests without answering (the store's 30 s stalls)
	// beforeDelete, when set, runs (unlocked) before a DELETE is applied
	beforeDelete func(key string)
	now          time.Time // mtime of new objects (zero: the real clock)
	// putDelay: each object PUT takes this long first (a remote store's
	// latency), outside the lock so PUTs overlap
	putDelay time.Duration
	url      string
}

func (f *fakeS3) setNow(t time.Time) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.now = t
}

func (f *fakeS3) clock() time.Time {
	if f.now.IsZero() {
		return time.Now()
	}
	return f.now
}

func newFakeS3(t *testing.T) (*fakeS3, string) {
	f := &fakeS3{objs: map[string][]byte{}, mtime: map[string]time.Time{}}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasPrefix(r.Header.Get("Authorization"), "AWS4-HMAC-SHA256 Credential=AK/") || r.Header.Get("x-amz-content-sha256") == "" {
			f.authBad.Add(1)
			w.WriteHeader(403)
			return
		}
		if strings.Count(r.URL.Path, "/") > 1 && r.Method != http.MethodHead && f.hang.Add(-1) >= 0 {
			select { // longer than any attempt the tests allow
			case <-r.Context().Done():
			case <-time.After(3 * time.Second):
			}
			w.WriteHeader(503)
			return
		}
		if f.down.Load() || f.fail.Add(-1) >= 0 {
			w.WriteHeader(503)
			return
		}
		key := r.URL.Path
		if r.Method == http.MethodPut && f.putDelay > 0 && strings.Count(key, "/") > 1 {
			time.Sleep(f.putDelay)
		}
		if r.Method == http.MethodDelete && f.beforeDelete != nil {
			f.beforeDelete(key)
		}
		// an object's body is read and checked before the lock, so PUTs
		// in flight overlap as they do on a real store
		var body []byte
		var bodyOK bool
		if r.Method == http.MethodPut && r.Header.Get("x-amz-copy-source") == "" {
			body, _ = io.ReadAll(r.Body)
			bodyOK = shaHex(body) == r.Header.Get("x-amz-content-sha256")
		}
		f.mu.Lock()
		defer f.mu.Unlock()
		bucket := strings.Count(key, "/") == 1
		switch r.Method {
		case http.MethodPut:
			if bucket {
				return
			}
			if f.reject.Load() {
				w.WriteHeader(400)
				return
			}
			if _, ok := f.objs[key]; ok && r.Header.Get("If-None-Match") == "*" {
				f.p412.Add(1)
				w.WriteHeader(412)
				return
			}
			if src := r.Header.Get("x-amz-copy-source"); src != "" {
				u, _ := url.PathUnescape(src)
				b, ok := f.objs[u]
				if !ok {
					w.WriteHeader(404)
					fmt.Fprint(w, "<Error><Code>NoSuchKey</Code></Error>")
					return
				}
				f.objs[key] = b
				f.mtime[key] = f.clock()
				fmt.Fprint(w, "<CopyObjectResult></CopyObjectResult>")
				return
			}
			b := body
			if !bodyOK {
				w.WriteHeader(400)
				return
			}
			f.objs[key] = b
			f.mtime[key] = f.clock()
			f.puts.Add(1)
			f.putBytes.Add(int64(len(b)))
		case http.MethodDelete:
			delete(f.objs, key)
			delete(f.mtime, key)
			w.WriteHeader(204)
		case http.MethodGet, http.MethodHead:
			if bucket {
				if r.Method == http.MethodGet && r.URL.Query().Get("list-type") == "2" {
					f.listLocked(w, strings.TrimPrefix(key, "/")+"/", r.URL.Query())
				}
				return
			}
			b, ok := f.objs[key]
			if !ok {
				w.WriteHeader(404)
				return
			}
			w.Header().Set("Last-Modified", f.mtime[key].UTC().Format(http.TimeFormat))
			if r.Method == http.MethodHead {
				w.Header().Set("Content-Length", strconv.Itoa(len(b)))
				return
			}
			if rg := r.Header.Get("Range"); rg != "" {
				rg = strings.TrimPrefix(rg, "bytes=")
				if strings.HasPrefix(rg, "-") {
					n, _ := strconv.Atoi(rg[1:])
					b = b[max(0, len(b)-n):]
				} else {
					p := strings.SplitN(rg, "-", 2)
					a, _ := strconv.Atoi(p[0])
					e, _ := strconv.Atoi(p[1])
					if a >= len(b) {
						w.WriteHeader(416)
						return
					}
					b = b[a:min(e+1, len(b))]
				}
				w.WriteHeader(206)
			}
			if strings.Contains(key, "/packs/") {
				f.packGets.Add(1)
				f.packGetBytes.Add(int64(len(b)))
			}
			w.Write(b)
		}
	}))
	t.Cleanup(srv.Close)
	f.url = srv.URL
	return f, srv.URL
}

func (f *fakeS3) listLocked(w http.ResponseWriter, bucketPath string, q url.Values) {
	type obj struct {
		Key          string `xml:"Key"`
		Size         int64  `xml:"Size"`
		LastModified string `xml:"LastModified"`
	}
	var out struct {
		XMLName     xml.Name `xml:"ListBucketResult"`
		Contents    []obj    `xml:"Contents"`
		IsTruncated bool     `xml:"IsTruncated"`
		Next        string   `xml:"NextContinuationToken,omitempty"`
	}
	var keys []string
	for k := range f.objs {
		rel := strings.TrimPrefix(k, "/"+bucketPath)
		if strings.HasPrefix(k, "/"+bucketPath) && strings.HasPrefix(rel, q.Get("prefix")) && rel > q.Get("continuation-token") {
			keys = append(keys, k)
		}
	}
	sort.Strings(keys)
	page := 3 // small pages: the tests cover continuation
	if len(keys) > page {
		keys, out.IsTruncated = keys[:page], true
	}
	for _, k := range keys {
		rel := strings.TrimPrefix(k, "/"+bucketPath)
		out.Contents = append(out.Contents, obj{rel, int64(len(f.objs[k])), f.mtime[k].UTC().Format(time.RFC3339Nano)})
		out.Next = rel
	}
	xml.NewEncoder(w).Encode(out)
}

// The metadata store of the tests' chunk stores, one per fake bucket (so a
// store restarted over the same bucket keeps its recipe rows), and the key
// prefix its rows are under.
// count: chunks stored (recipes, plus loose objects of the old layout).
func (f *fakeS3) count() int {
	return f.countKind("recipes") + f.countKind("chunks")
}

// countKind: objects under the store prefix's kind/ (e.g. "packs",
// "trash/packs").
func (f *fakeS3) countKind(kind string) int { return f.countUnder("t/" + kind + "/") }

// countUnder: objects whose key starts with pre (bucket relative).
func (f *fakeS3) countUnder(pre string) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	n := 0
	for k := range f.objs {
		if strings.HasPrefix(k, "/bkt/"+pre) {
			n++
		}
	}
	return n
}

// age moves every object's mtime back by d (a sweep's trash window).
func (f *fakeS3) age(d time.Duration) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for k, t := range f.mtime {
		f.mtime[k] = t.Add(-d)
	}
}

func (f *fakeS3) has(key string) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	_, ok := f.objs["/bkt/"+key]
	return ok
}
