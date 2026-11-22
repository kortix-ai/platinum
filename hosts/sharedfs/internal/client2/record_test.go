package client2

import (
	"bytes"
	"testing"
	"time"
)

func TestRecordingEncoding(t *testing.T) {
	in := []recItem{{"a/b.ts", 0}, {"a/b.ts", 3}, {"we ird/\tname\n", 1}, {"x", 0}}
	out, err := decodeRecording(encodeRecording(in))
	if err != nil {
		t.Fatal(err)
	}
	if len(out) != len(in) {
		t.Fatalf("%d items, want %d", len(out), len(in))
	}
	for i := range in {
		if in[i] != out[i] {
			t.Fatalf("item %d: %+v, want %+v", i, out[i], in[i])
		}
	}
	if _, err := decodeRecording([]byte("junk")); err == nil {
		t.Fatal("junk decoded")
	}
}

// A mount records the chunks its READs touch; a fresh mount replays them as
// prefetch, and its READs then find them cached.
func TestRecordReplay(t *testing.T) {
	f, a, b := startPair(t)
	files := map[string][]byte{"src/a.ts": rnd(3 << 20), "src/b.ts": rnd(1 << 20), "c.json": rnd(2 << 20)}
	src := sharedMkdir(t, a, 1, "src")
	inos := map[string]uint64{}
	for p, data := range files {
		parent, name := uint64(1), p
		if len(p) > 4 && p[:4] == "src/" {
			parent, name = src, p[4:]
		}
		fl, _, e := a.Create(parent, name, 0o644, true, false)
		if e != 0 {
			t.Fatal(e)
		}
		if e := fl.WriteAt(data, 0); e != 0 {
			t.Fatal(e)
		}
		if e := fl.Close(); e != 0 {
			t.Fatal(e)
		}
		inos[p] = fl.Ino
	}
	// b records: the names come from its lookups (the FUSE Lookup hook)
	b.cfg.Record = "build"
	b.rec = newRecorder()
	b.rec.name(src, 1, "src")
	read := func(c *Client, p string, off int64, n int) {
		if c.rec != nil {
			parent, name := uint64(1), p
			if p[:4] == "src/" {
				parent, name = src, p[4:]
			}
			c.rec.name(inos[p], parent, name)
		}
		fl, e := c.OpenIno(inos[p], false)
		if e != 0 {
			t.Fatal(e)
		}
		buf := make([]byte, n)
		if _, e := fl.ReadAt(buf, off); e != 0 {
			t.Fatal(e)
		}
		if !bytes.Equal(buf, files[p][off:off+int64(n)]) {
			t.Fatalf("%s: wrong bytes", p)
		}
		fl.Close()
	}
	read(b, "src/a.ts", 2<<20+5, 100) // chunk 2 only
	read(b, "c.json", 0, 4096)
	read(b, "src/b.ts", 0, 1<<20)
	n, e := b.SaveRecording()
	if e != 0 || n != 3 {
		t.Fatalf("save: %d items, errno %v", n, e)
	}
	got := b.recorded()
	want := []recItem{{"src/a.ts", 2}, {"c.json", 0}, {"src/b.ts", 0}}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("recorded %+v, want %+v", got, want)
		}
	}

	// a fresh client replays it
	c, err := New(Config{Metad: f.Ops.Addr().String(), HTTP: f.HTTP.Addr().String(), Vol: "t", Cache: t.TempDir(), ID: "c", Mountpoint: "/x"})
	if err != nil {
		t.Fatal(err)
	}
	if err := c.Start(); err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	c.replay("build")
	if n := c.fs.replLand.Load(); n != 3 {
		t.Fatalf("replay landed %d chunks, want 3", n)
	}
	before := c.stats.chunkFetch.Load()
	f.GetDelay.Store(int64(time.Second)) // a READ that still fetched would show
	t0 := time.Now()
	read(c, "src/a.ts", 2<<20+5, 100)
	read(c, "c.json", 0, 4096)
	read(c, "src/b.ts", 0, 1<<20)
	if d := time.Since(t0); d > 500*time.Millisecond || c.stats.chunkFetch.Load() != before {
		t.Fatalf("reads after replay fetched %d chunks in %v", c.stats.chunkFetch.Load()-before, d)
	}
	if n := c.fs.replUsed.Load(); n != 3 {
		t.Fatalf("replay_used %d, want 3", n)
	}
}
