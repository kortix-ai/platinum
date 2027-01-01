package client2

import (
	"bytes"
	"fmt"
	"testing"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// A mount that reads a tree busily (opens of many files in its dirs) earns a
// lease on it, as one that writes busily does, and then answers the opens
// and lookups of the dirs it reads from its cache: a cold read of N small
// files costs a few round trips per dir, not one or two per file. Another
// mount's write into the tree recalls the lease, and the reader then sees
// that write at its next open (close-to-open).
func TestBusyReaderEarnsLease(t *testing.T) {
	a, b, _ := realPair(t, nil)
	a.cfg.NoLeases = true // the writer stays in shared mode: b may lease the tree
	top := sharedMkdir(t, a, 1, "top")
	const dirs, per = 3, 200
	var ds []uint64
	for i := 0; i < dirs; i++ {
		ds = append(ds, sharedMkdir(t, a, top, fmt.Sprintf("d%d", i)))
		for j := 0; j < per; j++ {
			if _, e := a.LibCreateFile(ds[i], fmt.Sprintf("f%d", j), []byte(fmt.Sprintf("%d/%d", i, j))); e != 0 {
				t.Fatal(e)
			}
		}
	}
	if e := a.LibFsync(ds[0]); e != 0 {
		t.Fatal(e)
	}
	var ops opCounter
	b.cfg.OnOp = ops.hook
	read := func(c *Client, d uint64, j int) []byte {
		t.Helper()
		f, e := c.OpenName(d, fmt.Sprintf("f%d", j), false)
		if e != 0 {
			t.Fatalf("open: %v", e)
		}
		got, _, e := f.ReadAll()
		f.Close()
		if e != 0 {
			t.Fatal(e)
		}
		return got
	}
	if _, e := b.Lookup(1, "top"); e != 0 {
		t.Fatal(e)
	}
	var last map[string]int
	for i, d := range ds {
		if i == len(ds)-1 {
			waitLease(t, b, d) // granted by now: the last dir is read under it
			ops.take()
		}
		if _, e := b.Lookup(top, fmt.Sprintf("d%d", i)); e != 0 {
			t.Fatal(e)
		}
		for j := 0; j < per; j++ {
			if got := read(b, d, j); string(got) != fmt.Sprintf("%d/%d", i, j) {
				t.Fatalf("d%d/f%d: %q", i, j, got)
			}
		}
		last = ops.take()
	}
	t.Logf("last dir, %d opens under the lease: ops %v (loads %d)", per, last, b.stats.readLoads.Load())
	if n := last[wire2.OLookup] + last[wire2.OGetattr]; n > 4 {
		t.Fatalf("%d lookups+getattrs for %d opens under the reader's lease (ops %v)", n, per, last)
	}
	if b.leaseFor(ds[2]) == nil {
		t.Fatal("no lease over the read tree")
	}
	// a's write recalls b's lease; b's next open sees it
	if _, e := a.LibCreateFile(ds[1], "new", []byte("fresh")); e != 0 {
		t.Fatal(e)
	}
	f, e := b.OpenName(ds[1], "new", false)
	if e != 0 {
		t.Fatalf("open of a's new file after its create returned: %v", e)
	}
	if got, _, _ := f.ReadAll(); !bytes.Equal(got, []byte("fresh")) {
		t.Fatalf("read %q", got)
	}
	f.Close()
	// and an overwrite of a file b has read before (close-to-open)
	w, _, e := a.Create(ds[0], "f7", 0o644, false, true)
	if e != 0 {
		t.Fatal(e)
	}
	w.WriteAt([]byte("changed"), 0)
	if e := w.Close(); e != 0 {
		t.Fatal(e)
	}
	if got := read(b, ds[0], 7); string(got) != "changed" {
		t.Fatalf("b reads %q after a's close, want the new content", got)
	}
}

// A listing with attrs carries small files' bytes in the frame payload
// (PlusRaw) and gives the same inodes as the JSON form an older client gets.
func TestReaddirPlusInlineInPayload(t *testing.T) {
	a, b, _ := realPair(t, nil)
	a.cfg.NoLeases = true
	d := sharedMkdir(t, a, 1, "d")
	want := map[string][]byte{}
	for i := 0; i < 50; i++ {
		data := bytes.Repeat([]byte{byte(i)}, i*160) // 0 .. 7840 bytes, one empty
		name := fmt.Sprintf("f%d", i)
		if _, e := a.LibCreateFile(d, name, data); e != 0 {
			t.Fatal(e)
		}
		want[name] = data
	}
	big := bytes.Repeat([]byte("b"), wire2.InlineMax+1) // chunked: no inline bytes
	if _, e := a.LibCreateFile(d, "big", big); e != 0 {
		t.Fatal(e)
	}
	ents, plus, _, e := b.readdirPlus(d)
	if e != 0 {
		t.Fatal(e)
	}
	old, e := b.callL(wire2.ReqL{Req: wire2.Req{Op: wire2.OReaddir, Ino: d, Limit: 1000}, Plus: true})
	if e != 0 || len(old.InlineLens) != 0 || len(old.Data) != 0 {
		t.Fatalf("JSON form: %v, lens %d, payload %d", e, len(old.InlineLens), len(old.Data))
	}
	if len(ents) != 51 || len(old.Inodes) != 51 {
		t.Fatalf("%d entries, %d in the JSON form", len(ents), len(old.Inodes))
	}
	for i, en := range ents {
		in, o := plus[i], old.Inodes[i]
		if in == nil || in.Ino != o.Ino || in.Size != o.Size || !bytes.Equal(in.Inline, o.Inline) {
			t.Fatalf("%s: payload form %+v, JSON form %+v", en.Name, in, o)
		}
		if w, ok := want[en.Name]; ok && in.Size == int64(len(w)) && len(in.Inline) > 0 && !bytes.Equal(in.Inline, w) {
			t.Fatalf("%s: inline bytes differ from what was written", en.Name)
		}
	}
	bad := &wire2.RespL{Inodes: make([]wire2.Inode, 2), InlineLens: []int{3, 4}, Resp: wire2.Resp{Data: make([]byte, 6)}}
	if takeInline(bad) == 0 {
		t.Fatal("a payload shorter than its lengths was taken")
	}
}
