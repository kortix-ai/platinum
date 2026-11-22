package metad

import (
	"bufio"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"os"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/clist"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

func fastDrop(t *testing.T) {
	f, p := dropFence(), dropPoll()
	SetDropTimingForTest(300*time.Millisecond, 50*time.Millisecond)
	t.Cleanup(func() { SetDropTimingForTest(f, p) })
}

// keyspaceReach: every chunk any row under the prefix names, volume by
// volume, walking the whole keyspace (live and history inode rows, legacy
// history, chunk rows, list trees) whatever the registry says, as the chunk
// sweep's reach walk does. A chunk outside it is collectable.
func keyspaceReach(t *testing.T, kv KV, prefix string) map[string]bool {
	t.Helper()
	out := map[string]bool{}
	top := pack(prefix)
	cur, end := prefixRange(top)
	seen := map[clist.Hash]bool{}
	for {
		r, err := kv.Read(func(tx Tx) (any, error) { return mustRange(tx.GetRange(cur, end, 1)), nil })
		if err != nil {
			t.Fatal(err)
		}
		kvs := r.([]KVPair)
		if len(kvs) == 0 {
			return out
		}
		rest := kvs[0].Key[len(top):]
		var vp []byte
		if len(rest) > 0 && rest[0] == 0x02 {
			name, _, err := decodeStr(rest)
			if err != nil {
				t.Fatal(err)
			}
			vp = pack(prefix, name)
		} else {
			id, _, err := decodeInt(rest)
			if err != nil {
				t.Fatalf("key %x: %v", kvs[0].Key, err)
			}
			vp = pack(prefix, id)
		}
		for _, tag := range []string{"i", kI.hist, "hist", "c"} {
			b, e := prefixRange(cat(vp, pack(tag)))
			rr, err := kv.Read(func(tx Tx) (any, error) { return mustRange(tx.GetRange(b, e, 0)), nil })
			if err != nil {
				t.Fatal(err)
			}
			for _, p := range rr.([]KVPair) {
				if tag == "c" {
					if len(p.Value) == 32 {
						out[hex.EncodeToString(p.Value)] = true
					}
					continue
				}
				if isTomb(p.Value) {
					continue
				}
				in, err := decInode(p.Value)
				if err != nil || in == nil || in.Type != "f" {
					continue
				}
				if in.C1 != "" {
					out[in.C1] = true
				}
				if in.LR != "" && in.NChunks > 0 {
					h, err := clist.Parse(in.LR)
					if err != nil {
						t.Fatal(err)
					}
					get := func(h clist.Hash) ([]byte, error) {
						r, err := kv.Read(func(tx Tx) (any, error) { return must(tx.Get(cat(pack(prefix+"-lb"), h[:]))), nil })
						if err != nil {
							return nil, err
						}
						if b, _ := r.([]byte); b != nil {
							return b, nil
						}
						return nil, fmt.Errorf("list block %s missing", h)
					}
					if err := clist.Walk(get, h, in.NChunks, seen, func(h clist.Hash, b []byte) {
						if tag, ents, err := clist.Decode(h, b); err == nil && tag == 1 {
							for _, e := range ents {
								out[clist.Name(e)] = true
							}
						}
					}); err != nil {
						t.Fatal(err)
					}
				}
			}
		}
		_, cur = prefixRange(vp)
		cur = cat(cur, []byte{0x00})
	}
}

// volRows counts the keys under the volume's prefix (its id or its name).
func volRows(t *testing.T, kv KV, prefix, vol string, k *keys) int {
	t.Helper()
	b, e := k.all()
	r, err := kv.Read(func(tx Tx) (any, error) { return len(mustRange(tx.GetRange(b, e, 0))), nil })
	if err != nil {
		t.Fatal(err)
	}
	return r.(int)
}

func mustKeys(t *testing.T, kv KV, prefix, vol string) *keys {
	t.Helper()
	k, err := volKeys(kv, prefix, vol, false)
	if err != nil {
		t.Fatal(err)
	}
	return k
}

// helloErr: a hello for vol is refused; the FError's message and code.
func helloErr(t *testing.T, addr, vol string, h wire2.Hello) wire.ErrorMsg {
	t.Helper()
	nc := mustDial(t, addr)
	defer nc.Close()
	if h.Volume == "" {
		h = wire2.Hello{Volume: vol, ClientID: "late", Epoch: "e", Create: true, Subscribe: true}
	}
	wire.WriteFrame(nc, wire2.FHello, h)
	nc.SetReadDeadline(time.Now().Add(10 * time.Second))
	typ, js, _, err := wire.ReadFrame(bufio.NewReader(nc))
	if err != nil {
		t.Fatalf("hello %s: %v", vol, err)
	}
	if typ != wire2.FError {
		t.Fatalf("hello %s: frame %d, want FError", vol, typ)
	}
	var em wire.ErrorMsg
	json.Unmarshal(js, &em)
	return em
}

// rawSession: a subscribed session whose end (FError or close) is reported.
func rawSession(t *testing.T, addr, vol, cid string) (net.Conn, chan wire.ErrorMsg) {
	t.Helper()
	nc := mustDial(t, addr)
	wire.WriteFrame(nc, wire2.FHello, wire2.Hello{Volume: vol, ClientID: cid, Epoch: "e", Create: true, Subscribe: true})
	br := bufio.NewReader(nc)
	if typ, js, _, err := wire.ReadFrame(br); err != nil || typ != wire2.FHelloOK {
		t.Fatalf("hello: %v %d %s", err, typ, js)
	}
	end := make(chan wire.ErrorMsg, 1)
	go func() {
		for {
			typ, js, _, err := wire.ReadFrame(br)
			if err != nil {
				end <- wire.ErrorMsg{Error: "closed: " + err.Error()}
				return
			}
			if typ == wire2.FError {
				var em wire.ErrorMsg
				json.Unmarshal(js, &em)
				end <- em
				return
			}
		}
	}()
	t.Cleanup(func() { nc.Close() })
	return nc, end
}

func publishChunks(c *tc, p uint64, name string, l []string) *wire2.Inode {
	c.t.Helper()
	in := c.look(p, name)
	if in == nil {
		in = c.ok(create(p, name)).Inode
	}
	return c.ok(wire2.Req{Op: wire2.OPublish, Ino: in.Ino, Size: int64(len(l)) * wire2.ChunkSize, Chunks: l}).Inode
}

// A volume of 100,000 files is dropped in transactions of at most dropBatch
// keys; nothing of it is left, and its name is never registered again.
func TestDropManyFilesInBatches(t *testing.T) {
	fastDrop(t)
	e := newEnv(t, nil)
	c := e.dial("big", "W", false, "")
	dirs, files := 100, 1000
	if n, _ := strconv.Atoi(os.Getenv("SFS_DROP_DIRS")); n > 0 { // a bigger run: SFS_DROP_DIRS=1000 is a million files
		dirs = n
	}
	// as a client with leases writes them: one batch of creates per folder
	for i := 0; i < dirs; i++ {
		d := c.mkdir(root, fmt.Sprintf("d%03d", i))
		gen := c.mustLease(d)
		first := c.ok(wire2.Req{Op: wire2.OAllocInos}).First
		ops := make([]wire2.Req, files)
		for j := range ops {
			ops[j] = create(d, fmt.Sprintf("f%04d", j))
			ops[j].NewIno = first + uint64(j)
		}
		if r := c.batch(d, gen, ops...); r.Errno != 0 {
			t.Fatalf("batch: %d %s", r.Errno, r.Detail)
		}
		c.unlease(d, gen)
	}
	k := mustKeys(t, e.kv, e.prefix, "big")
	before := volRows(t, e.kv, e.prefix, "big", k)
	if before < dirs*files*2 {
		t.Fatalf("only %d rows for %d files", before, dirs*files)
	}
	c.nc.Close()
	t0 := time.Now()
	res, err := e.s.Drop("big", 0)
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("dropped %d rows (of %d) in %d transactions (max %d keys) in %v", res.Rows, before, res.Batches, res.MaxBatch, time.Since(t0))
	if res.State != DropDropped || res.Rows < int64(before) {
		t.Fatalf("drop %+v, %d rows before", res, before)
	}
	if res.MaxBatch > dropBatch || res.Batches < before/dropBatch {
		t.Fatalf("batches: %d of at most %d keys (max %d) for %d rows", res.Batches, dropBatch, res.MaxBatch, before)
	}
	if n := volRows(t, e.kv, e.prefix, "big", k); n != 0 {
		t.Fatalf("%d rows left", n)
	}
	if _, err := volKeys(e.kv, e.prefix, "big", false); err == nil {
		t.Fatal("still registered")
	}
	vols, _ := gcVolumes(e.kv, e.prefix)
	for _, v := range vols {
		if v == "big" {
			t.Fatal("still listed")
		}
	}
	// a client that still knows the name cannot make it again
	if em := helloErr(t, e.ops, "big", wire2.Hello{}); em.Code != wire2.CodeVolumeDeleted {
		t.Fatalf("hello after drop: %+v", em)
	}
	if _, err := volKeys(e.kv, e.prefix, "big", false); err == nil {
		t.Fatal("re-registered by a hello")
	}
	// idempotent
	if res, err := e.s.Drop("big", 0); err != nil || res.State != DropDropped || res.Rows != 0 {
		t.Fatalf("second drop %+v %v", res, err)
	}
}

// A volume with a fork is retired, not dropped: the fork keeps reading the
// source as of its stamp, and the source's rows the fork does not read
// (later writes) go, with their chunks out of the reach. Dropping the fork
// then finishes the source.
func TestDropForkKeepsSource(t *testing.T) {
	fastDrop(t)
	e := newEnv(t, nil)
	p := e.dial("src", "P", false, "")
	d := p.mkdir(root, "d")
	old := fakeList(3, "old")
	publishChunks(p, d, "a", old)
	pub(p, p.ok(create(d, "b")).Inode.Ino, "inline-b")
	p.fork("kid", "")
	// written after the fork: the fork never reads these
	later := fakeList(2, "later")
	publishChunks(p, d, "a", fakeList(3, "a2"))
	publishChunks(p, d, "c", later)
	p.ok(wire2.Req{Op: wire2.OUnlink, Parent: d, Name: "b"})
	k := e.dial("kid", "K", false, "")
	own := fakeList(1, "kid-own")
	publishChunks(k, d, "k", own)
	reach := keyspaceReach(t, e.kv, e.prefix)
	for _, s := range append(append(append([]string{}, old...), later...), own...) {
		if !reach[s] {
			t.Fatalf("chunk %s not reached before the drop", s[:8])
		}
	}
	p.nc.Close()

	res, err := e.s.Drop("src", 0)
	if err != nil {
		t.Fatal(err)
	}
	if res.State != DropRetired || strings.Join(res.Children, ",") != "kid" || res.Pruned == 0 {
		t.Fatalf("drop of a forked source: %+v", res)
	}
	if em := helloErr(t, e.ops, "src", wire2.Hello{}); em.Code != wire2.CodeVolumeDeleted {
		t.Fatalf("hello to a retired source: %+v", em)
	}
	// the fork reads the source as it was at the fork, and keeps working
	k2 := e.dial("kid", "K2", false, "")
	if got := strings.Join(k2.names(d, 1000), ","); got != "a,b,k" {
		t.Fatalf("fork sees %s after its source was deleted", got)
	}
	a := k2.look(d, "a")
	if a == nil {
		t.Fatal("fork lost a")
	}
	sameList(t, k2.allChunks(a.Ino, 0, len(old)), old)
	if in := k2.look(d, "b"); in == nil || string(in.Inline) != "inline-b" {
		t.Fatalf("fork's b: %+v", in)
	}
	pub(k2, k2.ok(create(d, "new")).Inode.Ino, "written after the source went")
	// what only the source's later writes named is out of the reach now;
	// what the fork reads is in it
	reach = keyspaceReach(t, e.kv, e.prefix)
	for _, s := range append(append([]string{}, old...), own...) {
		if !reach[s] {
			t.Fatalf("chunk %s the fork reads left the reach", s[:8])
		}
	}
	for _, s := range append(append([]string{}, later...), fakeList(3, "a2")...) {
		if reach[s] {
			t.Fatalf("chunk %s only the deleted source's later writes named is still reached", s[:8])
		}
	}
	// a retired source takes no fork, and a second drop is a no-op
	if res, err := e.s.Drop("src", 0); err != nil || res.State != DropRetired {
		t.Fatalf("second drop %+v %v", res, err)
	}

	// the last fork goes: the source goes with it
	k.nc.Close()
	k2.nc.Close()
	res, err = e.s.Drop("kid", 0)
	if err != nil {
		t.Fatal(err)
	}
	if res.State != DropDropped || strings.Join(res.Cascaded, ",") != "src" {
		t.Fatalf("drop of the last fork: %+v", res)
	}
	r, _ := e.kv.Read(func(tx Tx) (any, error) { return readDrop(tx, e.prefix, "src") })
	if r.(*dropRec).State != DropDropped {
		t.Fatalf("source after its last fork: %+v", r)
	}
	if left := keyspaceReach(t, e.kv, e.prefix); len(left) != 0 {
		t.Fatalf("%d chunks still reached with both volumes gone", len(left))
	}
	b, en := prefixRange(pack(e.prefix))
	rr, _ := e.kv.Read(func(tx Tx) (any, error) { return len(mustRange(tx.GetRange(b, en, 0))), nil })
	if n := rr.(int); n != 0 {
		t.Fatalf("%d volume rows left", n)
	}
}

// A chunk two volumes name (dedupe) stays reached when one of them goes;
// the chunks only the dropped one named leave the reach.
func TestDropKeepsSharedChunks(t *testing.T) {
	fastDrop(t)
	e := newEnv(t, nil)
	x := e.dial("x", "X", false, "")
	y := e.dial("y", "Y", false, "")
	shared := fakeList(4, "shared")
	onlyX := fakeList(3, "only-x")
	onlyY := fakeList(2, "only-y")
	publishChunks(x, root, "f", append(append([]string{}, shared...), onlyX...))
	publishChunks(x, root, "g", onlyX[:1]) // a one-chunk file (C1)
	publishChunks(y, root, "f", append(append([]string{}, onlyY...), shared...))
	x.nc.Close()
	if res, err := e.s.Drop("x", 0); err != nil || res.State != DropDropped {
		t.Fatalf("drop x: %+v %v", res, err)
	}
	reach := keyspaceReach(t, e.kv, e.prefix)
	for _, s := range append(append([]string{}, shared...), onlyY...) {
		if !reach[s] {
			t.Fatalf("chunk %s y still names left the reach", s[:8])
		}
	}
	for _, s := range onlyX {
		if reach[s] {
			t.Fatalf("chunk %s only x named is still reached", s[:8])
		}
	}
	sameList(t, y.allChunks(y.look(root, "f").Ino, 0, 6), append(append([]string{}, onlyY...), shared...))
}

// Deleted while mounted: every session of the volume, on every metad of the
// store, ends with CodeVolumeDeleted before any row goes; a new session and
// a fork are refused.
func TestDropWhileMounted(t *testing.T) {
	fastDrop(t)
	e := newEnv(t, nil)
	other := envOn(t, e.kv, e.prefix, false) // a second metad of the store
	w := e.dial("live", "W", false, "")
	f := w.ok(create(root, "f")).Inode.Ino
	pub(w, f, "hello")
	_, endA := rawSession(t, e.ops, "live", "A")
	_, endB := rawSession(t, other.ops, "live", "B")
	done := make(chan *DropResult, 1)
	go func() {
		res, err := e.s.Drop("live", 0)
		if err != nil {
			t.Error(err)
		}
		done <- res
	}()
	for name, end := range map[string]chan wire.ErrorMsg{"same metad": endA, "other metad": endB} {
		select {
		case em := <-end:
			if em.Code != wire2.CodeVolumeDeleted {
				t.Fatalf("%s: session ended with %+v", name, em)
			}
		case <-time.After(5 * time.Second):
			t.Fatalf("%s: session not ended", name)
		}
	}
	if em := helloErr(t, other.ops, "live", wire2.Hello{}); em.Code != wire2.CodeVolumeDeleted {
		t.Fatalf("hello on the other metad: %+v", em)
	}
	res := <-done
	if res == nil || res.State != DropDropped {
		t.Fatalf("drop: %+v", res)
	}
	// the writer's session too; nothing it sent after the drop wrote a row
	select {
	case <-w.dead:
	case <-time.After(5 * time.Second):
		t.Fatal("writer session not ended")
	}
	b, en := prefixRange(pack(e.prefix))
	rr, _ := e.kv.Read(func(tx Tx) (any, error) { return mustRange(tx.GetRange(b, en, 0)), nil })
	if kvs := rr.([]KVPair); len(kvs) != 0 {
		t.Fatalf("%d rows left after the drop", len(kvs))
	}
}

// A fork of a volume being dropped is refused, and a dropped name cannot be
// a fork's name.
func TestDropRefusesForks(t *testing.T) {
	fastDrop(t)
	e := newEnv(t, nil)
	a := e.dial("a", "A", false, "")
	pub(a, a.ok(create(root, "f")).Inode.Ino, "x")
	gone := e.dial("gone", "G", false, "")
	gone.nc.Close()
	if res, err := e.s.Drop("gone", 0); err != nil || res.State != DropDropped {
		t.Fatalf("drop: %+v %v", res, err)
	}
	r := a.doL(wire2.ReqL{Req: wire2.Req{Op: wire2.OFork, Name2: "gone"}})
	if r.Errno != wire2.EEXIST {
		t.Fatalf("fork onto a dropped name: %d %s", r.Errno, r.Detail)
	}
	// the mark is read by the fork's own transaction
	if _, err := markDrop(e.kv, e.prefix, "a"); err != nil {
		t.Fatal(err)
	}
	r = a.doL(wire2.ReqL{Req: wire2.Req{Op: wire2.OFork, Name2: "late-kid"}})
	if r.Errno != wire2.ENOENT {
		t.Fatalf("fork of a volume being dropped: %d %s", r.Errno, r.Detail)
	}
}

// The drop route: from this host only; 200 with the result.
func TestDropHTTP(t *testing.T) {
	fastDrop(t)
	e := newEnv(t, nil)
	c := e.dial("h", "C", false, "")
	pub(c, c.ok(create(root, "f")).Inode.Ino, "x")
	c.nc.Close()
	var res DropResult
	code := httpJSON(t, "POST", "http://"+e.http+"/vol/h/drop?wait=30", &res)
	if code != 200 || res.State != DropDropped || res.Rows == 0 {
		t.Fatalf("POST drop: %d %+v", code, res)
	}
	// never made here at all: dropped (and the name is taken out of use)
	code = httpJSON(t, "POST", "http://"+e.http+"/vol/never/drop", &res)
	if code != 200 || res.State != DropDropped {
		t.Fatalf("POST drop of an unknown volume: %d %+v", code, res)
	}
	if em := helloErr(t, e.ops, "never", wire2.Hello{}); em.Code != wire2.CodeVolumeDeleted {
		t.Fatalf("hello after dropping an unknown name: %+v", em)
	}
}

func httpJSON(t *testing.T, method, url string, out any) int {
	t.Helper()
	req, _ := http.NewRequest(method, url, nil)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	json.NewDecoder(resp.Body).Decode(out)
	return resp.StatusCode
}
