package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
)

// fakeAPI serves the files API of one volume at one commit, with paging and
// ranges, and counts content requests.
type fakeAPI struct {
	commit  string
	files   map[string][]byte // path -> bytes
	dirs    []string
	links   map[string]string
	reads   atomic.Int64
	pageMax int
	fail429 atomic.Int64
}

func (f *fakeAPI) entries() []map[string]any {
	var out []map[string]any
	for _, d := range f.dirs {
		out = append(out, map[string]any{"path": d, "type": "dir", "size": 0, "mtime": 1000, "mode": 0o755, "uid": 0, "gid": 0})
	}
	for p, b := range f.files {
		m := 0o644
		if strings.HasSuffix(p, ".sh") {
			m = 0o755
		}
		out = append(out, map[string]any{"path": p, "type": "file", "size": len(b), "mtime": 2000, "mode": m, "uid": 1000, "gid": 1000})
	}
	for p, t := range f.links {
		out = append(out, map[string]any{"path": p, "type": "symlink", "size": len(t), "mtime": 3000, "mode": 0o777, "uid": 0, "gid": 0, "symlink_target": t})
	}
	// Pages are cut from one stable order, as the gateway's path order is.
	sort.Slice(out, func(i, j int) bool { return out[i]["path"].(string) < out[j]["path"].(string) })
	return out
}

func (f *fakeAPI) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Header.Get("Authorization") != "Bearer k" {
		w.WriteHeader(401)
		return
	}
	if f.fail429.Load() > 0 {
		f.fail429.Add(-1)
		w.Header().Set("Retry-After", "0")
		w.WriteHeader(429)
		return
	}
	switch {
	case strings.HasSuffix(r.URL.Path, "/files"):
		all := f.entries()
		start, _ := strconv.Atoi(r.URL.Query().Get("cursor"))
		end := start + f.pageMax
		var next any
		if end < len(all) {
			next = strconv.Itoa(end)
		} else {
			end = len(all)
		}
		w.Header().Set("X-Pt-Commit", f.commit)
		_ = json.NewEncoder(w).Encode(map[string]any{"entries": all[start:end], "next_cursor": next, "commit_id": f.commit})
	case strings.HasSuffix(r.URL.Path, "/files/content"):
		if r.URL.Query().Get("at") != f.commit {
			w.WriteHeader(400)
			return
		}
		f.reads.Add(1)
		b, ok := f.files[r.URL.Query().Get("path")]
		if !ok {
			w.WriteHeader(404)
			return
		}
		if rg := r.Header.Get("Range"); rg != "" {
			var a, z int
			fmt.Sscanf(rg, "bytes=%d-%d", &a, &z)
			if z >= len(b) {
				z = len(b) - 1
			}
			w.WriteHeader(206)
			_, _ = w.Write(b[a : z+1])
			return
		}
		w.Header().Set("X-Pt-Content-Length", strconv.Itoa(len(b)))
		_, _ = w.Write(b)
	default:
		w.WriteHeader(404)
	}
}

func newFake() *fakeAPI {
	big := bytes.Repeat([]byte("0123456789abcdef"), (10<<20)/16+3) // > 2 blocks, not aligned
	return &fakeAPI{
		commit:  "vc_01TEST",
		dirs:    []string{"/a", "/a/b"},
		files:   map[string][]byte{"/a/b/x.txt": []byte("hello"), "/a/run.sh": []byte("#!/bin/sh\n"), "/big.bin": big, "/empty": {}},
		links:   map[string]string{"/a/cur": "b/x.txt"},
		pageMax: 2,
	}
}

func mount(t *testing.T, f *fakeAPI) *Volume {
	srv := httptest.NewServer(f)
	t.Cleanup(srv.Close)
	a := NewAPI(srv.URL, "k", "e2e-vol", 4, 1000)
	commit, entries, err := a.List(context.Background(), "")
	if err != nil {
		t.Fatal(err)
	}
	v, err := OpenVolume(context.Background(), a, BuildTree(commit, entries), t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	return v
}

func TestTreeFromPagedListing(t *testing.T) {
	v := mount(t, newFake())
	tr := v.tree
	if tr.Commit != "vc_01TEST" || tr.Files != 5 {
		t.Fatalf("commit %s files %d", tr.Commit, tr.Files)
	}
	if n := tr.Lookup("/a/run.sh"); n == nil || n.Mode != 0o755 || n.UID != 1000 {
		t.Fatalf("run.sh = %+v", n)
	}
	if got := []string{tr.Root.Children[0].Name, tr.Root.Children[1].Name, tr.Root.Children[2].Name}; strings.Join(got, ",") != "a,big.bin,empty" {
		t.Fatalf("root children %v", got)
	}
	if s, err := v.Readlink(tr.Lookup("/a/cur")); err != nil || s != "b/x.txt" {
		t.Fatalf("readlink %q %v", s, err)
	}
}

func TestReadsAreCorrectAndCached(t *testing.T) {
	f := newFake()
	v := mount(t, f)
	buf := make([]byte, 64)
	k, err := v.ReadAt(v.tree.Lookup("/a/b/x.txt"), buf, 0)
	if err != nil || string(buf[:k]) != "hello" {
		t.Fatalf("read %q %v", buf[:k], err)
	}
	k, _ = v.ReadAt(v.tree.Lookup("/a/b/x.txt"), buf, 2)
	if string(buf[:k]) != "llo" {
		t.Fatalf("offset read %q", buf[:k])
	}
	if f.reads.Load() != 1 {
		t.Fatalf("small file fetched %d times, want 1", f.reads.Load())
	}
	// The big file, across block boundaries, equals the source exactly.
	big := v.tree.Lookup("/big.bin")
	got := make([]byte, big.Size)
	for off := int64(0); off < big.Size; {
		k, err := v.ReadAt(big, got[off:min(off+300_000, big.Size)], off)
		if err != nil || k == 0 {
			t.Fatalf("big read at %d: %d %v", off, k, err)
		}
		off += int64(k)
	}
	if !bytes.Equal(got, f.files["/big.bin"]) {
		t.Fatal("big file differs")
	}
	before := f.reads.Load()
	_, _ = v.ReadAt(big, got[:1000], 5<<20)
	if f.reads.Load() != before {
		t.Fatal("a cached block was fetched again")
	}
	if k, _ := v.ReadAt(v.tree.Lookup("/empty"), buf, 0); k != 0 {
		t.Fatal("empty file read bytes")
	}
}

func TestConcurrentReadsFetchOnce(t *testing.T) {
	f := newFake()
	v := mount(t, f)
	var wg sync.WaitGroup
	for i := 0; i < 32; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			b := make([]byte, 8)
			if _, err := v.ReadAt(v.tree.Lookup("/a/run.sh"), b, 0); err != nil {
				t.Error(err)
			}
		}()
	}
	wg.Wait()
	if f.reads.Load() != 1 {
		t.Fatalf("fetched %d times", f.reads.Load())
	}
}

func TestRateLimitedAnswersAreRetried(t *testing.T) {
	f := newFake()
	f.fail429.Store(2)
	v := mount(t, f)
	if v.tree.Files != 5 {
		t.Fatal("listing after 429s incomplete")
	}
}
