package main

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
)

// fakeVol serves the public files API of one volume from memory, as the
// control plane answers it: a shared volume (live, stamps, versions,
// writes) or a block volume (one commit, read-only here). Every state it
// ever had stays readable at its stamp, so reads "at" a stamp are exact.
type fakeVol struct {
	mu      sync.Mutex
	typ     string // sharedfs | block
	stamps  []string
	states  map[string]map[string]*fent // stamp -> path -> entry
	nextVer int
	pageMax int
	roKey   bool // the key may only read
	gone    map[string]bool
	fail429 atomic.Int64

	reads, puts, lists, heads atomic.Int64
	s3                        bool // serves the S3 API's multipart upload
	parts                     map[string]map[int][]byte
	partPuts                  atomic.Int64
	calls                     []string // method + route of every write
}

type fent struct {
	typ     string
	data    []byte
	mode    uint32
	mtime   int64
	version string
	target  string
}

func newFakeVol(typ string) *fakeVol {
	f := &fakeVol{typ: typ, states: map[string]map[string]*fent{}, pageMax: 1000, gone: map[string]bool{}}
	f.commit(map[string]*fent{"/": {typ: "dir", mode: 0o755}})
	return f
}

// commit records a new state and returns its stamp.
func (f *fakeVol) commit(st map[string]*fent) string {
	s := fmt.Sprintf("%020x", len(f.stamps)+1)
	if f.typ == "block" {
		s = fmt.Sprintf("vc_%04d", len(f.stamps)+1)
	}
	f.stamps = append(f.stamps, s)
	f.states[s] = st
	return s
}

func (f *fakeVol) head() string { return f.stamps[len(f.stamps)-1] }

// edit copies the head state, applies fn, and commits it (the caller holds mu).
func (f *fakeVol) edit(fn func(st map[string]*fent) error) (string, error) {
	cur := f.states[f.head()]
	st := make(map[string]*fent, len(cur))
	for k, v := range cur {
		st[k] = v
	}
	if err := fn(st); err != nil {
		return "", err
	}
	return f.commit(st), nil
}

// Set writes a file from "another machine".
func (f *fakeVol) Set(p, body string) string {
	f.mu.Lock()
	defer f.mu.Unlock()
	s, _ := f.edit(func(st map[string]*fent) error {
		f.mkdirs(st, path.Dir(p))
		f.nextVer++
		st[p] = &fent{typ: "file", data: []byte(body), mode: 0o644, mtime: 1000, version: fmt.Sprintf("v%d", f.nextVer)}
		return nil
	})
	return s
}

func (f *fakeVol) Del(p string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.edit(func(st map[string]*fent) error {
		for k := range st {
			if k == p || strings.HasPrefix(k, p+"/") {
				delete(st, k)
			}
		}
		return nil
	})
}

func (f *fakeVol) Get(p string) (string, bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	e := f.states[f.head()][p]
	if e == nil {
		return "", false
	}
	return string(e.data), true
}

func (f *fakeVol) Mode(p string) uint32 {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.states[f.head()][p].mode
}

func (f *fakeVol) mkdirs(st map[string]*fent, d string) {
	for ; d != "/" && st[d] == nil; d = path.Dir(d) {
		st[d] = &fent{typ: "dir", mode: 0o755, mtime: 1000}
	}
}

func (f *fakeVol) Calls() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.calls...)
}

type apiErr struct {
	status int
	code   string
}

func (e apiErr) Error() string { return e.code }

func writeErr(w http.ResponseWriter, status int, code string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]any{"code": code, "error": code})
}

func (f *fakeVol) entryOut(p string, e *fent) map[string]any {
	m := map[string]any{"path": p, "type": e.typ, "size": len(e.data), "mtime": e.mtime, "mode": e.mode, "uid": 0, "gid": 0}
	if e.typ == "dir" {
		m["size"] = 0
	}
	if e.typ == "symlink" {
		m["symlink_target"] = e.target
		m["size"] = len(e.target)
	}
	if e.version != "" && f.typ == "sharedfs" {
		m["version"] = e.version
	}
	return m
}

func (f *fakeVol) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if !strings.HasPrefix(r.URL.Path, "/v1/s3/") && r.Header.Get("Authorization") != "Bearer k" {
		writeErr(w, 401, "unauthorized")
		return
	}
	if f.fail429.Load() > 0 {
		f.fail429.Add(-1)
		w.Header().Set("Retry-After", "0")
		writeErr(w, 429, "too_many_requests")
		return
	}
	if f.s3 && (r.URL.Path == "/v1/volumes/s3-credentials" || strings.HasPrefix(r.URL.Path, "/v1/s3/")) {
		f.serveS3(w, r)
		return
	}
	route := strings.TrimPrefix(r.URL.Path, "/v1/volumes/vol")
	q := r.URL.Query()
	if r.Method != "GET" {
		if f.roKey {
			writeErr(w, 403, "insufficient_scope")
			return
		}
		if f.typ == "block" && route != "/files" {
			writeErr(w, 422, "block_unsupported")
			return
		}
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	at := q.Get("at")
	if at == "" || at == "head" {
		at = f.head()
	}
	st := f.states[at]
	if st == nil {
		if f.gone[at] {
			writeErr(w, 409, "read_point_gone")
		} else {
			writeErr(w, 404, "commit_not_found")
		}
		return
	}
	js := func(status int, v any) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_ = json.NewEncoder(w).Encode(v)
	}
	done := func(status int, out map[string]any) {
		f.calls = append(f.calls, r.Method+" "+route)
		out["stamp"] = f.head()
		out["commit_id"] = f.head()
		js(status, out)
	}
	fail := func(err error) {
		if ae, ok := err.(apiErr); ok {
			writeErr(w, ae.status, ae.code)
			return
		}
		writeErr(w, 500, "internal")
	}
	switch {
	case r.Method == "GET" && route == "":
		js(200, map[string]any{"id": "vol_1", "name": "vol", "type": f.typ})
	case r.Method == "GET" && route == "/files":
		f.lists.Add(1)
		var all []map[string]any
		for p, e := range st {
			if p != "/" {
				all = append(all, f.entryOut(p, e))
			}
		}
		sort.Slice(all, func(i, j int) bool { return all[i]["path"].(string) < all[j]["path"].(string) })
		start := 0
		if c := q.Get("cursor"); c != "" {
			parts := strings.SplitN(c, ":", 2)
			at = parts[0]
			start, _ = strconv.Atoi(parts[1])
		}
		end := min(start+f.pageMax, len(all))
		var next any
		if end < len(all) {
			next = at + ":" + strconv.Itoa(end)
		}
		js(200, map[string]any{"entries": all[start:end], "next_cursor": next, "commit_id": at})
	case r.Method == "GET" && route == "/files/stat":
		f.heads.Add(1)
		e := st[q.Get("path")]
		if e == nil {
			writeErr(w, 404, "path_not_found")
			return
		}
		out := f.entryOut(q.Get("path"), e)
		out["stamp"], out["commit_id"] = at, at
		js(200, out)
	case r.Method == "GET" && route == "/files/content":
		f.reads.Add(1)
		e := st[q.Get("path")]
		if e == nil || e.typ != "file" {
			writeErr(w, 404, "path_not_found")
			return
		}
		b := e.data
		if e.version != "" {
			w.Header().Set("ETag", `"`+e.version+`"`)
		}
		if rg := r.Header.Get("Range"); rg != "" {
			var a, z int
			fmt.Sscanf(rg, "bytes=%d-%d", &a, &z)
			if a >= len(b) {
				writeErr(w, 416, "range_not_satisfiable")
				return
			}
			z = min(z, len(b)-1)
			w.WriteHeader(206)
			_, _ = w.Write(b[a : z+1])
			return
		}
		_, _ = w.Write(b)
	case r.Method == "PUT" && route == "/files/content":
		f.puts.Add(1)
		body, _ := io.ReadAll(r.Body)
		p := q.Get("path")
		if r.ContentLength >= 0 && int64(len(body)) != r.ContentLength {
			writeErr(w, 400, "bad_request")
			return
		}
		var ver string
		_, err := f.edit(func(st map[string]*fent) error {
			cur := st[p]
			if cur != nil && cur.typ == "dir" {
				return apiErr{409, "is_a_directory"}
			}
			if etag := r.Header.Get("If-Match"); etag != "" && (cur == nil || etag != `"`+cur.version+`"`) {
				return apiErr{412, "precondition_failed"}
			}
			if q.Get("overwrite") == "false" && cur != nil {
				return apiErr{409, "path_exists"}
			}
			f.mkdirs(st, path.Dir(p))
			mode := uint32(0o644)
			if m, err := strconv.ParseUint(q.Get("mode"), 8, 32); err == nil && m != 0 {
				mode = uint32(m)
			}
			mt := int64(5000)
			if v, err := strconv.ParseInt(q.Get("mtime_ms"), 10, 64); err == nil {
				mt = v
			}
			f.nextVer++
			ver = fmt.Sprintf("v%d", f.nextVer)
			st[p] = &fent{typ: "file", data: body, mode: mode, mtime: mt, version: ver}
			return nil
		})
		if err != nil {
			fail(err)
			return
		}
		done(201, map[string]any{"outcome": "written", "path": p, "size": len(body), "version": ver})
	case r.Method == "POST" && route == "/files/folder":
		var b struct {
			Path string  `json:"path"`
			Mode *uint32 `json:"mode"`
		}
		_ = json.NewDecoder(r.Body).Decode(&b)
		_, err := f.edit(func(st map[string]*fent) error {
			if cur := st[b.Path]; cur != nil && cur.typ != "dir" {
				return apiErr{409, "path_exists"}
			}
			f.mkdirs(st, b.Path)
			if b.Mode != nil {
				e := *st[b.Path]
				e.mode = *b.Mode
				st[b.Path] = &e
			}
			return nil
		})
		if err != nil {
			fail(err)
			return
		}
		done(201, map[string]any{"outcome": "created", "path": b.Path})
	case r.Method == "POST" && route == "/files/symlink":
		var b struct{ Path, Target string }
		_ = json.NewDecoder(r.Body).Decode(&b)
		f.edit(func(st map[string]*fent) error {
			f.mkdirs(st, path.Dir(b.Path))
			st[b.Path] = &fent{typ: "symlink", target: b.Target, mode: 0o777, mtime: 5000}
			return nil
		})
		done(201, map[string]any{"outcome": "created", "path": b.Path})
	case r.Method == "POST" && route == "/files/move":
		var b struct {
			Src, Dst  string
			Overwrite bool
		}
		_ = json.NewDecoder(r.Body).Decode(&b)
		_, err := f.edit(func(st map[string]*fent) error {
			if st[b.Src] == nil {
				return apiErr{404, "path_not_found"}
			}
			if d := st[b.Dst]; d != nil {
				if !b.Overwrite {
					return apiErr{409, "path_exists"}
				}
				if d.typ == "dir" {
					for k := range st {
						if strings.HasPrefix(k, b.Dst+"/") {
							return apiErr{409, "not_empty"}
						}
					}
				}
			}
			f.mkdirs(st, path.Dir(b.Dst))
			for k, v := range st {
				if k == b.Src || strings.HasPrefix(k, b.Src+"/") {
					delete(st, k)
					st[b.Dst+strings.TrimPrefix(k, b.Src)] = v
				}
			}
			return nil
		})
		if err != nil {
			fail(err)
			return
		}
		done(200, map[string]any{"outcome": "moved", "path": b.Dst})
	case r.Method == "DELETE" && route == "/files":
		p := q.Get("path")
		_, err := f.edit(func(st map[string]*fent) error {
			if st[p] == nil {
				return apiErr{404, "path_not_found"}
			}
			for k := range st {
				if strings.HasPrefix(k, p+"/") {
					if q.Get("recursive") != "true" {
						return apiErr{409, "not_empty"}
					}
					delete(st, k)
				}
			}
			delete(st, p)
			return nil
		})
		if err != nil {
			fail(err)
			return
		}
		done(200, map[string]any{"outcome": "removed", "path": p})
	case r.Method == "PATCH" && route == "/files":
		var b struct {
			Path    string `json:"path"`
			Mode    uint32 `json:"mode"`
			MtimeMs int64  `json:"mtime_ms"`
		}
		_ = json.NewDecoder(r.Body).Decode(&b)
		_, err := f.edit(func(st map[string]*fent) error {
			cur := st[b.Path]
			if cur == nil {
				return apiErr{404, "path_not_found"}
			}
			e := *cur
			if b.Mode != 0 {
				e.mode = b.Mode
			}
			if b.MtimeMs > 0 {
				e.mtime = b.MtimeMs
			}
			st[b.Path] = &e
			return nil
		})
		if err != nil {
			fail(err)
			return
		}
		done(200, map[string]any{"outcome": "updated", "path": b.Path})
	default:
		writeErr(w, 404, "not_found")
	}
}

// mountFake lists the fake's head and opens a Volume on it, as ptfs mount
// does (no kernel mount: the tests drive the Volume, the one model both
// front ends translate to).
func mountFake(t *testing.T, f *fakeVol, o Options) (*Volume, *API) {
	t.Helper()
	srv := httptest.NewServer(f)
	t.Cleanup(srv.Close)
	a := NewAPI(srv.URL, "k", "vol", 8, 10000)
	commit, entries, err := a.List(t.Context(), "")
	if err != nil {
		t.Fatal(err)
	}
	o.CacheRoot = t.TempDir()
	if o.Idle == 0 {
		o.Idle = 20 * 1e6 // 20ms
	}
	v, err := OpenVolume(t.Context(), a, BuildTree(commit, entries), o)
	if err != nil {
		t.Fatal(err)
	}
	return v, a
}

// fullVol is a volume with no room left: every upload is refused.
type fullVol struct{ *fakeVol }

func (f *fullVol) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method == "PUT" {
		writeErr(w, 403, "quota_exceeded")
		return
	}
	f.fakeVol.ServeHTTP(w, r)
}

func startServer(t *testing.T, h http.Handler) string {
	srv := httptest.NewServer(h)
	t.Cleanup(srv.Close)
	return srv.URL
}

// serveS3: the multipart calls of the volume S3 API, as volumeS3.ts answers
// them (signatures are the real API's to check: e2e covers them).
func (f *fakeVol) serveS3(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path == "/v1/volumes/s3-credentials" {
		_ = json.NewEncoder(w).Encode(map[string]any{"access_key_id": "pt_live_x", "secret_access_key": "s", "endpoint": "http://" + r.Host + "/v1/s3", "region": "auto"})
		return
	}
	if !strings.HasPrefix(r.Header.Get("Authorization"), "AWS4-HMAC-SHA256 Credential=pt_live_x/") {
		w.WriteHeader(403)
		return
	}
	key := "/" + strings.TrimPrefix(r.URL.EscapedPath(), "/v1/s3/vol/")
	key, _ = url.PathUnescape(key)
	q := r.URL.Query()
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.parts == nil {
		f.parts = map[string]map[int][]byte{}
	}
	switch {
	case r.Method == "POST" && q.Has("uploads"):
		id := fmt.Sprintf("up%d", len(f.parts)+1)
		f.parts[id] = map[int][]byte{}
		fmt.Fprintf(w, "<InitiateMultipartUploadResult><UploadId>%s</UploadId></InitiateMultipartUploadResult>", id)
	case r.Method == "PUT" && q.Has("uploadId"):
		f.partPuts.Add(1)
		n, _ := strconv.Atoi(q.Get("partNumber"))
		b, _ := io.ReadAll(r.Body)
		f.parts[q.Get("uploadId")][n] = b
		w.Header().Set("ETag", fmt.Sprintf(`"etag%d-%d"`, n, len(b)))
	case r.Method == "POST" && q.Has("uploadId"):
		parts := f.parts[q.Get("uploadId")]
		var all []byte
		for i := 1; i <= len(parts); i++ {
			all = append(all, parts[i]...)
		}
		var ver string
		f.edit(func(st map[string]*fent) error {
			f.mkdirs(st, path.Dir(key))
			f.nextVer++
			ver = fmt.Sprintf("v%d", f.nextVer)
			st[key] = &fent{typ: "file", data: all, mode: 0o644, mtime: 5000, version: ver}
			return nil
		})
		f.calls = append(f.calls, "S3 complete")
		fmt.Fprintf(w, "<CompleteMultipartUploadResult><Key>%s</Key><ETag>&quot;%s&quot;</ETag></CompleteMultipartUploadResult>", key, ver)
	case r.Method == "DELETE":
		delete(f.parts, q.Get("uploadId"))
		w.WriteHeader(204)
	default:
		w.WriteHeader(501)
	}
}
