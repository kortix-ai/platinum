package client2

import (
	"bytes"
	"fmt"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/metad"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// opCounter counts the mutations a client sends (OnOp), by op.
type opCounter struct {
	mu sync.Mutex
	n  map[string]int
}

func (o *opCounter) hook(req *wire2.ReqL, _ []byte, _ *wire2.RespL, _, _ int64) {
	o.mu.Lock()
	if o.n == nil {
		o.n = map[string]int{}
	}
	o.n[req.Op]++
	o.mu.Unlock()
}

func (o *opCounter) take() map[string]int {
	o.mu.Lock()
	defer o.mu.Unlock()
	n := o.n
	o.n = nil
	return n
}

// In shared mode a small file written in one piece is one create carrying
// its bytes: no publish, no getattr, and every other mount reads the whole
// content the moment the name exists. Bigger content keeps create + publish.
func TestSharedCreateCarriesContent(t *testing.T) {
	var ops opCounter
	a, b := sharedPairWithCounter(t, &ops)
	d, e := a.LibMkdir(wire2.RootIno, "d")
	if e != 0 {
		t.Fatal(e)
	}
	ops.take()
	small := bytes.Repeat([]byte("s"), wire2.InlineMax)
	ino, e := a.LibCreateFile(d, "small", small)
	if e != 0 {
		t.Fatal(e)
	}
	if e := a.LibFsync(ino); e != 0 {
		t.Fatal(e)
	}
	if got := ops.take(); got[wire2.OCreate] != 1 || len(got) != 1 {
		t.Fatalf("small file: ops %v, want one create", got)
	}
	if n := a.stats.createData.Load(); n != 1 {
		t.Fatalf("create_data %d", n)
	}
	f, e := b.OpenName(d, "small", false)
	if e != 0 {
		t.Fatal(e)
	}
	got, _, e := f.ReadAll()
	f.Close()
	if e != 0 || !bytes.Equal(got, small) {
		t.Fatalf("b reads %d bytes (%v), want %d", len(got), e, len(small))
	}
	// the writer reads its own file back too
	if f, e := a.OpenName(d, "small", false); e != 0 {
		t.Fatal(e)
	} else if got, _, e := f.ReadAll(); e != 0 || !bytes.Equal(got, small) {
		t.Fatalf("a reads %d bytes (%v)", len(got), e)
	} else {
		f.Close()
	}

	// one byte past InlineMax: create, then publish (chunks)
	big := bytes.Repeat([]byte("b"), wire2.InlineMax+1)
	if _, e := a.LibCreateFile(d, "big", big); e != 0 {
		t.Fatal(e)
	}
	if got := ops.take(); got[wire2.OCreate] != 1 || got[wire2.OPublish] != 1 {
		t.Fatalf("big file: ops %v, want create + publish", got)
	}
	if got := readAll2(t, b, d, "big"); !bytes.Equal(got, big) {
		t.Fatalf("big: b reads %d bytes", len(got))
	}

	// empty file: one create
	if _, e := a.LibCreateFile(d, "empty", nil); e != 0 {
		t.Fatal(e)
	}
	if got := ops.take(); got[wire2.OCreate] != 1 || len(got) != 1 {
		t.Fatalf("empty file: ops %v", got)
	}
}

func readAll2(t *testing.T, c *Client, dir uint64, name string) []byte {
	t.Helper()
	f, e := c.OpenName(dir, name, false)
	if e != 0 {
		t.Fatalf("open %s: %v", name, e)
	}
	defer f.Close()
	got, _, e := f.ReadAll()
	if e != 0 {
		t.Fatalf("read %s: %v", name, e)
	}
	return got
}

// O_EXCL against another mount's file of the same name: EEXIST, and the
// other file's content is untouched (the refused create wrote nothing).
func TestSharedCreateContentEEXIST(t *testing.T) {
	a, b := sharedPair(t)
	d, e := a.LibMkdir(wire2.RootIno, "d")
	if e != 0 {
		t.Fatal(e)
	}
	if _, e := b.LibCreateFile(d, "x", []byte("from b")); e != 0 {
		t.Fatal(e)
	}
	a.testHold.Store(true) // a has not seen b's create
	if _, e := a.LibCreateFile(d, "x", []byte("from a")); e != syscall.EEXIST {
		t.Fatalf("a create: %v, want EEXIST", e)
	}
	a.testHold.Store(false)
	if got := readAll2(t, a, d, "x"); string(got) != "from b" {
		t.Fatalf("x = %q, want b's", got)
	}
	// the name is not left half made: a's next create of another name works
	if _, e := a.LibCreateFile(d, "y", []byte("from a")); e != 0 {
		t.Fatal(e)
	}
	if got := readAll2(t, b, d, "y"); string(got) != "from a" {
		t.Fatalf("y = %q", got)
	}
}

// A metad that ignores content on a create (answers an empty version 1):
// the client publishes the bytes as before and sends creates without
// content from then on.
func TestSharedCreateContentOldMetad(t *testing.T) {
	f, err := RunFake("127.0.0.1:0", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(f.Close)
	var ops opCounter
	mk := func(id string) *Client {
		c, err := New(Config{Metad: f.Ops.Addr().String(), HTTP: f.HTTP.Addr().String(), Vol: "t", Cache: t.TempDir(), ID: id, Mountpoint: "/x", NoLeases: true})
		if err != nil {
			t.Fatal(err)
		}
		if id == "a" {
			c.cfg.OnOp = ops.hook
		}
		if err := c.Start(); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(c.Close)
		return c
	}
	a, b := mk("a"), mk("b")
	for i, want := range []map[string]int{
		{wire2.OCreate: 1, wire2.OPublish: 1}, // tried with content, then published
		{wire2.OCreate: 1, wire2.OPublish: 1}, // two requests from then on
	} {
		name := []string{"f1", "f2"}[i]
		data := []byte(strings.Repeat(name, 10))
		if _, e := a.LibCreateFile(1, name, data); e != 0 {
			t.Fatal(e)
		}
		got := ops.take()
		for op, n := range want {
			if got[op] != n {
				t.Fatalf("%s: ops %v, want %v", name, got, want)
			}
		}
		if got := readAll(t, b, name); !bytes.Equal(got, data) {
			t.Fatalf("%s: b reads %q", name, got)
		}
	}
	if !a.noCreateData.Load() || a.stats.createData.Load() != 0 {
		t.Fatalf("noCreateData %v createData %d", a.noCreateData.Load(), a.stats.createData.Load())
	}
}

// Under a lease nothing changes: the create is acknowledged from the lease
// and its publish folds into the queued create (lease coalesce).
func TestLeasedCreateFileUnchanged(t *testing.T) {
	a, _, _ := realPair(t, nil)
	d, e := a.LibMkdir(wire2.RootIno, "d")
	if e != 0 {
		t.Fatal(e)
	}
	waitFor(t, func() bool { return a.leaseFor(d) != nil })
	if _, e := a.LibCreateFile(d, "f", []byte("leased")); e != 0 {
		t.Fatal(e)
	}
	if n := a.stats.createData.Load(); n != 0 {
		t.Fatalf("a leased create went shared with content (%d)", n)
	}
}

// Creates that carry their content, from two mounts at once, committed by
// metad's shared group commit (metad/sgroup.go): many creates share one
// store transaction, yet each keeps its own answer. Every file reads back
// whole from the other mount, and of several O_EXCL creates of one name
// exactly one wins (in a group or not) and its bytes are the file's.
func TestSharedCreateContentInGroups(t *testing.T) {
	metad.SetTestSharedWindow(20 * time.Millisecond) // hold ops so they group
	t.Cleanup(func() { metad.SetTestSharedWindow(0) })
	a, b := sharedPair(t)
	clients := []*Client{a, b}
	d, e := a.LibMkdir(wire2.RootIno, "d")
	if e != 0 {
		t.Fatal(e)
	}
	g0, o0 := metad.SharedGroupStats()
	const per = 40
	content := func(c, i int) []byte {
		return []byte(fmt.Sprintf("client %d file %d %s", c, i, strings.Repeat("x", i*97)))
	}
	var wg sync.WaitGroup
	errs := make(chan error, 2*per+4)
	for ci, c := range clients {
		for i := range per {
			wg.Add(1)
			go func() {
				defer wg.Done()
				if _, e := c.LibCreateFile(d, fmt.Sprintf("f%d-%d", ci, i), content(ci, i)); e != 0 {
					errs <- fmt.Errorf("create f%d-%d: %v", ci, i, e)
				}
			}()
		}
	}
	// one name, four O_EXCL creates, two per mount
	wins := make(chan int, 4)
	for k := range 4 {
		c := clients[k%2]
		wg.Add(1)
		go func() {
			defer wg.Done()
			switch _, e := c.LibCreateFile(d, "race", []byte(fmt.Sprintf("winner %d", k))); e {
			case 0:
				wins <- k
			case syscall.EEXIST:
			default:
				errs <- fmt.Errorf("race %d: %v", k, e)
			}
		}()
	}
	wg.Wait()
	close(errs)
	close(wins)
	for err := range errs {
		t.Fatal(err)
	}
	var won []int
	for k := range wins {
		won = append(won, k)
	}
	if len(won) != 1 {
		t.Fatalf("O_EXCL race: %d winners %v, want 1", len(won), won)
	}
	g1, o1 := metad.SharedGroupStats()
	if ops, groups := o1-o0, g1-g0; ops < 2*per+4 || groups >= ops {
		t.Fatalf("%d shared ops in %d group transactions: the creates were not grouped", ops, groups)
	}
	if n := a.stats.createData.Load() + b.stats.createData.Load(); n != 2*per+1 {
		t.Fatalf("create_data %d, want %d (content went with every committed create)", n, 2*per+1)
	}
	for ci := range clients {
		other := clients[1-ci]
		for i := range per {
			if got := readAll2(t, other, d, fmt.Sprintf("f%d-%d", ci, i)); !bytes.Equal(got, content(ci, i)) {
				t.Fatalf("f%d-%d: %q", ci, i, got)
			}
		}
	}
	for _, c := range clients {
		if got := readAll2(t, c, d, "race"); string(got) != fmt.Sprintf("winner %d", won[0]) {
			t.Fatalf("race = %q, want winner %d", got, won[0])
		}
	}
}
