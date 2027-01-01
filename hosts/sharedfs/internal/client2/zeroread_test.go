package client2

import (
	"sync/atomic"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// The swarm's edit (create tmp, write 4 KiB, fsync, close, rename over f) read
// by another mount whose stream lags: it has applied the tmp's create (size 0)
// but not yet its publish when it looks f up and reads it. Every read must
// return the published 4 KiB, never 0 bytes (cluster runs at 03:00 UTC:
// "HASH MISMATCH len=0" inside bursts of "settle: stream did not reach").
func TestReadAfterRenameWithLaggingStream(t *testing.T) {
	a, b, _ := realPair(t, nil)
	a.cfg.NoLeases, b.cfg.NoLeases = true, true
	dir := sharedMkdir(t, a, 1, "z")
	var target atomic.Uint64
	hook := func(c *Client, e *wire2.Event) {
		if c == b && e.Kind == wire2.EvPublish && e.Ino == target.Load() {
			time.Sleep(3 * time.Second) // b's stream lags behind the publish
		}
	}
	testEventHook.Store(&hook)
	defer testEventHook.Store(nil)
	data := make([]byte, 4096)
	for i := range data {
		data[i] = byte('a' + i%26)
	}
	edit := func(name string) {
		f, _, e := a.Create(dir, name, 0o644, true, false)
		if e != 0 {
			t.Fatal(e)
		}
		target.Store(f.Ino)
		if e := f.WriteAt(data, 0); e != 0 {
			t.Fatal(e)
		}
		if e := f.Fsync(); e != 0 {
			t.Fatal(e)
		}
		f.Close()
	}
	edit("f") // the first version, read by b with its stream caught up
	time.Sleep(3500 * time.Millisecond)
	for round := 0; round < 3; round++ {
		if in, e := b.Lookup(dir, "f"); e == 0 {
			if rf, e := b.OpenIno(in.Ino, false); e == 0 {
				rf.ReadAll()
				rf.Close()
			}
		}
		f, _, e := a.Create(dir, ".f.tmp", 0o644, true, false)
		if e != 0 {
			t.Fatal(e)
		}
		target.Store(f.Ino)
		if e := f.WriteAt(data, 0); e != 0 {
			t.Fatal(e)
		}
		if e := f.Fsync(); e != 0 {
			t.Fatal(e)
		}
		f.Close()
		if e := a.Rename(dir, ".f.tmp", dir, "f", 0); e != 0 {
			t.Fatal(e)
		}
		time.Sleep(200 * time.Millisecond) // b applied the create, is stuck before the publish
		in, e := b.Lookup(dir, "f")
		if e != 0 {
			t.Fatalf("round %d: lookup: %v", round, e)
		}
		rf, e := b.OpenIno(in.Ino, false)
		if e != 0 {
			t.Fatalf("round %d: open: %v", round, e)
		}
		got, _, e := rf.ReadAll()
		rf.Close()
		if e != 0 || len(got) != len(data) {
			t.Fatalf("round %d: read %d bytes (errno %v) of a file published with %d (stream lagging)", round, len(got), e, len(data))
		}
		time.Sleep(3500 * time.Millisecond)
	}
}
