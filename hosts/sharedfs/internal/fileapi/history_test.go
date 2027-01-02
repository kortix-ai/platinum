package fileapi

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io/fs"
	"net"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"sort"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/metad"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// histRig is newRig that also keeps metad's chunk dir and KV.
func histRig(t *testing.T) (*rig, string, metad.KV) {
	t.Helper()
	cfg := metad.DefaultConfig()
	chunks := t.TempDir()
	cfg.Prefix, cfg.Chunks, cfg.Fsync = "sfstest", chunks, false
	kv := metad.NewMemKV()
	s, err := metad.New(cfg, kv)
	if err != nil {
		t.Fatal(err)
	}
	ol, _ := net.Listen("tcp", "127.0.0.1:0")
	hl, _ := net.Listen("tcp", "127.0.0.1:0")
	s.Serve(ol, hl)
	r := &rig{t: t, ops: ol.Addr().String(), http: hl.Addr().String()}
	r.api, err = New(Config{Metad: r.ops, MetadHTTP: r.http, Token: testToken, Cache: t.TempDir(), Idle: time.Minute})
	if err != nil {
		t.Fatal(err)
	}
	r.srv = httptest.NewServer(r.api.Handler())
	t.Cleanup(func() { r.srv.Close(); r.api.Close(); s.Close() })
	return r, chunks, kv
}

// chunkFiles: the chunk objects metad's store holds (files and bytes).
func chunkFiles(t *testing.T, dir string) (int, int64) {
	n, b := 0, int64(0)
	filepath.WalkDir(dir, func(p string, d fs.DirEntry, err error) error {
		if err == nil && d.Type().IsRegular() {
			n++
			if fi, err := d.Info(); err == nil {
				b += fi.Size()
			}
		}
		return nil
	})
	return n, b
}

// tree: path → "type:sha256" (files), "dir", "link:target" of vol at at ("" = head).
func (r *rig) tree(vol, at string) map[string]string {
	r.t.Helper()
	q := url.Values{"path": {"/"}, "recursive": {"1"}}
	if at != "" {
		q.Set("at", at)
	}
	x := r.do("GET", vol, "list", q, nil)
	if x.status != 200 {
		r.t.Fatalf("list %s at %q: %d %s", vol, at, x.status, x.body)
	}
	out := map[string]string{}
	for p, e := range entries(r.t, x.json(r.t)) {
		switch e["type"] {
		case "dir":
			out[p] = fmt.Sprintf("dir:%o", int(e["mode"].(float64)))
		case "symlink":
			out[p] = "link:" + e["symlink_target"].(string)
		default:
			rq := url.Values{"path": {p}}
			if at != "" {
				rq.Set("at", at)
			}
			b := r.do("GET", vol, "read", rq, nil)
			h := sha256.Sum256(b.body)
			out[p] = fmt.Sprintf("file:%o:%d:%s", int(e["mode"].(float64)), int64(e["mtime"].(float64)), hex.EncodeToString(h[:]))
		}
	}
	return out
}

func sameTree(t *testing.T, label string, got, want map[string]string) {
	t.Helper()
	var diffs []string
	for p, w := range want {
		if got[p] != w {
			diffs = append(diffs, fmt.Sprintf("%s: got %q want %q", p, got[p], w))
		}
	}
	for p, g := range got {
		if _, ok := want[p]; !ok {
			diffs = append(diffs, fmt.Sprintf("%s: extra %q", p, g))
		}
	}
	if len(diffs) > 0 {
		sort.Strings(diffs)
		t.Fatalf("%s: %d differences:\n%v", label, len(diffs), diffs)
	}
}

func (r *rig) snapshot(vol, name, kind, at string) wire2.Snap {
	r.t.Helper()
	q := url.Values{"name": {name}, "kind": {kind}}
	if at != "" {
		q.Set("at", at)
	}
	x := r.do("POST", vol, "snapshots", q, nil)
	if x.status != 201 {
		r.t.Fatalf("snapshot: %d %s", x.status, x.body)
	}
	var s wire2.Snap
	json.Unmarshal(x.body, &s)
	return s
}

func (r *rig) restoreAt(vol, at, path string) RestoreResult {
	r.t.Helper()
	x := r.do("POST", vol, "restore", url.Values{"at": {at}, "path": {path}}, nil)
	if x.status != 200 {
		r.t.Fatalf("restore: %d %s", x.status, x.body)
	}
	var res RestoreResult
	json.Unmarshal(x.body, &res)
	return res
}

// Restore brings back exact bytes (sha256 per file), modes, mtimes,
// folders and links, for the whole volume and for one path, and uploads no
// chunk; a fork reads its source's version and is independent of it.
func TestRestoreAndForkExact(t *testing.T) {
	r, chunks, _ := histRig(t)
	m := r.mount("vr", "mnt-1", nil)
	put := func(p string, b []byte) {
		if x := r.put("vr", p, b, url.Values{"mode": {"640"}}); x.status != 201 {
			t.Fatalf("put %s: %d %s", p, x.status, x.body)
		}
	}
	put("/tiny.txt", []byte("hi"))
	put("/small.txt", randBytes(5000))
	put("/d1/big.bin", randBytes(3*wire2.ChunkSize+777))
	put("/d1/sub/mid.bin", randBytes(wire2.ChunkSize+1))
	put("/d2/keep.txt", []byte("unchanged"))
	put("/empty.txt", nil)
	if _, e := m.LibSymlink(wire2.RootIno, "link", "d1/big.bin"); e != 0 {
		t.Fatalf("symlink: %v", e)
	}
	s1 := r.snapshot("vr", "c1", wire2.SnapAPI, "")
	want := r.tree("vr", s1.Stamp)
	if len(want) != 10 {
		t.Fatalf("tree at s1: %v", want)
	}

	// change everything there is to change
	put("/tiny.txt", []byte("changed"))
	put("/d1/big.bin", randBytes(2*wire2.ChunkSize))
	r.do("DELETE", "vr", "file", url.Values{"path": {"/small.txt"}}, nil)
	r.do("DELETE", "vr", "file", url.Values{"path": {"/d1/sub"}, "recursive": {"1"}}, nil)
	put("/d3/new.bin", randBytes(wire2.ChunkSize+5))
	put("/link", []byte("now a file"))
	r.do("POST", "vr", "move", url.Values{"src": {"/d2"}, "dst": {"/d2-moved"}}, nil)
	n0, b0 := chunkFiles(t, chunks)

	res := r.restoreAt("vr", s1.Stamp, "/")
	sameTree(t, "whole-volume restore", r.tree("vr", ""), want)
	if n1, b1 := chunkFiles(t, chunks); n1 != n0 || b1 != b0 {
		t.Fatalf("restore stored chunks: %d files %d bytes → %d files %d bytes", n0, b0, n1, b1)
	}
	if res.Created == 0 || res.Removed == 0 || res.Updated == 0 || res.Chunks == 0 {
		t.Fatalf("restore result %+v", res)
	}
	// a second restore to the same point changes nothing
	if again := r.restoreAt("vr", s1.Stamp, "/"); again.Created+again.Updated+again.Removed != 0 {
		t.Fatalf("restore of an equal tree wrote: %+v", again)
	}
	// the mount sees the restored bytes
	in, e := m.LibServerLookup(wire2.RootIno, "tiny.txt")
	if e != 0 || in.Size != 2 {
		t.Fatalf("mount view: %+v %v", in, e)
	}

	// one path only: the rest stays as it is now
	put("/d1/big.bin", randBytes(100))
	put("/tiny.txt", []byte("outside the path"))
	r.restoreAt("vr", s1.Stamp, "/d1")
	now := r.tree("vr", "")
	if now["/d1/big.bin"] != want["/d1/big.bin"] || now["/d1/sub/mid.bin"] != want["/d1/sub/mid.bin"] {
		t.Fatal("path restore did not restore the path")
	}
	if now["/tiny.txt"] == want["/tiny.txt"] {
		t.Fatal("path restore touched a file outside the path")
	}
	// a path that did not exist then is removed
	put("/later/x.txt", []byte("x"))
	r.restoreAt("vr", s1.Stamp, "/later")
	if _, ok := r.tree("vr", "")["/later"]; ok {
		t.Fatal("a path absent at the version survived its restore")
	}

	// fork at s1: the version, then independent both ways, no chunk stored
	n0, b0 = chunkFiles(t, chunks)
	if x := r.do("POST", "vr", "fork", url.Values{"child": {"vr-fork"}, "at": {s1.Stamp}}, nil); x.status != 201 {
		t.Fatalf("fork: %d %s", x.status, x.body)
	}
	if n1, b1 := chunkFiles(t, chunks); n1 != n0 || b1 != b0 {
		t.Fatal("fork stored chunks")
	}
	sameTree(t, "fork", r.tree("vr-fork", ""), want)
	src := r.tree("vr", "")
	put("/tiny.txt", []byte("source moves on"))
	if x := r.put("vr-fork", "/fork-only.txt", []byte("fork"), nil); x.status != 201 {
		t.Fatalf("write to fork: %d %s", x.status, x.body)
	}
	r.do("DELETE", "vr-fork", "file", url.Values{"path": {"/d1"}, "recursive": {"1"}}, nil)
	ft := r.tree("vr-fork", "")
	if ft["/tiny.txt"] != want["/tiny.txt"] || ft["/fork-only.txt"] == "" || ft["/d1"] != "" {
		t.Fatalf("fork after writes: %v", ft)
	}
	st := r.tree("vr", "")
	if st["/fork-only.txt"] != "" || st["/d1/big.bin"] != src["/d1/big.bin"] {
		t.Fatal("a write to the fork reached the source")
	}
	// snapshots list, tag move, delete
	r.snapshot("vr", "tag:v1", wire2.SnapTag, s1.Stamp)
	ls := r.do("GET", "vr", "snapshots", nil, nil).json(t)
	if len(ls["snapshots"].([]any)) < 2 {
		t.Fatalf("snapshots: %v", ls)
	}
	if x := r.do("DELETE", "vr", "snapshots", url.Values{"name": {"tag:v1"}}, nil); x.status != 200 {
		t.Fatalf("delete snapshot: %d", x.status)
	}
	if x := r.do("DELETE", "vr", "snapshots", url.Values{"name": {"tag:v1"}}, nil); x.status != 404 {
		t.Fatalf("delete twice: %d", x.status)
	}
}

// A snapshot taken while writers publish is a crash-consistent point: each
// writer's files are a prefix of what it wrote (never a gap, since each
// file is written after the previous one's publish returned), and every
// file's bytes are whole (one version, never a mix). A file this long is
// made and then published (client2 LibCreateFile), so the one a writer is
// at may still be empty; none before it may.
func TestSnapshotDuringWritesIsConsistent(t *testing.T) {
	r, _, _ := histRig(t)
	const writers = 4
	content := func(w, k int) []byte {
		n := wire2.ChunkSize + 3000 + 17*k // two chunks: a torn publish would show
		b := make([]byte, n)
		for i := range b {
			b[i] = byte(w*31 + k*7 + i%251)
		}
		return b
	}
	var stop atomic.Bool
	var wg sync.WaitGroup
	for w := 0; w < writers; w++ {
		c := r.mount("vc", fmt.Sprint("w", w), nil)
		dir, e := c.LibMkdir(wire2.RootIno, fmt.Sprint("w", w))
		if e != 0 {
			t.Fatal(e)
		}
		wg.Add(1)
		go func(w int) {
			defer wg.Done()
			for k := 0; !stop.Load() && k < 400; k++ {
				ino, e := c.LibCreateFile(dir, fmt.Sprintf("f%04d", k), content(w, k))
				if e == 0 {
					e = c.LibFsync(ino)
				}
				if e != 0 {
					t.Errorf("writer %d file %d: %v", w, k, e)
					return
				}
			}
		}(w)
	}
	var snaps []wire2.Snap
	for i := 0; i < 6; i++ {
		time.Sleep(150 * time.Millisecond)
		snaps = append(snaps, r.snapshot("vc", fmt.Sprint("s", i), wire2.SnapAPI, ""))
	}
	stop.Store(true)
	wg.Wait()
	for _, s := range snaps {
		got, empty := map[int][]int{}, map[int][]int{}
		x := r.do("GET", "vc", "list", url.Values{"path": {"/"}, "recursive": {"1"}, "at": {s.Stamp}}, nil)
		for p, e := range entries(t, x.json(t)) {
			if e["type"] != "file" {
				continue
			}
			var w, k int
			if _, err := fmt.Sscanf(p, "/w%d/f%04d", &w, &k); err != nil {
				t.Fatalf("unexpected path %s", p)
			}
			b := r.do("GET", "vc", "read", url.Values{"path": {p}, "at": {s.Stamp}}, nil).body
			if len(b) == 0 && e["size"] == 0.0 {
				empty[w] = append(empty[w], k)
			} else if string(b) != string(content(w, k)) {
				t.Fatalf("snapshot %s: %s is torn (%d bytes)", s.Name, p, len(b))
			}
			got[w] = append(got[w], k)
		}
		total := 0
		for w, ks := range got {
			sort.Ints(ks)
			for i, k := range ks {
				if k != i {
					t.Fatalf("snapshot %s: writer %d has a gap: %v", s.Name, w, ks)
				}
			}
			for _, k := range empty[w] {
				if k != len(ks)-1 {
					t.Fatalf("snapshot %s: writer %d wrote %d files, and file %d is empty", s.Name, w, len(ks), k)
				}
			}
			total += len(ks)
		}
		t.Logf("snapshot %s at %s: %d files", s.Name, s.Stamp, total)
	}
}
