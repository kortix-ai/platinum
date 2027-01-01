package fileapi

import (
	"bytes"
	"crypto/rand"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/client2"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/metad"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

const testToken = "test-token-0123456789abcdef"

// rig: a metad on a memory KV, the file API in front of it, and helpers to
// start "mounts" (client2 without FUSE, as a host runs one per volume).
type rig struct {
	t         *testing.T
	ops, http string
	api       *API
	srv       *httptest.Server
}

func newRig(t *testing.T) *rig {
	t.Helper()
	cfg := metad.DefaultConfig()
	cfg.Prefix, cfg.Chunks, cfg.Fsync = "sfstest", t.TempDir(), false
	s, err := metad.New(cfg, metad.NewMemKV())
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
	return r
}

// mount starts a host-style client of vol; events it receives go to onEv.
func (r *rig) mount(vol, id string, onEv func([]wire2.Event)) *client2.Client {
	r.t.Helper()
	cfg := client2.Config{Metad: r.ops, HTTP: r.http, Vol: vol, Cache: r.t.TempDir(), ID: id, Mountpoint: "/x"}
	if onEv != nil {
		cfg.OnEvents = func(es []wire2.Event, _ int64) { onEv(es) }
	}
	c, err := client2.New(cfg)
	if err != nil {
		r.t.Fatal(err)
	}
	if err := c.Start(); err != nil {
		r.t.Fatal(err)
	}
	r.t.Cleanup(c.Close)
	return c
}

type resp struct {
	status int
	body   []byte
	hdr    http.Header
}

func (x resp) json(t *testing.T) map[string]any {
	t.Helper()
	var m map[string]any
	if err := json.Unmarshal(x.body, &m); err != nil {
		t.Fatalf("not json (%d): %s", x.status, x.body)
	}
	return m
}

func (r *rig) do(method, vol, op string, q url.Values, body []byte) resp {
	r.t.Helper()
	u := r.srv.URL + "/v1/volumes/" + vol + "/" + op
	if q != nil {
		u += "?" + q.Encode()
	}
	var rd io.Reader
	if body != nil {
		rd = bytes.NewReader(body)
	}
	req, _ := http.NewRequest(method, u, rd)
	req.Header.Set("Authorization", "Bearer "+testToken)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		r.t.Fatal(err)
	}
	defer res.Body.Close()
	b, _ := io.ReadAll(res.Body)
	return resp{res.StatusCode, b, res.Header}
}

func (r *rig) put(vol, path string, body []byte, extra url.Values) resp {
	q := url.Values{"path": {path}, "mkdirs": {"1"}}
	for k, v := range extra {
		q[k] = v
	}
	return r.do("PUT", vol, "file", q, body)
}

func entries(t *testing.T, m map[string]any) map[string]map[string]any {
	out := map[string]map[string]any{}
	for _, e := range m["entries"].([]any) {
		em := e.(map[string]any)
		out[em["path"].(string)] = em
	}
	return out
}

func randBytes(n int) []byte {
	b := make([]byte, n)
	rand.Read(b)
	return b
}

func TestEmptyVolume(t *testing.T) {
	r := newRig(t)
	if m := r.do("GET", "vnew", "head", nil, nil).json(t); m["stamp"] != nil {
		t.Fatalf("head of a volume never written: %v", m)
	}
	m := r.do("GET", "vnew", "list", url.Values{"path": {"/"}, "recursive": {"1"}}, nil).json(t)
	if len(m["entries"].([]any)) != 0 {
		t.Fatalf("list: %v", m)
	}
	if x := r.do("GET", "vnew", "list", url.Values{"path": {"/a"}}, nil); x.status != 404 {
		t.Fatalf("sub-path of an empty volume: %d %s", x.status, x.body)
	}
}

func TestAuth(t *testing.T) {
	r := newRig(t)
	req, _ := http.NewRequest("GET", r.srv.URL+"/v1/volumes/v/head", nil)
	req.Header.Set("Authorization", "Bearer wrong-token-wrong-token")
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode != 401 {
		t.Fatalf("wrong token: %d", res.StatusCode)
	}
	if _, err := New(Config{Token: "short", Cache: t.TempDir()}); err == nil {
		t.Fatal("a short token was accepted")
	}
}

func TestPutListStatRead(t *testing.T) {
	r := newRig(t)
	small := []byte("hello shared volume\n")
	big := randBytes(3*wire2.ChunkSize + 12345)
	mt := time.Date(2026, 1, 2, 3, 4, 5, 678e6, time.UTC).UnixMilli()
	if x := r.put("v1", "/docs/a/hello.txt", small, url.Values{"mtime_ms": {fmt.Sprint(mt)}}); x.status != 201 {
		t.Fatalf("put small: %d %s", x.status, x.body)
	}
	x := r.put("v1", "/docs/big.bin", big, nil)
	if x.status != 201 {
		t.Fatalf("put big: %d %s", x.status, x.body)
	}
	if got := x.json(t)["entry"].(map[string]any)["size"].(float64); int(got) != len(big) {
		t.Fatalf("big size %v", got)
	}

	stamp := x.json(t)["stamp"].(string)
	manifest := r.do("GET", "v1", "stat", url.Values{"path": {"/docs/big.bin"}, "at": {stamp}, "blocks": {"1"}}, nil).json(t)
	blocks, ok := manifest["blocks"].([]any)
	if !ok || len(blocks) != 4 || manifest["block_size"] != float64(wire2.ChunkSize) {
		t.Fatalf("unexpected block manifest: %v", manifest)
	}
	for i, got := range blocks {
		if want := fmt.Sprintf("%x", sha256.Sum256(big[i*wire2.ChunkSize:min(len(big), (i+1)*wire2.ChunkSize)])); got != want {
			t.Fatalf("chunk %d: %v want %s", i, got, want)
		}
	}

	all := entries(t, r.do("GET", "v1", "list", url.Values{"path": {"/"}, "recursive": {"1"}}, nil).json(t))
	for _, p := range []string{"/docs", "/docs/a", "/docs/a/hello.txt", "/docs/big.bin"} {
		if all[p] == nil {
			t.Fatalf("recursive list misses %s: %v", p, all)
		}
	}
	if len(all) != 4 {
		t.Fatalf("recursive list has extra entries (a temporary name?): %v", all)
	}
	h := all["/docs/a/hello.txt"]
	if h["type"] != "file" || int(h["size"].(float64)) != len(small) || int64(h["mtime"].(float64)) != mt {
		t.Fatalf("hello entry: %v (want mtime %d)", h, mt)
	}
	if all["/docs"]["type"] != "dir" {
		t.Fatalf("/docs: %v", all["/docs"])
	}
	one := r.do("GET", "v1", "list", url.Values{"path": {"/docs"}}, nil).json(t)
	if n := len(one["entries"].([]any)); n != 2 {
		t.Fatalf("list /docs: %d entries", n)
	}
	if x := r.do("GET", "v1", "list", url.Values{"path": {"/docs/big.bin"}}, nil); x.status != 409 {
		t.Fatalf("list of a file: %d", x.status)
	}

	st := r.do("GET", "v1", "stat", url.Values{"path": {"/docs/a/hello.txt"}}, nil).json(t)["entry"].(map[string]any)
	if st["fp"] != h["fp"] {
		t.Fatalf("stat fp %v, list fp %v", st["fp"], h["fp"])
	}
	if got := r.do("GET", "v1", "read", url.Values{"path": {"/docs/a/hello.txt"}}, nil); !bytes.Equal(got.body, small) {
		t.Fatalf("read small: %q", got.body)
	}
	got := r.do("GET", "v1", "read", url.Values{"path": {"/docs/big.bin"}}, nil)
	if !bytes.Equal(got.body, big) {
		t.Fatalf("read big: %d bytes, equal=%v", len(got.body), bytes.Equal(got.body, big))
	}
	// a range across a chunk boundary
	off, n := 2*wire2.ChunkSize-100, 300
	part := r.do("GET", "v1", "read", url.Values{"path": {"/docs/big.bin"}, "off": {fmt.Sprint(off)}, "len": {fmt.Sprint(n)}}, nil)
	if !bytes.Equal(part.body, big[off:off+n]) {
		t.Fatalf("range read differs")
	}
	if x := r.do("GET", "v1", "read", url.Values{"path": {"/nope"}}, nil); x.status != 404 {
		t.Fatalf("read missing: %d", x.status)
	}
}

// A write through the API reaches a live mount as a stream event, as a write
// from another mount does, and a mount's write is listed by the API.
func TestWritesAreLive(t *testing.T) {
	r := newRig(t)
	var mu sync.Mutex
	seen := map[string]string{} // name -> writer client id
	m := r.mount("vlive", "host-a/vlive", func(es []wire2.Event) {
		mu.Lock()
		defer mu.Unlock()
		for _, e := range es {
			if e.Name2 != "" {
				seen[e.Name2] = e.By
			}
			if e.Name != "" {
				seen[e.Name] = e.By
			}
		}
	})
	if x := r.put("vlive", "/from-api.txt", []byte("written by the control plane"), url.Values{"if": {"absent"}}); x.status != 201 {
		t.Fatalf("put: %d %s", x.status, x.body)
	}
	deadline := time.Now().Add(10 * time.Second)
	for {
		mu.Lock()
		by := seen["from-api.txt"]
		mu.Unlock()
		if by != "" {
			if by != "files-api/vlive" {
				t.Fatalf("event by %q", by)
			}
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the mount never got an event for the API's write")
		}
		time.Sleep(20 * time.Millisecond)
	}
	in, e := m.LibLookup(wire2.RootIno, "from-api.txt")
	if e != 0 || in.Size != int64(len("written by the control plane")) {
		t.Fatalf("mount lookup: %v %+v", e, in)
	}

	// the other way: a mount writes, the API lists and reads it
	if _, e := m.LibCreateFile(wire2.RootIno, "from-mount.txt", []byte("written in a sandbox")); e != 0 {
		t.Fatal(e)
	}
	if e := m.LibFsync(wire2.RootIno); e != 0 {
		t.Fatal(e)
	}
	all := entries(t, r.do("GET", "vlive", "list", url.Values{"recursive": {"1"}}, nil).json(t))
	if all["/from-mount.txt"] == nil {
		t.Fatalf("API list misses the mount's file: %v", all)
	}
	if got := r.do("GET", "vlive", "read", url.Values{"path": {"/from-mount.txt"}}, nil); string(got.body) != "written in a sandbox" {
		t.Fatalf("read: %q", got.body)
	}
}

func TestConditionalWrites(t *testing.T) {
	r := newRig(t)
	x := r.put("vc", "/f.txt", []byte("one"), url.Values{"if": {"absent"}})
	if x.status != 201 {
		t.Fatalf("create: %d %s", x.status, x.body)
	}
	fp1 := x.json(t)["entry"].(map[string]any)["fp"].(string)
	if x := r.put("vc", "/f.txt", []byte("two"), url.Values{"if": {"absent"}}); x.status != 412 {
		t.Fatalf("if=absent over an existing file: %d %s", x.status, x.body)
	}
	x = r.put("vc", "/f.txt", []byte("two"), url.Values{"if": {fp1}})
	if x.status != 201 {
		t.Fatalf("if=current fp: %d %s", x.status, x.body)
	}
	fp2 := x.json(t)["entry"].(map[string]any)["fp"].(string)
	if fp2 == fp1 {
		t.Fatal("a rewrite kept its fingerprint")
	}
	x = r.put("vc", "/f.txt", []byte("three"), url.Values{"if": {fp1}})
	if x.status != 412 {
		t.Fatalf("if=stale fp: %d %s", x.status, x.body)
	}
	if cur := x.json(t)["current"].(map[string]any)["fp"]; cur != fp2 {
		t.Fatalf("412 names current %v, want %v", cur, fp2)
	}
	if got := r.do("GET", "vc", "read", url.Values{"path": {"/f.txt"}}, nil); string(got.body) != "two" {
		t.Fatalf("after refused writes: %q", got.body)
	}
	// a file where a folder is needed
	if x := r.put("vc", "/f.txt/under", []byte("x"), nil); x.status != 409 {
		t.Fatalf("put under a file: %d %s", x.status, x.body)
	}
}

// A conditional write checked the version, then renamed over the file in
// a second step: writers from the same version could all pass the check
// and all be acknowledged while one overwrote the others. The check is
// now part of the rename's transaction. "*" (exists) on a missing file
// fails instead of creating it.
func TestConditionalWritesAreAtomic(t *testing.T) {
	r := newRig(t)
	if x := r.put("va", "/missing.txt", []byte("x"), url.Values{"if": {"*"}}); x.status != 412 {
		t.Fatalf("if=* on a missing file: %d %s", x.status, x.body)
	}
	if got := r.do("GET", "va", "read", url.Values{"path": {"/missing.txt"}}, nil); got.status != 404 {
		t.Fatalf("if=* created the file: %d", got.status)
	}
	x := r.put("va", "/f.txt", []byte("base"), nil)
	if x.status != 201 {
		t.Fatalf("create: %d %s", x.status, x.body)
	}
	if x := r.put("va", "/f.txt", []byte("star"), url.Values{"if": {"*"}}); x.status != 201 {
		t.Fatalf("if=* on an existing file: %d %s", x.status, x.body)
	}
	fp := r.put("va", "/f.txt", []byte("base"), nil).json(t)["entry"].(map[string]any)["fp"].(string)
	const n = 16
	var wg sync.WaitGroup
	won := make(chan string, n)
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			body := fmt.Sprintf("writer %d", i)
			x := r.put("va", "/f.txt", []byte(body), url.Values{"if": {fp}})
			switch x.status {
			case 201:
				won <- body
			case 412:
			default:
				t.Errorf("writer %d: %d %s", i, x.status, x.body)
			}
		}(i)
	}
	wg.Wait()
	close(won)
	var wins []string
	for b := range won {
		wins = append(wins, b)
	}
	if len(wins) != 1 {
		t.Fatalf("%d writers from one version acknowledged (%v), want exactly 1", len(wins), wins)
	}
	if got := r.do("GET", "va", "read", url.Values{"path": {"/f.txt"}}, nil); string(got.body) != wins[0] {
		t.Fatalf("the file holds %q, the acknowledged write was %q", got.body, wins[0])
	}
}

// Reads at a stamp see the volume as it was then.
func TestReadAtStamp(t *testing.T) {
	r := newRig(t)
	r.put("vt", "/a.txt", []byte("version one"), nil)
	s1 := r.do("GET", "vt", "head", nil, nil).json(t)["stamp"].(string)
	r.put("vt", "/a.txt", []byte("version two, longer"), nil)
	r.put("vt", "/b.txt", []byte("new"), nil)
	if got := r.do("GET", "vt", "read", url.Values{"path": {"/a.txt"}, "at": {s1}}, nil); string(got.body) != "version one" {
		t.Fatalf("read at s1: %q", got.body)
	}
	if got := r.do("GET", "vt", "read", url.Values{"path": {"/a.txt"}}, nil); string(got.body) != "version two, longer" {
		t.Fatalf("read at head: %q", got.body)
	}
	old := entries(t, r.do("GET", "vt", "list", url.Values{"recursive": {"1"}, "at": {s1}}, nil).json(t))
	if old["/b.txt"] != nil || old["/a.txt"] == nil {
		t.Fatalf("list at s1: %v", old)
	}
	if x := r.do("GET", "vt", "read", url.Values{"path": {"/a.txt"}, "at": {"zz"}}, nil); x.status != 400 {
		t.Fatalf("bad stamp: %d", x.status)
	}
}

func TestMkdirMoveRemove(t *testing.T) {
	r := newRig(t)
	if x := r.do("POST", "vm", "mkdir", url.Values{"path": {"/x/y/z"}}, nil); x.status != 201 {
		t.Fatalf("mkdir -p: %d %s", x.status, x.body)
	}
	if x := r.do("POST", "vm", "mkdir", url.Values{"path": {"/x/y/z"}}, nil); x.status != 201 {
		t.Fatalf("mkdir of an existing folder: %d %s", x.status, x.body)
	}
	r.put("vm", "/x/y/z/f", []byte("f"), nil)
	r.put("vm", "/x/g", []byte("g"), nil)
	if x := r.do("POST", "vm", "mkdir", url.Values{"path": {"/x/g"}}, nil); x.status != 409 {
		t.Fatalf("mkdir over a file: %d", x.status)
	}
	if x := r.do("POST", "vm", "move", url.Values{"src": {"/x/g"}, "dst": {"/x/y/z/f"}}, nil); x.status != 409 {
		t.Fatalf("move onto an existing file without overwrite: %d %s", x.status, x.body)
	}
	if x := r.do("POST", "vm", "move", url.Values{"src": {"/x/g"}, "dst": {"/x/h"}}, nil); x.status != 200 {
		t.Fatalf("move: %d %s", x.status, x.body)
	}
	if x := r.do("DELETE", "vm", "file", url.Values{"path": {"/x/y"}}, nil); x.status != 409 {
		t.Fatalf("rmdir of a non-empty folder: %d %s", x.status, x.body)
	}
	if x := r.do("DELETE", "vm", "file", url.Values{"path": {"/x/y"}, "recursive": {"1"}}, nil); x.status != 200 {
		t.Fatalf("recursive remove: %d %s", x.status, x.body)
	}
	all := entries(t, r.do("GET", "vm", "list", url.Values{"recursive": {"1"}}, nil).json(t))
	if len(all) != 2 || all["/x"] == nil || all["/x/h"] == nil {
		t.Fatalf("after move and remove: %v", all)
	}
	if x := r.do("DELETE", "vm", "file", url.Values{"path": {"/"}}, nil); x.status != 400 {
		t.Fatalf("remove root: %d", x.status)
	}
	if x := r.put("vm", "/x/../etc", []byte("x"), nil); x.status != 400 {
		t.Fatalf("dot-dot path: %d", x.status)
	}
}

func TestMoveMakesDestinationFolders(t *testing.T) {
	r := newRig(t)
	r.put("vm", "/a", []byte("a"), nil)
	if x := r.do("POST", "vm", "move", url.Values{"src": {"/a"}, "dst": {"/n/m/a"}}, nil); x.status != 200 {
		t.Fatalf("move into folders that do not exist: %d %s", x.status, x.body)
	}
	all := entries(t, r.do("GET", "vm", "list", url.Values{"recursive": {"1"}}, nil).json(t))
	if all["/n/m/a"] == nil || all["/a"] != nil {
		t.Fatalf("after the move: %v", all)
	}
	if x := r.do("POST", "vm", "move", url.Values{"src": {"/missing"}, "dst": {"/p/q"}}, nil); x.status != 404 {
		t.Fatalf("move of a missing file: %d %s", x.status, x.body)
	}
}

// A converter's tree: links (made, kept, replaced) and a folder's own mode
// and mtime, set after its children.
func TestSymlinkAndFolderAttrs(t *testing.T) {
	r := newRig(t)
	link := func(path, target string) resp {
		return r.do("POST", "va", "symlink", url.Values{"path": {path}, "target": {target}, "mtime_ms": {"1700000000123"}}, nil)
	}
	if x := link("/d/l", "../t"); x.status != 201 {
		t.Fatalf("symlink: %d %s", x.status, x.body)
	}
	if x := link("/d/l", "../t"); x.status != 201 {
		t.Fatalf("the same link again: %d %s", x.status, x.body)
	}
	if x := link("/d/l", "other"); x.status != 201 {
		t.Fatalf("a link replaced: %d %s", x.status, x.body)
	}
	r.put("va", "/d/f", []byte("x"), url.Values{"mode": {"0"}})
	r.do("POST", "va", "mkdir", url.Values{"path": {"/zero"}, "mode": {"0"}}, nil)
	if x := link("/d/f", "t"); x.status != 409 {
		t.Fatalf("a link over a file: %d", x.status)
	}
	if x := link("/d/e", ""); x.status != 400 {
		t.Fatalf("an empty target: %d", x.status)
	}
	if x := r.do("POST", "va", "mkdir", url.Values{"path": {"/d"}, "mode": {"700"}, "mtime_ms": {"1600000000000"}}, nil); x.status != 201 {
		t.Fatalf("mkdir with attrs: %d %s", x.status, x.body)
	}
	es := entries(t, r.do("GET", "va", "list", url.Values{"path": {"/"}, "recursive": {"1"}}, nil).json(t))
	for _, p := range []string{"/zero", "/d/f"} {
		if e := es[p]; e == nil || int64(e["mode"].(float64))&0o7777 != 0 {
			t.Fatalf("lost mode 000 for %s: %v", p, e)
		}
	}
	if l := es["/d/l"]; l["type"] != "symlink" || l["symlink_target"] != "other" || int64(l["mtime"].(float64)) != 1700000000123 {
		t.Fatalf("the link: %v", l)
	}
	if d := es["/d"]; int64(d["mode"].(float64))&0o7777 != 0o700 || int64(d["mtime"].(float64)) != 1600000000000 {
		t.Fatalf("the folder: %v", d)
	}
}

// chmod and touch -m from a mount outside our hosts: the attributes change,
// the file's bytes and fingerprint do not; a missing path is a 404, a link
// takes no mode.
func TestSetattr(t *testing.T) {
	r := newRig(t)
	put := r.put("va", "/a/run.sh", []byte("#!/bin/sh\n"), nil).json(t)
	fp := put["entry"].(map[string]any)["fp"]
	attr := func(path string, q url.Values) resp {
		q.Set("path", path)
		return r.do("POST", "va", "attr", q, nil)
	}
	x := attr("/a/run.sh", url.Values{"mode": {"755"}, "mtime_ms": {"1700000000456"}})
	if x.status != 200 {
		t.Fatalf("attr: %d %s", x.status, x.body)
	}
	e := x.json(t)["entry"].(map[string]any)
	if int64(e["mode"].(float64))&0o7777 != 0o755 || int64(e["mtime"].(float64)) != 1700000000456 || e["fp"] != fp {
		t.Fatalf("after attr: %v (fp before %v)", e, fp)
	}
	if b := r.do("GET", "va", "read", url.Values{"path": {"/a/run.sh"}}, nil); string(b.body) != "#!/bin/sh\n" {
		t.Fatalf("the bytes changed: %q", b.body)
	}
	if x := attr("/a", url.Values{"mode": {"700"}}); x.status != 200 {
		t.Fatalf("a folder: %d %s", x.status, x.body)
	}
	if x := attr("/a/missing", url.Values{"mode": {"600"}}); x.status != 404 {
		t.Fatalf("a missing path: %d %s", x.status, x.body)
	}
	if x := attr("/a/run.sh", url.Values{}); x.status != 400 {
		t.Fatalf("nothing to set: %d", x.status)
	}
	r.do("POST", "va", "symlink", url.Values{"path": {"/a/l"}, "target": {"run.sh"}}, nil)
	if x := attr("/a/l", url.Values{"mode": {"600"}}); x.status != 400 {
		t.Fatalf("a link's mode: %d", x.status)
	}
	if x := attr("/a/l", url.Values{"mtime_ms": {"1600000000000"}}); x.status != 200 {
		t.Fatalf("a link's mtime: %d %s", x.status, x.body)
	}
}

// What changed between two stamps, from the log: each entry once, however
// often written; made-then-removed counts nothing.
func TestChangesBetweenStamps(t *testing.T) {
	r := newRig(t)
	head := func() string { return r.do("GET", "vc", "head", nil, nil).json(t)["stamp"].(string) }
	r.put("vc", "/a.txt", []byte("1"), nil)
	r.put("vc", "/b.txt", []byte("1"), nil)
	r.put("vc", "/m.txt", []byte("1"), nil)
	s1 := head()
	for i := 0; i < 5; i++ {
		r.put("vc", "/a.txt", []byte(fmt.Sprint(i)), nil) // edited 5 times: 1 change
	}
	r.put("vc", "/c.txt", []byte("new"), nil)                                           // created
	r.do("DELETE", "vc", "file", url.Values{"path": {"/b.txt"}}, nil)                   // deleted
	r.do("POST", "vc", "move", url.Values{"src": {"/m.txt"}, "dst": {"/d/m.txt"}}, nil) // moved (and /d made)
	r.put("vc", "/tmp.txt", []byte("x"), nil)
	r.do("DELETE", "vc", "file", url.Values{"path": {"/tmp.txt"}}, nil) // made and removed: nothing
	s2 := head()
	c := r.do("GET", "vc", "changes", url.Values{"from": {s1}, "to": {s2}}, nil).json(t)
	if c["changed"] != float64(4) || c["deleted"] != float64(1) { // a, c, d, d/m.txt; b
		t.Fatalf("changes: %v", c)
	}
	if z := r.do("GET", "vc", "changes", url.Values{"from": {s2}, "to": {s2}}, nil).json(t); z["changed"] != float64(0) || z["deleted"] != float64(0) {
		t.Fatalf("no changes: %v", z)
	}
}

// An idle writer's data cache goes with it; what it wrote still reads.
func TestReapDropsDataCache(t *testing.T) {
	r := newRig(t)
	body := randBytes(200 << 10)
	if x := r.put("vreap", "/a.bin", body, nil); x.status != 200 && x.status != 201 {
		t.Fatalf("put: %d %s", x.status, x.body)
	}
	dir := filepath.Join(r.api.cfg.Cache, "vreap", "data")
	if _, err := os.Stat(dir); err != nil {
		t.Fatalf("no data cache while the writer is open: %v", err)
	}
	r.api.reap(0)
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Fatalf("data cache still there after the writer closed: %v", err)
	}
	if olds, _ := filepath.Glob(dir + ".old.*"); len(olds) != 0 {
		t.Fatalf("left behind: %v", olds)
	}
	x := r.do("GET", "vreap", "read", url.Values{"path": {"/a.bin"}}, nil)
	if x.status != 200 || !bytes.Equal(x.body, body) {
		t.Fatalf("read after the cache went: %d, %d bytes", x.status, len(x.body))
	}
	// A second write opens a new writer, which works as before.
	if x := r.put("vreap", "/b.bin", body[:10], nil); x.status != 200 && x.status != 201 {
		t.Fatalf("put after reap: %d %s", x.status, x.body)
	}
}

func TestConversionFence(t *testing.T) {
	r := newRig(t)
	const vol = "switch"
	const op = "conversion-fence"
	m := r.mount(vol, "host/switch", nil)
	if x := r.put(vol, "/before", []byte("old"), nil); x.status != 201 {
		t.Fatal(x.status, string(x.body))
	}
	read := func() string { return r.do("GET", vol, op, nil, nil).json(t)["token"].(string) }
	set := func(expected, state string, status int) string {
		t.Helper()
		x := r.do("POST", vol, op, url.Values{"expected": {expected}, "state": {state}}, nil)
		if x.status != status {
			t.Fatalf("fence %s: %d %s", state, x.status, x.body)
		}
		if status != 200 {
			return ""
		}
		return x.json(t)["token"].(string)
	}
	first := set(read(), "frozen", 200)
	second := set(first, "frozen", 200)
	set(first, "open", 409) // delayed abort of the first run
	if second != read() {
		t.Fatal("lost successor fence")
	}
	if x := r.put(vol, "/before", []byte("new"), nil); x.status < 400 {
		t.Fatal("API write passed through frozen volume")
	}
	if _, e := m.LibCreateFile(wire2.RootIno, "later", []byte("data")); e == 0 {
		t.Fatal("mount write passed through frozen volume")
	}
	if x := r.do("GET", vol, "read", url.Values{"path": {"/before"}}, nil); x.status != 200 || string(x.body) != "old" {
		t.Fatalf("read while frozen: %d %s", x.status, x.body)
	}
	set(second, "open", 200)
	if x := r.put(vol, "/before", []byte("new"), nil); x.status != 201 {
		t.Fatal(x.status, string(x.body))
	}
	// The mount can create names reserved by the file API. A successful
	// conversion must never certify the filtered tree as complete.
	if _, e := m.LibCreateFile(wire2.RootIno, ".pt-put-report", []byte("user file")); e != 0 {
		t.Fatal(e)
	}
	// A writer outside this API also prevents the transaction from
	// freezing between temporary creation and publication.
	set(read(), "frozen", 409)
	if x := r.do("GET", vol, "list", url.Values{"recursive": {"1"}, "conversion": {"1"}}, nil); x.status != 409 {
		t.Fatalf("conversion silently filtered a reserved path: %d %s", x.status, x.body)
	}
}
