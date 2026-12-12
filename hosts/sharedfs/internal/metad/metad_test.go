package metad

import (
	"bufio"
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// Backend: memKV by default; real FoundationDB with -tags fdb and SFS_FDB=1
// (keys under a random "sfstest-*" prefix, wiped afterwards;
// SFS_TEST_PREFIX replaces "sfstest" on a store others use too).
func testKV(t *testing.T) (KV, string) {
	base := "sfstest"
	if p := os.Getenv("SFS_TEST_PREFIX"); p != "" {
		base = p
	}
	if dsn := os.Getenv("SFS_PG"); dsn != "" { // -tags pg: real PostgreSQL
		kv, err := OpenKV("pg", dsn)
		if err != nil {
			t.Fatal(err)
		}
		var b [6]byte
		rand.Read(b[:])
		return kv, base + "-" + hex.EncodeToString(b[:])
	}
	if os.Getenv("SFS_FDB") != "" {
		kv, err := OpenKV("fdb", os.Getenv("SFS_FDB_CLUSTER"))
		if err != nil {
			t.Fatal(err)
		}
		var b [6]byte
		rand.Read(b[:])
		return kv, base + "-" + hex.EncodeToString(b[:])
	}
	return NewMemKV(), "sfstest"
}

type tenv struct {
	fake   *fakeS3 // s3Env (sweep_test.go)
	t      *testing.T
	s      *Server
	kv     KV
	prefix string
	ops    string
	http   string
}

func newEnv(t *testing.T, mod func(*Config)) *tenv {
	t.Helper()
	kv, prefix := testKV(t)
	return newEnvOn(t, kv, prefix, mod)
}

// newEnvOn: newEnv on a given store.
func newEnvOn(t *testing.T, kv KV, prefix string, mod func(*Config)) *tenv {
	t.Helper()
	cfg := DefaultConfig()
	cfg.Prefix, cfg.Chunks, cfg.Fsync = prefix, t.TempDir(), false
	if mod != nil {
		mod(&cfg)
	}
	s, err := New(cfg, kv)
	if err != nil {
		t.Fatal(err)
	}
	ol, _ := net.Listen("tcp", "127.0.0.1:0")
	hl, _ := net.Listen("tcp", "127.0.0.1:0")
	s.Serve(ol, hl)
	e := &tenv{t: t, s: s, kv: kv, prefix: prefix, ops: ol.Addr().String(), http: hl.Addr().String()}
	t.Cleanup(func() {
		s.Close()
		if os.Getenv("SFS_FDB") != "" {
			s.mu.Lock()
			for n := range s.vols {
				Wipe(kv, prefix, n)
			}
			s.mu.Unlock()
		}
		kv.Close() // Postgres: the test's pools
	})
	return e
}

type tc struct {
	t     *testing.T
	nc    net.Conn
	wmu   sync.Mutex
	id    atomic.Uint64
	mu    sync.Mutex
	resps map[uint64]chan *wire2.RespL
	evs   chan wire2.Event
	rcall chan wire2.Recall
	rsync chan wire2.Resync
	hok   wire2.HelloOK
	cid   string
	credk chan wire2.Access // FCredOK frames
	ferr  chan string       // the FError a session ended with
	dead  chan struct{}     // the connection ended
}

func (e *tenv) dial(vol, cid string, sub bool, from string) *tc {
	return dialNC(e.t, mustDial(e.t, e.ops), vol, cid, sub, from)
}

func mustDial(t *testing.T, addr string) net.Conn {
	nc, err := net.Dial("tcp", addr)
	if err != nil {
		t.Fatal(err)
	}
	return nc
}

func dialNC(t *testing.T, nc net.Conn, vol, cid string, sub bool, from string) *tc {
	t.Helper()
	return dialHello(t, nc, wire2.Hello{Volume: vol, ClientID: cid, Epoch: "e1", Create: true, Subscribe: sub, FromStamp: from})
}

func dialHello(t *testing.T, nc net.Conn, h wire2.Hello) *tc {
	t.Helper()
	wire.WriteFrame(nc, wire2.FHello, h)
	br := bufio.NewReader(nc)
	typ, js, _, err := wire.ReadFrame(br)
	if err != nil || typ != wire2.FHelloOK {
		t.Fatalf("hello: %v %d %s", err, typ, js)
	}
	c := &tc{t: t, nc: nc, resps: map[uint64]chan *wire2.RespL{}, evs: make(chan wire2.Event, 1<<16),
		rcall: make(chan wire2.Recall, 64),
		rsync: make(chan wire2.Resync, 16), cid: h.ClientID,
		credk: make(chan wire2.Access, 16), ferr: make(chan string, 1), dead: make(chan struct{})}
	json.Unmarshal(js, &c.hok)
	go func() {
		defer close(c.dead)
		for {
			typ, js, pl, err := wire.ReadFrame(br)
			if err != nil {
				return
			}
			switch typ {
			case wire2.FCredOK:
				var a wire2.Access
				json.Unmarshal(js, &a)
				c.credk <- a
			case wire2.FError:
				var em wire.ErrorMsg
				json.Unmarshal(js, &em)
				select {
				case c.ferr <- em.Error:
				default:
				}
			case wire2.FRecall:
				var rc wire2.Recall
				json.Unmarshal(js, &rc)
				c.rcall <- rc
			case wire2.FResp:
				var r wire2.RespL
				json.Unmarshal(js, &r)
				if r.DataLen > 0 {
					r.Data = pl[:r.DataLen]
				}
				c.mu.Lock()
				ch := c.resps[r.ID]
				c.mu.Unlock()
				ch <- &r
			case wire2.FEvents:
				var es wire2.Events
				json.Unmarshal(js, &es)
				for _, e := range es.Events {
					c.evs <- e
				}
			case wire2.FResync:
				var r wire2.Resync
				json.Unmarshal(js, &r)
				c.rsync <- r
			}
		}
	}()
	return c
}

// send pipelines a request; wait for it with the returned func.
func (c *tc) send(r wire2.Req) func() *wire2.Resp {
	w := c.sendL(wire2.ReqL{Req: r})
	return func() *wire2.Resp {
		resp := &w().Resp
		// admission shed (nothing was done): retry, as client2 does
		for i := 0; resp.Errno == wire2.EBUSY && strings.HasPrefix(resp.Detail, "metad overloaded") && i < 50; i++ {
			time.Sleep(100 * time.Millisecond)
			resp = &c.sendL(wire2.ReqL{Req: r})().Resp
		}
		return resp
	}
}

func (c *tc) sendL(r wire2.ReqL) func() *wire2.RespL {
	r.ID = c.id.Add(1)
	ch := make(chan *wire2.RespL, 1)
	c.mu.Lock()
	c.resps[r.ID] = ch
	c.mu.Unlock()
	var pl []byte
	if r.Op == wire2.OBatch {
		pl = wire2.EncodeBatch(&r)
	} else {
		r.DataLen = len(r.Data)
		pl = r.Data
	}
	c.wmu.Lock()
	err := wire.WriteFrame(c.nc, wire2.FReq, r, pl)
	c.wmu.Unlock()
	if err != nil {
		c.t.Fatal(err)
	}
	return func() *wire2.RespL {
		select {
		case resp := <-ch:
			return resp
		case <-time.After(30 * time.Second):
			c.t.Fatalf("timeout waiting for %s", r.Op)
			return nil
		}
	}
}

func (c *tc) doL(r wire2.ReqL) *wire2.RespL { return c.sendL(r)() }

func (c *tc) do(r wire2.Req) *wire2.Resp { return c.send(r)() }

func (c *tc) ok(r wire2.Req) *wire2.Resp {
	c.t.Helper()
	resp := c.do(r)
	if resp.Errno != 0 {
		c.t.Fatalf("%s %+v: errno %d %s", r.Op, r, resp.Errno, resp.Detail)
	}
	return resp
}

func (c *tc) errno(r wire2.Req, want int) {
	c.t.Helper()
	if resp := c.do(r); resp.Errno != want {
		c.t.Fatalf("%s %s/%s: errno %d (%s), want %d", r.Op, r.Name, r.Name2, resp.Errno, resp.Detail, want)
	}
}

func (c *tc) event(want string) wire2.Event {
	c.t.Helper()
	for {
		select {
		case e := <-c.evs:
			if want == "" || e.Kind == want {
				return e
			}
		case <-time.After(10 * time.Second):
			c.t.Fatalf("no %s event", want)
		}
	}
}

func create(p uint64, n string) wire2.Req {
	return wire2.Req{Op: wire2.OCreate, Parent: p, Name: n, Mode: 0o644, Excl: true}
}
func mkdir(p uint64, n string) wire2.Req { return wire2.Req{Op: wire2.OMkdir, Parent: p, Name: n} }

const root = wire2.RootIno

// ---------------- namespace ----------------

func TestCreateLookupExcl(t *testing.T) {
	e := newEnv(t, nil)
	c := e.dial("v", "A", false, "")
	if c.hok.Root.Ino != root || c.hok.Root.Type != "d" || c.hok.Head == "" {
		t.Fatalf("hello %+v", c.hok)
	}
	r := c.ok(create(root, "a.txt"))
	if r.Inode.Type != "f" || r.Inode.Nlink != 1 || r.Stamp == "" {
		t.Fatalf("create %+v", r)
	}
	l := c.ok(wire2.Req{Op: wire2.OLookup, Parent: root, Name: "a.txt"})
	if l.Inode.Ino != r.Inode.Ino {
		t.Fatal("lookup ino")
	}
	c.errno(create(root, "a.txt"), wire2.EEXIST)
	ne := create(root, "a.txt")
	ne.Excl = false
	x := c.ok(ne)
	if !x.Existed || x.Inode.Ino != r.Inode.Ino || x.Stamp != "" {
		t.Fatalf("non-excl create of existing %+v", x)
	}
	c.errno(wire2.Req{Op: wire2.OLookup, Parent: root, Name: "nope"}, wire2.ENOENT)
	c.errno(create(r.Inode.Ino, "x"), wire2.ENOTDIR)
	c.errno(create(root, "a/b"), wire2.EINVAL)
	c.errno(create(99999, "x"), wire2.ENOENT)
	// client-chosen inode numbers from a reserved range
	a := c.ok(wire2.Req{Op: wire2.OAllocInos})
	b := c.ok(wire2.Req{Op: wire2.OAllocInos})
	if b.First != a.First+wire2.InoRange {
		t.Fatalf("ranges %d %d", a.First, b.First)
	}
	cr := create(root, "mine")
	cr.NewIno = a.First
	if got := c.ok(cr); got.Inode.Ino != a.First {
		t.Fatal("NewIno ignored")
	}
	cr.Name = "dup-ino"
	c.errno(cr, wire2.EINVAL)
	sl := c.ok(wire2.Req{Op: wire2.OSymlink, Parent: root, Name: "ln", Target: "a.txt"})
	if sl.Inode.Type != "l" || sl.Inode.Target != "a.txt" || sl.Inode.Size != 5 {
		t.Fatalf("symlink %+v", sl.Inode)
	}
}

func TestReaddirPaging(t *testing.T) {
	e := newEnv(t, nil)
	c := e.dial("v", "A", false, "")
	d := c.ok(mkdir(root, "big")).Inode.Ino
	const n = 2500
	var ws []func() *wire2.Resp
	for i := 0; i < n; i++ {
		ws = append(ws, c.send(create(d, fmt.Sprintf("f%05d", i))))
	}
	for _, w := range ws {
		if r := w(); r.Errno != 0 {
			t.Fatal(r.Detail)
		}
	}
	seen, cur, pages := 0, "", 0
	for {
		r := c.ok(wire2.Req{Op: wire2.OReaddir, Ino: d, Cursor: cur, Limit: 1000})
		for i, de := range r.Dirents {
			if de.Name != fmt.Sprintf("f%05d", seen+i) || de.Type != "f" {
				t.Fatalf("entry %d = %+v", seen+i, de)
			}
		}
		seen += len(r.Dirents)
		pages++
		if r.Cursor == "" {
			break
		}
		cur = r.Cursor
	}
	if seen != n || pages != 3 {
		t.Fatalf("seen %d in %d pages", seen, pages)
	}
	st := c.ok(wire2.Req{Op: wire2.OStatfs})
	if st.Statfs.Files != n+1 {
		t.Fatalf("statfs %+v", st.Statfs)
	}
}

func TestUnlinkLinkRmdir(t *testing.T) {
	e := newEnv(t, nil)
	c := e.dial("v", "A", false, "")
	f := c.ok(create(root, "f")).Inode.Ino
	c.ok(wire2.Req{Op: wire2.OPublish, Ino: f, Size: 3, Data: []byte("abc")})
	d := c.ok(mkdir(root, "d")).Inode.Ino
	l := c.ok(wire2.Req{Op: wire2.OLink, Ino: f, Parent: d, Name: "hard"})
	if l.Inode.Nlink != 2 {
		t.Fatalf("link nlink %d", l.Inode.Nlink)
	}
	c.errno(wire2.Req{Op: wire2.OLink, Ino: d, Parent: root, Name: "dl"}, EPERM)
	c.errno(wire2.Req{Op: wire2.OLink, Ino: f, Parent: d, Name: "hard"}, wire2.EEXIST)
	u := c.ok(wire2.Req{Op: wire2.OUnlink, Parent: root, Name: "f"})
	if u.Inode == nil || u.Inode.Nlink != 1 {
		t.Fatalf("unlink with remaining link %+v", u)
	}
	c.errno(wire2.Req{Op: wire2.ORmdir, Parent: root, Name: "d"}, wire2.ENOTEMPTY)
	c.errno(wire2.Req{Op: wire2.OUnlink, Parent: root, Name: "d"}, wire2.EISDIR)
	c.errno(wire2.Req{Op: wire2.ORmdir, Parent: d, Name: "hard"}, wire2.ENOTDIR)
	c.ok(wire2.Req{Op: wire2.OUnlink, Parent: d, Name: "hard"})
	c.errno(wire2.Req{Op: wire2.OGetattr, Ino: f}, wire2.ENOENT)
	// the last version stays readable from history (open handles elsewhere)
	gc := c.ok(wire2.Req{Op: wire2.OGetChunks, Ino: f, Ver: 2})
	if gc.Inode == nil || string(gc.Inode.Inline) != "abc" {
		t.Fatalf("hist %+v", gc.Inode)
	}
	c.ok(wire2.Req{Op: wire2.ORmdir, Parent: root, Name: "d"})
	c.errno(wire2.Req{Op: wire2.ORmdir, Parent: root, Name: "d"}, wire2.ENOENT)
}

func TestRename(t *testing.T) {
	e := newEnv(t, nil)
	c := e.dial("v", "A", false, "")
	a := c.ok(create(root, "a")).Inode.Ino
	b := c.ok(create(root, "b")).Inode.Ino
	// replace
	r := c.ok(wire2.Req{Op: wire2.ORename, Parent: root, Name: "a", Parent2: root, Name2: "b"})
	if r.Inode2 == nil || r.Inode2.Ino != b {
		t.Fatalf("replaced %+v", r.Inode2)
	}
	if c.ok(wire2.Req{Op: wire2.OLookup, Parent: root, Name: "b"}).Inode.Ino != a {
		t.Fatal("b is not a")
	}
	c.errno(wire2.Req{Op: wire2.OGetattr, Ino: b}, wire2.ENOENT)
	c.errno(wire2.Req{Op: wire2.OLookup, Parent: root, Name: "a"}, wire2.ENOENT)
	// NOREPLACE
	c.ok(create(root, "c"))
	c.errno(wire2.Req{Op: wire2.ORename, Parent: root, Name: "b", Parent2: root, Name2: "c", Flags: 1}, wire2.EEXIST)
	// EXCHANGE
	cIno := c.ok(wire2.Req{Op: wire2.OLookup, Parent: root, Name: "c"}).Inode.Ino
	c.ok(wire2.Req{Op: wire2.ORename, Parent: root, Name: "b", Parent2: root, Name2: "c", Flags: 2})
	if c.ok(wire2.Req{Op: wire2.OLookup, Parent: root, Name: "b"}).Inode.Ino != cIno ||
		c.ok(wire2.Req{Op: wire2.OLookup, Parent: root, Name: "c"}).Inode.Ino != a {
		t.Fatal("exchange")
	}
	// dir rename is one dentry move: children resolve under the new name
	d1 := c.ok(mkdir(root, "d1")).Inode.Ino
	sub := c.ok(mkdir(d1, "sub")).Inode.Ino
	leaf := c.ok(create(sub, "leaf")).Inode.Ino
	d2 := c.ok(mkdir(root, "d2")).Inode.Ino
	c.ok(wire2.Req{Op: wire2.ORename, Parent: root, Name: "d1", Parent2: d2, Name2: "moved"})
	if c.ok(wire2.Req{Op: wire2.OLookup, Parent: sub, Name: "leaf"}).Inode.Ino != leaf {
		t.Fatal("leaf lost")
	}
	// into own subtree
	c.errno(wire2.Req{Op: wire2.ORename, Parent: root, Name: "d2", Parent2: sub, Name2: "loop"}, wire2.EINVAL)
	// type rules
	c.ok(create(d2, "file"))
	c.errno(wire2.Req{Op: wire2.ORename, Parent: d2, Name: "file", Parent2: root, Name2: "d2"}, wire2.EISDIR)
	c.errno(wire2.Req{Op: wire2.ORename, Parent: d2, Name: "moved", Parent2: d2, Name2: "file"}, wire2.ENOTDIR)
	e1 := c.ok(mkdir(root, "empty")).Inode.Ino
	c.errno(wire2.Req{Op: wire2.ORename, Parent: root, Name: "empty", Parent2: root, Name2: "d2"}, wire2.ENOTEMPTY)
	c.ok(wire2.Req{Op: wire2.ORename, Parent: root, Name: "d2", Parent2: root, Name2: "empty"})
	c.errno(wire2.Req{Op: wire2.OGetattr, Ino: e1}, wire2.ENOENT)
	c.errno(wire2.Req{Op: wire2.ORename, Parent: root, Name: "nope", Parent2: root, Name2: "x"}, wire2.ENOENT)
	if r := c.ok(wire2.Req{Op: wire2.ORename, Parent: root, Name: "b", Parent2: root, Name2: "b"}); r.Stamp != "" {
		t.Fatal("self rename logged")
	}
}

func TestPublishVersionsAndTruncate(t *testing.T) {
	e := newEnv(t, nil)
	c := e.dial("v", "A", false, "")
	c2 := e.dial("v", "B", false, "")
	f := c.ok(create(root, "f")).Inode.Ino
	p1 := c.ok(wire2.Req{Op: wire2.OPublish, Ino: f, Size: 5, Data: []byte("hello")})
	if p1.Inode.Ver != 2 || string(p1.Inode.Inline) != "hello" {
		t.Fatalf("p1 %+v", p1.Inode)
	}
	c2.errno(wire2.Req{Op: wire2.OPublish, Ino: f, BaseVer: 7, Size: 1, Data: []byte("x")}, wire2.ESTALE)
	// a chunked version
	data := bytes.Repeat([]byte("z"), wire2.ChunkSize+100)
	sh0, sh1 := shaHex(data[:wire2.ChunkSize]), shaHex(data[wire2.ChunkSize:])
	putChunk(t, e.http, data[:wire2.ChunkSize])
	putChunk(t, e.http, data[wire2.ChunkSize:])
	p2 := c2.ok(wire2.Req{Op: wire2.OPublish, Ino: f, BaseVer: 2, Size: int64(len(data)), Chunks: []string{sh0, sh1}})
	if p2.Inode.Ver != 3 || p2.Inode.NChunks != 2 || p2.Inode.Inline != nil {
		t.Fatalf("p2 %+v", p2.Inode)
	}
	gc := c.ok(wire2.Req{Op: wire2.OGetChunks, Ino: f})
	if len(gc.Chunks) != 2 || gc.Chunks[0] != sh0 || gc.Chunks[1] != sh1 {
		t.Fatalf("chunks %v", gc.Chunks)
	}
	if old := c.ok(wire2.Req{Op: wire2.OGetChunks, Ino: f, Ver: 2}); string(old.Inode.Inline) != "hello" {
		t.Fatal("history")
	}
	c.errno(wire2.Req{Op: wire2.OPublish, Ino: f, Size: 10, Chunks: []string{sh0, sh1}}, wire2.EINVAL)
	c.errno(wire2.Req{Op: wire2.OPublish, Ino: f, Size: 9000, Data: make([]byte, 9000)}, wire2.EINVAL)
	// truncate into the middle of chunk 0: re-cut, chunk 1 dropped
	tr := c.ok(wire2.Req{Op: wire2.OSetattr, Ino: f, Set: wire2.SetSize, Size: 100000})
	if tr.Inode.Ver != 4 || tr.Inode.NChunks != 1 || tr.Inode.Size != 100000 {
		t.Fatalf("truncate %+v", tr.Inode)
	}
	gc = c.ok(wire2.Req{Op: wire2.OGetChunks, Ino: f})
	if len(gc.Chunks) != 1 || gc.Chunks[0] != shaHex(data[:100000]) || !e.s.chunks.Has(gc.Chunks[0]) {
		t.Fatalf("re-cut chunk %v", gc.Chunks)
	}
	// grow: existing chunk unchanged, tail is a hole
	g := c.ok(wire2.Req{Op: wire2.OSetattr, Ino: f, Set: wire2.SetSize, Size: 3 * wire2.ChunkSize})
	gc = c.ok(wire2.Req{Op: wire2.OGetChunks, Ino: f})
	if g.Inode.NChunks != 3 || len(gc.Chunks) != 3 || gc.Chunks[1] != "" || gc.Chunks[2] != "" {
		t.Fatalf("grow %+v %v", g.Inode, gc.Chunks)
	}
	// inline file truncated past InlineMax becomes chunk 0
	h := c.ok(create(root, "h")).Inode.Ino
	c.ok(wire2.Req{Op: wire2.OPublish, Ino: h, Size: 3, Data: []byte("abc")})
	c.ok(wire2.Req{Op: wire2.OSetattr, Ino: h, Set: wire2.SetSize, Size: 20000})
	gc = c.ok(wire2.Req{Op: wire2.OGetChunks, Ino: h})
	if gc.Inode.NChunks != 1 || gc.Chunks[0] != shaHex([]byte("abc")) {
		t.Fatalf("inline→chunk %+v %v", gc.Inode, gc.Chunks)
	}
	m := c.ok(wire2.Req{Op: wire2.OSetattr, Ino: h, Set: wire2.SetMode | wire2.SetMtime, Mode: 0o600, Mtime: 42})
	if m.Inode.Mode != 0o600 || m.Inode.Mtime != 42 || m.Inode.Ver != 3 {
		t.Fatalf("chmod %+v", m.Inode)
	}
}

func putChunk(t *testing.T, addr string, b []byte) http.Header {
	t.Helper()
	req, _ := http.NewRequest(http.MethodPut, "http://"+addr+"/chunk/"+shaHex(b), bytes.NewReader(b))
	resp, err := http.DefaultClient.Do(req)
	if err != nil || resp.StatusCode != 200 {
		t.Fatalf("put chunk: %v %v", err, resp)
	}
	resp.Body.Close()
	return resp.Header
}

func TestOverwriteEventAndStreamOrder(t *testing.T) {
	e := newEnv(t, nil)
	s1 := e.dial("v", "S1", true, "")
	a := e.dial("v", "A", false, "")
	b := e.dial("v", "B", false, "")
	f := a.ok(create(root, "f")).Inode.Ino
	a.ok(wire2.Req{Op: wire2.OPublish, Ino: f, Size: 1, Data: []byte("a")})
	b.ok(wire2.Req{Op: wire2.OPublish, Ino: f, Size: 1, Data: []byte("b")})
	s1.event(wire2.EvCreate)
	s1.event(wire2.EvPublish)
	ev := s1.event(wire2.EvPublish)
	if ev.Overwrote != "A" || ev.By != "B" || ev.Prev != 2 {
		t.Fatalf("overwrite event %+v", ev)
	}
	// create with data records its writer too (in the inode record)
	g := a.ok(wire2.Req{Op: wire2.OCreate, Parent: root, Name: "g", Size: 300, Data: bytes.Repeat([]byte("x"), 300)}).Inode.Ino
	b.ok(wire2.Req{Op: wire2.OPublish, Ino: g, Size: 1, Data: []byte("b")})
	s1.event(wire2.EvCreate)
	if ev := s1.event(wire2.EvPublish); ev.Overwrote != "A" || ev.By != "B" {
		t.Fatalf("overwrite after create-with-data %+v", ev)
	}
	// concurrent writers: two subscribers see the same total order
	s2 := e.dial("v", "S2", true, "")
	var wg sync.WaitGroup
	const per = 40
	for w := 0; w < 4; w++ {
		c := e.dial("v", fmt.Sprintf("W%d", w), false, "")
		wg.Add(1)
		go func(w int) {
			defer wg.Done()
			for i := 0; i < per; i++ {
				c.ok(create(root, fmt.Sprintf("w%d-%d", w, i)))
			}
		}(w)
	}
	wg.Wait()
	// (shared ops committed in one group share a stamp: non-decreasing)
	var o1, o2, n1 []string
	for len(o2) < 4*per {
		ev := s2.event(wire2.EvCreate)
		o2 = append(o2, ev.Stamp+ev.Name)
	}
	for len(o1) < 4*per {
		ev := s1.event(wire2.EvCreate)
		o1 = append(o1, ev.Stamp+ev.Name)
		n1 = append(n1, ev.Stamp)
	}
	for i := range o1 {
		if o1[i] != o2[i] || (i > 0 && n1[i] < n1[i-1]) {
			t.Fatalf("order differs/decreasing at %d", i)
		}
	}
	// resume from a stamp: exactly the events after it (after all of its group's)
	m := 100
	for m+1 < len(n1) && n1[m+1] == n1[m] {
		m++
	}
	s3 := e.dial("v", "S3", true, n1[m])
	for i := m + 1; i < len(o1); i++ {
		if ev := s3.event(wire2.EvCreate); ev.Stamp+ev.Name != o1[i] {
			t.Fatalf("resume %d: %s want %s", i, ev.Stamp+ev.Name, o1[i])
		}
	}
}

func TestIdempotentRetryAfterUnknownCommit(t *testing.T) {
	if os.Getenv("SFS_FDB") != "" || os.Getenv("SFS_PG") != "" {
		t.Skip("uses memKV fault injection")
	}
	e := newEnv(t, nil)
	sub := e.dial("v", "S", true, "")
	c := e.dial("v", "A", false, "")
	mk := e.kv.(*memKV)
	mk.FailAfterCommit.Store(1)
	r := c.do(create(root, "once"))
	if r.Errno != 0 || r.Stamp == "" {
		t.Fatalf("retried create returned %+v (want the stored success, not EEXIST)", r)
	}
	mk.FailAfterCommit.Store(1)
	r2 := c.do(wire2.Req{Op: wire2.ORename, Parent: root, Name: "once", Parent2: root, Name2: "twice"})
	if r2.Errno != 0 {
		t.Fatalf("retried rename %+v", r2)
	}
	sub.event(wire2.EvCreate)
	sub.event(wire2.EvRename)
	c.ok(create(root, "marker"))
	if ev := sub.event(""); ev.Kind != wire2.EvCreate || ev.Name != "marker" {
		t.Fatalf("duplicate event from a retry: %+v", ev)
	}
}

// A request id re-sent on a new connection (client reconnect) returns the
// stored result instead of re-executing.
func TestIdempotentResend(t *testing.T) {
	e := newEnv(t, nil)
	c := e.dial("v", "A", false, "")
	r := c.ok(create(root, "once"))
	c2 := e.dial("v", "A", false, "") // same client id + epoch
	c2.id.Store(0)                    // id 1 again
	rr := c2.do(create(root, "once"))
	if rr.Errno != 0 || rr.Stamp != r.Stamp || rr.Inode.Ino != r.Inode.Ino {
		t.Fatalf("resend %+v want stamp %s", rr, r.Stamp)
	}
	c3 := e.dial("v", "B", false, "") // different client: real EEXIST
	c3.errno(create(root, "once"), wire2.EEXIST)
}

func TestPipelinedDependentOpsKeepOrder(t *testing.T) {
	e := newEnv(t, nil)
	c := e.dial("v", "A", false, "")
	first := c.ok(wire2.Req{Op: wire2.OAllocInos}).First
	var ws []func() *wire2.Resp
	for i := 0; i < 50; i++ {
		ino := first + uint64(i)
		tmp, dst := fmt.Sprintf("t%d.lock", i), fmt.Sprintf("t%d", i)
		cr := create(root, tmp)
		cr.NewIno = ino
		ws = append(ws, c.send(cr),
			c.send(wire2.Req{Op: wire2.OPublish, Ino: ino, Size: 2, Data: []byte("ok")}),
			c.send(wire2.Req{Op: wire2.ORename, Parent: root, Name: tmp, Parent2: root, Name2: dst}),
			c.send(wire2.Req{Op: wire2.OLookup, Parent: root, Name: dst}))
	}
	for i, w := range ws {
		if r := w(); r.Errno != 0 {
			t.Fatalf("op %d: %d %s", i, r.Errno, r.Detail)
		}
	}
}

func TestConcurrentExclusiveCreateOneWinner(t *testing.T) {
	e := newEnv(t, nil)
	var wins atomic.Int32
	var wg sync.WaitGroup
	for i := 0; i < 16; i++ {
		c := e.dial("v", fmt.Sprintf("C%d", i), false, "")
		wg.Add(1)
		go func() {
			defer wg.Done()
			r := c.do(create(root, "HEAD.lock"))
			if r.Errno == 0 {
				wins.Add(1)
			} else if r.Errno != wire2.EEXIST {
				t.Errorf("errno %d %s", r.Errno, r.Detail)
			}
		}()
	}
	wg.Wait()
	if wins.Load() != 1 {
		t.Fatalf("%d winners", wins.Load())
	}
	// rmdir vs create race: never an orphan (dir gone but child created)
	for round := 0; round < 20; round++ {
		a := e.dial("v", "RA", false, "")
		b := e.dial("v", "RB", false, "")
		name := fmt.Sprintf("race%d", round)
		d := a.ok(mkdir(root, name)).Inode.Ino
		w1 := a.send(wire2.Req{Op: wire2.ORmdir, Parent: root, Name: name})
		w2 := b.send(create(d, "child"))
		r1, r2 := w1(), w2()
		if r1.Errno == 0 && r2.Errno == 0 {
			t.Fatalf("round %d: rmdir and create in it both succeeded", round)
		}
	}
}

func TestSubscriberLagResync(t *testing.T) {
	e := newEnv(t, func(c *Config) { c.SubQueue = 32 << 10 })
	w := e.dial("v", "W", false, "")
	cli, srv := net.Pipe()
	go e.s.serveConn(srv)
	sub := dialNCNoRead(t, cli, "v", "S")
	var ws []func() *wire2.Resp
	for i := 0; i < 400; i++ {
		ws = append(ws, w.send(create(root, fmt.Sprintf("%s-%04d", strings.Repeat("n", 100), i))))
	}
	done := make(chan struct{})
	go func() {
		for _, f := range ws {
			f()
		}
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(20 * time.Second):
		t.Fatal("writer blocked by a slow subscriber")
	}
	time.Sleep(300 * time.Millisecond)
	br := bufio.NewReader(sub)
	sawResync := false
	deadline := time.Now().Add(10 * time.Second)
	for !sawResync && time.Now().Before(deadline) {
		sub.SetReadDeadline(time.Now().Add(5 * time.Second))
		typ, _, _, err := wire.ReadFrame(br)
		if err != nil {
			t.Fatal(err)
		}
		sawResync = typ == wire2.FResync
	}
	if !sawResync {
		t.Fatal("no resync")
	}
}

func dialNCNoRead(t *testing.T, nc net.Conn, vol, cid string) net.Conn {
	go wire.WriteFrame(nc, wire2.FHello, wire2.Hello{Volume: vol, ClientID: cid, Epoch: "e", Create: true, Subscribe: true})
	typ, _, _, err := wire.ReadFrame(nc)
	if err != nil || typ != wire2.FHelloOK {
		t.Fatalf("hello %v", err)
	}
	return nc
}

func TestChunkStorePeerReplication(t *testing.T) {
	peer := newEnv(t, nil)
	e := newEnv(t, func(c *Config) { c.Peer = "http://" + peer.http })
	b := []byte("replicate me")
	h := putChunk(t, e.http, b)
	if h.Get("X-Sfs-Durability") != "peer" || !peer.s.chunks.Has(shaHex(b)) || !e.s.chunks.Has(shaHex(b)) {
		t.Fatalf("durability %q", h.Get("X-Sfs-Durability"))
	}
	if h := putChunk(t, peer.http, []byte("solo")); h.Get("X-Sfs-Durability") != "node" {
		t.Fatal("no-peer durability")
	}
	// read falls back to the peer
	only := []byte("only on peer")
	peer.s.chunks.putLocal(shaHex(only), only)
	resp, err := http.Get("http://" + e.http + "/chunk/" + shaHex(only))
	if err != nil || resp.StatusCode != 200 {
		t.Fatalf("peer fallback %v %v", err, resp)
	}
	got, _ := io.ReadAll(resp.Body)
	if !bytes.Equal(got, only) {
		t.Fatal("content")
	}
	// bad sha rejected; missing
	req, _ := http.NewRequest(http.MethodPut, "http://"+e.http+"/chunk/"+shaHex([]byte("x")), strings.NewReader("y"))
	if r, _ := http.DefaultClient.Do(req); r.StatusCode != 400 {
		t.Fatal("sha mismatch accepted")
	}
	mr, _ := http.Post("http://"+e.http+"/chunks/missing", "application/json",
		strings.NewReader(fmt.Sprintf(`["%s","%s"]`, shaHex(b), shaHex([]byte("nope")))))
	var miss []string
	json.NewDecoder(mr.Body).Decode(&miss)
	if len(miss) != 1 || miss[0] != shaHex([]byte("nope")) {
		t.Fatalf("missing %v", miss)
	}
}

func TestKeysOrderAndDecode(t *testing.T) {
	a, b := pack("d", uint64(5), "a"), pack("d", uint64(5), "b")
	c := pack("d", uint64(300), "a")
	if bytes.Compare(a, b) >= 0 || bytes.Compare(b, c) >= 0 {
		t.Fatal("order")
	}
	s, rest, err := decodeStr(tupStr(nil, "x\x00y"))
	if err != nil || s != "x\x00y" || len(rest) != 0 {
		t.Fatal("str roundtrip")
	}
	for _, v := range []uint64{0, 1, 255, 256, 1 << 40} {
		got, _, err := decodeInt(tupInt(nil, v))
		if err != nil || got != v {
			t.Fatalf("int %d", v)
		}
	}
	al, _ := ParseAllow(DefaultAllow)
	if !allowed(al, &net.TCPAddr{IP: net.ParseIP("10.99.0.2")}) || allowed(al, &net.TCPAddr{IP: net.ParseIP("8.8.8.8")}) {
		t.Fatal("allow")
	}
}

func TestCreateWithDataAndReaddirPlus(t *testing.T) {
	e := newEnv(t, nil)
	c := e.dial("v", "A", false, "")
	// new empty file is Ver 1: a conditional first publish works, a racing second one loses
	f := c.ok(create(root, "log")).Inode
	if f.Ver != 1 {
		t.Fatalf("new file ver %d", f.Ver)
	}
	c.ok(wire2.Req{Op: wire2.OPublish, Ino: f.Ino, BaseVer: 1, Size: 1, Data: []byte("a")})
	c.errno(wire2.Req{Op: wire2.OPublish, Ino: f.Ino, BaseVer: 1, Size: 1, Data: []byte("b")}, wire2.ESTALE)
	// create carrying data = create + first publish in one txn
	cr := create(root, "small")
	cr.Data, cr.Size, cr.Mtime = []byte("hello"), 5, 77
	r := c.ok(cr)
	if r.Inode.Ver != 2 || string(r.Inode.Inline) != "hello" || r.Inode.Mtime != 77 {
		t.Fatalf("create with data %+v", r.Inode)
	}
	if string(c.look(root, "small").Inline) != "hello" {
		t.Fatal("lookup")
	}
	bad := create(root, "big")
	bad.Data, bad.Size = make([]byte, 9000), 9000
	c.errno(bad, wire2.EINVAL)
	// readdirplus
	rp := c.doL(wire2.ReqL{Req: wire2.Req{Op: wire2.OReaddir, Ino: root, Limit: 100}, Plus: true})
	if rp.Errno != 0 || len(rp.Inodes) != len(rp.Dirents) || len(rp.Dirents) != 2 {
		t.Fatalf("readdirplus %+v", rp)
	}
	for i, d := range rp.Dirents {
		if rp.Inodes[i].Ino != d.Ino {
			t.Fatal("inodes not parallel to dirents")
		}
	}
	if string(rp.Inodes[1].Inline) != "hello" {
		t.Fatal("readdirplus inode content")
	}
}

func TestTailerIdleExitAndResubscribe(t *testing.T) {
	old := tailIdle
	tailIdle = 200 * time.Millisecond
	defer func() { tailIdle = old }()
	e := newEnv(t, nil)
	w := e.dial("v", "W", false, "")
	s1 := e.dial("v", "S1", true, "")
	w.ok(create(root, "a"))
	s1.event(wire2.EvCreate)
	v, _, _ := e.s.volume("v", false)
	s1.nc.Close()
	deadline := time.Now().Add(10 * time.Second)
	for v.tail.Load() != nil {
		if time.Now().After(deadline) {
			t.Fatal("idle tailer never exited")
		}
		w.ok(create(root, fmt.Sprintf("x%d", time.Now().UnixNano()))) // writes alone keep nothing alive
		time.Sleep(50 * time.Millisecond)
	}
	s2 := e.dial("v", "S2", true, "")
	w.ok(create(root, "b"))
	if ev := s2.event(wire2.EvCreate); ev.Name != "b" {
		t.Fatalf("after restart got %+v", ev)
	}
}
