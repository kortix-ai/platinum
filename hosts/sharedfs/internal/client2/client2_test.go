package client2

import (
	"bytes"
	"crypto/rand"
	"fmt"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

func startPair(t *testing.T) (*Fake, *Client, *Client) {
	f, err := RunFake("127.0.0.1:0", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	mk := func(id string) *Client {
		c, err := New(Config{Metad: f.Ops.Addr().String(), HTTP: f.HTTP.Addr().String(), Vol: "t", Cache: t.TempDir(), ID: id, Mountpoint: "/x"})
		if err != nil {
			t.Fatal(err)
		}
		if err := c.Start(); err != nil {
			t.Fatal(err)
		}
		return c
	}
	a, b := mk("a"), mk("b")
	t.Cleanup(func() { a.Close(); b.Close(); f.Close() })
	return f, a, b
}

func create(t *testing.T, c *Client, name string) uint64 {
	ino, _ := c.allocIno()
	r, errno := c.call(wire2.Req{Op: wire2.OCreate, Parent: 1, Name: name, Mode: 0o644, NewIno: ino})
	if errno != 0 {
		t.Fatal(errno)
	}
	c.putInode(r.Inode)
	fd, _ := c.file(r.Inode.Ino)
	fd.observe(r.Inode)
	return r.Inode.Ino
}

func writeAll(t *testing.T, c *Client, ino uint64, off int64, data []byte) {
	fd, _ := c.file(ino)
	if _, err := fd.write(data, off); err != nil {
		t.Fatal(err)
	}
	if errno := fd.publish(); errno != 0 {
		t.Fatal(errno)
	}
}

func readAll(t *testing.T, c *Client, name string) []byte {
	in, errno := c.lookup(1, name)
	if errno != 0 {
		t.Fatalf("lookup %s: %v", name, errno)
	}
	in, errno = c.getattr(in.Ino, true) // close-to-open, strict
	if errno != 0 {
		t.Fatal(errno)
	}
	fd, _ := c.file(in.Ino)
	fd.observe(in)
	fd.mu.Lock()
	fd.ensureCurrent()
	sz := fd.size
	fd.mu.Unlock()
	buf := make([]byte, sz)
	var off int64
	for off < sz {
		n, err := fd.read(buf[off:min64(off+128<<10, sz)], off)
		if err != nil {
			t.Fatal(err)
		}
		if n == 0 {
			break
		}
		off += int64(n)
	}
	return buf[:off]
}

func min64(a, b int64) int64 {
	if a < b {
		return a
	}
	return b
}

func rnd(n int) []byte {
	b := make([]byte, n)
	rand.Read(b)
	return b
}

func waitFor(t *testing.T, cond func() bool) {
	t.Helper()
	for i := 0; i < 400; i++ {
		if cond() {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatal("timeout")
}

func TestRoundTripSizes(t *testing.T) {
	_, a, b := startPair(t)
	for _, sz := range []int{0, 1024, 8 << 10, 8<<10 + 1, 64 << 10, 5<<20 + 77} {
		name := fmt.Sprintf("f%d", sz)
		ino := create(t, a, name)
		data := rnd(sz)
		writeAll(t, a, ino, 0, data)
		got := readAll(t, b, name)
		if !bytes.Equal(got, data) {
			t.Fatalf("size %d: mismatch (got %d bytes)", sz, len(got))
		}
	}
}

func TestInPlaceInvalidation(t *testing.T) {
	_, a, b := startPair(t)
	ino := create(t, a, "big")
	data := rnd(4 << 20)
	writeAll(t, a, ino, 0, data)
	if !bytes.Equal(readAll(t, b, "big"), data) {
		t.Fatal("initial mismatch")
	}
	fb := b.fileIf(ino)
	before := b.stats.chunkFetch.Load()
	patch := []byte("hello in chunk 2")
	writeAll(t, a, ino, 2<<20+5, patch)
	copy(data[2<<20+5:], patch)
	waitFor(t, func() bool { in := b.cachedInode(ino); return in != nil && in.Ver >= 3 })
	if !bytes.Equal(readAll(t, b, "big"), data) {
		t.Fatal("after patch mismatch")
	}
	if got := b.stats.chunkFetch.Load() - before; got != 1 {
		t.Fatalf("refetched %d chunks, want 1", got)
	}
	if b.fileIf(ino) != fb {
		t.Fatal("cache file replaced")
	}
}

func TestLastPublishWins(t *testing.T) {
	_, a, b := startPair(t)
	ino := create(t, a, "x")
	waitFor(t, func() bool { _, e := b.lookup(1, "x"); return e == 0 })
	writeAll(t, a, ino, 0, []byte("AAAA"))
	writeAll(t, b, ino, 0, []byte("BBBBBB"))
	time.Sleep(50 * time.Millisecond)
	ga, gb := readAll(t, a, "x"), readAll(t, b, "x")
	if string(ga) != "BBBBBB" || string(gb) != "BBBBBB" {
		t.Fatalf("a=%q b=%q", ga, gb)
	}
	if b.stats.overwrites.Load() == 0 && a.stats.overwrites.Load() == 0 {
		t.Fatal("no overwrite event")
	}
}

func TestTruncateAndAppend(t *testing.T) {
	_, a, b := startPair(t)
	ino := create(t, a, "t")
	data := rnd(3<<20 + 100)
	writeAll(t, a, ino, 0, data)
	fd, _ := a.file(ino)
	if err := fd.truncate(1<<20 + 7); err != nil {
		t.Fatal(err)
	}
	fd.publish()
	want := data[:1<<20+7]
	if !bytes.Equal(readAll(t, b, "t"), want) {
		t.Fatal("truncate mismatch")
	}
	app := rnd(5000)
	writeAll(t, a, ino, int64(len(want)), app)
	want = append(want, app...)
	waitFor(t, func() bool { in := b.cachedInode(ino); return in != nil && in.Size == int64(len(want)) })
	if !bytes.Equal(readAll(t, b, "t"), want) {
		t.Fatal("append mismatch")
	}
}

func TestDentryEvents(t *testing.T) {
	_, a, b := startPair(t)
	if _, e := b.readdir(1); e != 0 {
		t.Fatal(e)
	}
	create(t, a, "n1")
	waitFor(t, func() bool { ents, _ := b.readdir(1); return len(ents) == 1 })
	if _, e := a.call(wire2.Req{Op: wire2.ORename, Parent: 1, Name: "n1", Parent2: 1, Name2: "n2"}); e != 0 {
		t.Fatal(e)
	}
	waitFor(t, func() bool { _, e := b.lookup(1, "n2"); return e == 0 })
	// The rename EVENT must drop n1 from b's dentry cache. b can find n2 before that event lands: a name
	// missing from b's cached listing goes to metad, which already has the rename, while n1 still sits in
	// the listing until the stream catches up (lookupSrc1: the stream can be behind). So wait for the event
	// rather than assert in the same instant: if events stopped arriving, n1 would stay and this times out.
	// 2026-11-23: an immediate check failed "stale n1" twice on Dev host roll 45125353156.
	waitFor(t, func() bool { _, e := b.lookup(1, "n1"); return e != 0 })
	a.call(wire2.Req{Op: wire2.OUnlink, Parent: 1, Name: "n2"})
	waitFor(t, func() bool { _, e := b.lookup(1, "n2"); return e != 0 })
}

func TestConcurrentAppend(t *testing.T) {
	_, a, b := startPair(t)
	ino := create(t, a, "x.jsonl")
	waitFor(t, func() bool { _, e := b.lookup(1, "x.jsonl"); return e == 0 })
	fa, _ := a.file(ino)
	fb, _ := b.file(ino)
	done := make(chan bool)
	for _, p := range []struct {
		fd  *fileData
		tag string
	}{{fa, "A"}, {fb, "B"}} {
		go func(fd *fileData, tag string) {
			for i := 0; i < 300; i++ {
				fd.appendWrite([]byte(fmt.Sprintf("{\"w\":%q,\"i\":%05d,\"pad\":\"%0200d\"}\n", tag, i, 0)))
				if errno := fd.publish(); errno != 0 {
					t.Errorf("publish %v", errno)
				}
			}
			done <- true
		}(p.fd, p.tag)
	}
	<-done
	<-done
	got := readAll(t, a, "x.jsonl")
	lines := bytes.Split(bytes.TrimRight(got, "\n"), []byte("\n"))
	if len(lines) != 600 {
		t.Fatalf("lines %d want 600", len(lines))
	}
	if !bytes.Equal(got, readAll(t, b, "x.jsonl")) {
		t.Fatal("mounts differ")
	}
}
