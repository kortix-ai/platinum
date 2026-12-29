package client2

import (
	"bytes"
	"errors"
	"fmt"
	"testing"
)

// A publish that finds another mount's version lays this mount's unpublished
// bytes over it. What it cannot do then, or what fails on the way, must cost
// neither mount a byte: the publish fails and the bytes stay unpublished.

// failFetch makes c's fetches of chunk sha fail until the returned func runs.
func failFetch(c *Client, sha string) func() {
	f := &shaFlight{done: make(chan struct{}), err: errors.New("test: chunk store away")}
	close(f.done)
	c.fs.mu.Lock()
	c.fs.flight[sha] = f
	c.fs.mu.Unlock()
	return func() {
		c.fs.mu.Lock()
		delete(c.fs.flight, sha)
		c.fs.mu.Unlock()
	}
}

func chunkSha(t *testing.T, c *Client, ino uint64, i int) string {
	t.Helper()
	fd, _ := c.file(ino)
	fd.mu.Lock()
	defer fd.mu.Unlock()
	if err := fd.ensureShas(); err != nil || i >= len(fd.shas) {
		t.Fatalf("no chunk %d in %d (%v)", i, len(fd.shas), err)
	}
	return fd.shas[i]
}

// sameEverywhere: the file reads as want on every mount.
func sameEverywhere(t *testing.T, want []byte, cs ...*Client) {
	t.Helper()
	for _, c := range cs {
		waitFor(t, func() bool { return bytes.Equal(readAll(t, c, "f"), want) })
	}
}

// Too many unpublished bytes to lay over the other mount's version: they used
// to replace the whole file, the other mount's bytes with it.
func TestPublishOverAnotherWriterKeepsItsBytesWhenOursAreTooMany(t *testing.T) {
	for _, base := range []int{0, 4096} {
		t.Run(fmt.Sprintf("%d bytes before", base), func(t *testing.T) {
			a, b, mk := realPair(t, nil)
			ino := create(t, a, "f")
			_ = readAll(t, b, "f")
			if base > 0 {
				writeAll(t, b, ino, 0, rnd(base)) // b's own: it holds the version's bytes, no chunk list
				waitFor(t, func() bool { return len(readAll(t, a, "f")) == base })
			}
			fb, _ := b.file(ino)
			ours := rnd(1 << 20)
			for off := int64(cs); off <= replayMax+cs; off += int64(len(ours)) {
				if _, err := fb.write(ours, off); err != nil {
					t.Fatal(err)
				}
			}
			theirs := rnd(50)
			writeAll(t, a, ino, 0, theirs) // published while b's bytes are not
			errno := fb.publish()
			got := readAll(t, mk("c"), "f")
			if len(got) < len(theirs) || !bytes.Equal(got[:len(theirs)], theirs) {
				t.Fatalf("the other mount's published bytes are gone (our publish: %v, file of %d bytes)", errno, len(got))
			}
			if errno == 0 {
				t.Fatal("the publish reported success")
			}
			// ours are still here, and still unpublished
			mine := make([]byte, len(ours))
			if n, err := fb.read(mine, 2*cs); err != nil || !bytes.Equal(mine[:n], ours[:n]) || n == 0 {
				t.Fatalf("our unpublished bytes are gone (%d read, %v)", n, err)
			}
			if !func() bool { fb.mu.Lock(); defer fb.mu.Unlock(); return fb.isDirty() }() {
				t.Fatal("the file is not dirty any more")
			}
		})
	}
}

// The rebase fails half way (a chunk of the other mount's version cannot be
// fetched): the next publish must bring both mounts' bytes.
func TestPublishAfterAFailedRebaseKeepsBothWriters(t *testing.T) {
	for _, tc := range []struct {
		name       string
		base       int   // the file before
		aOff, aLen int64 // published while b's is not
		bOff, bLen int64
		fail       int  // the chunk of a's version that cannot be fetched
		noMerge    bool // b publishes patches, as to a service without merge publishes
		extend     int64
	}{
		{name: "small file grew", base: 5000, aOff: 10, aLen: 2 * cs, bOff: 3, bLen: 100},
		{name: "small file grew, ours is extended", base: 5000, aOff: 10, aLen: 2 * cs, bOff: 3, bLen: 100, extend: 5*cs + 7},
		{name: "same chunk", base: 3*int(cs) + 50, aOff: cs + 5000, aLen: 300, bOff: cs + 100, bLen: 200, fail: 1, noMerge: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			a, b, mk := realPair(t, nil)
			ino := create(t, a, "f")
			base := rnd(tc.base)
			_ = readAll(t, b, "f")
			writeAll(t, b, ino, 0, base) // b's own: of a small file it holds the bytes, no chunk list
			waitFor(t, func() bool { return bytes.Equal(readAll(t, a, "f"), base) })
			b.noMerge.Store(tc.noMerge)
			pa, pb := rnd(int(tc.aLen)), rnd(int(tc.bLen))
			fb, _ := b.file(ino)
			if _, err := fb.write(pb, tc.bOff); err != nil {
				t.Fatal(err)
			}
			if tc.extend > 0 {
				if err := fb.truncate(tc.extend); err != nil {
					t.Fatal(err)
				}
			}
			writeAll(t, a, ino, tc.aOff, pa)
			want := make([]byte, max(int64(len(base)), tc.aOff+tc.aLen, tc.bOff+tc.bLen, tc.extend))
			mine := make([]byte, max(int64(len(base)), tc.bOff+tc.bLen, tc.extend))
			copy(want, base)
			copy(mine, base)
			copy(want[tc.aOff:], pa)
			copy(want[tc.bOff:], pb)
			copy(mine[tc.bOff:], pb)

			back := failFetch(b, chunkSha(t, a, ino, tc.fail))
			if errno := fb.publish(); errno == 0 {
				t.Fatal("the publish went through: the test did not make it fail")
			}
			if !tc.noMerge { // meanwhile this mount reads what it wrote, on its old version
				got := make([]byte, len(mine))
				for off := 0; off < len(got); {
					n, err := fb.read(got[off:min(off+128<<10, len(got))], int64(off))
					if err != nil || n == 0 {
						t.Fatalf("read at %d after the failed publish: %d, %v", off, n, err)
					}
					off += n
				}
				if !bytes.Equal(got, mine) {
					t.Fatal("after the failed publish this mount does not read its own unpublished bytes")
				}
			}
			back()
			if errno := fb.publish(); errno != 0 {
				t.Fatalf("second publish: %v", errno)
			}
			sameEverywhere(t, want, mk("c"), a, b)
		})
	}
}

// The same for appended bytes that go out as a publish (more than one append
// round takes): they used to be dropped, and the next fsync said all is well.
func TestAppendAfterAFailedRebaseIsNotDropped(t *testing.T) {
	for _, then := range []string{"fsync", "read, then fsync", "write, then fsync", "append, then fsync"} {
		t.Run(then, func(t *testing.T) {
			a, b, mk := realPair(t, nil)
			ino := create(t, a, "f")
			base := rnd(int(cs) + 5000)
			writeAll(t, a, ino, 0, base)
			_ = readAll(t, b, "f")
			fb, _ := b.file(ino)
			ours := rnd(appendChunkMax + 1000)
			if _, err := fb.appendWrite(ours); err != nil {
				t.Fatal(err)
			}
			theirs := rnd(300)
			writeAll(t, a, ino, int64(len(base)), theirs)
			want := append(append(append([]byte(nil), base...), theirs...), ours...)

			back := failFetch(b, chunkSha(t, a, ino, 1))
			fb.mu.Lock()
			errno := fb.publishLocked()
			fb.mu.Unlock()
			if errno == 0 {
				t.Fatal("the publish went through: the test did not make it fail")
			}
			back()
			switch then {
			case "read, then fsync":
				if _, err := fb.read(make([]byte, 100), 0); err != nil {
					t.Fatal(err)
				}
			case "write, then fsync":
				p := rnd(10)
				copy(want[7:], p)
				if _, err := fb.write(p, 7); err != nil {
					t.Fatal(err)
				}
			case "append, then fsync":
				p := rnd(10)
				want = append(want, p...)
				if _, err := fb.appendWrite(p); err != nil {
					t.Fatal(err)
				}
			}
			if errno := fb.publish(); errno != 0 {
				t.Fatalf("second publish: %v", errno)
			}
			sameEverywhere(t, want, mk("c"), a, b)
		})
	}
}

// What a failed replay puts back is the file as it was, whatever the replay
// had done to the cache file by then: here all of it.
func TestAFailedReplayLeavesTheFileAsItWas(t *testing.T) {
	for _, base := range []int{0, 5000, 3*int(cs) + 50} {
		t.Run(fmt.Sprintf("%d bytes before", base), func(t *testing.T) {
			a, b, _ := realPair(t, nil)
			ino := create(t, a, "f")
			mine := rnd(base)
			_ = readAll(t, b, "f")
			if base > 0 {
				writeAll(t, b, ino, 0, mine)
				waitFor(t, func() bool { return len(readAll(t, a, "f")) == base })
			}
			fb, _ := b.file(ino)
			for _, off := range []int64{100, cs + 300, 5*cs + 7} { // inside, in the next chunk, past the end
				p := rnd(200)
				if _, err := fb.write(p, off); err != nil {
					t.Fatal(err)
				}
				mine = append(mine, make([]byte, max(0, int(off)+len(p)-len(mine)))...)
				copy(mine[off:], p)
			}
			fa, _ := a.file(ino)
			if err := fa.truncate(0); err != nil {
				t.Fatal(err)
			}
			writeAll(t, a, ino, 0, rnd(40))
			in, errno := b.getattr(ino, true)
			if errno != 0 {
				t.Fatal(errno)
			}
			fb.mu.Lock()
			var ps []piece
			for _, off := range []int64{100, cs + 300, 5*cs + 7} {
				ps = append(ps, piece{off, append([]byte(nil), mine[off:off+200]...)})
			}
			undo, err := fb.keepReplay(ps)
			if err == nil {
				if err = fb.replay(in, ps); err == nil {
					undo()
				}
			}
			fb.mu.Unlock()
			if err != nil {
				t.Fatal(err)
			}
			got := make([]byte, len(mine))
			for off := 0; off < len(got); {
				n, err := fb.read(got[off:min(off+128<<10, len(got))], int64(off))
				if err != nil || n == 0 {
					t.Fatalf("read at %d: %d, %v", off, n, err)
				}
				off += n
			}
			if !bytes.Equal(got, mine) {
				t.Fatal("the file is not what it was")
			}
			if errno := fb.publish(); errno != 0 {
				t.Fatal(errno)
			}
			got = readAll(t, a, "f")
			for _, p := range ps {
				if int64(len(got)) < p.off+200 || !bytes.Equal(got[p.off:p.off+200], p.b) {
					t.Fatalf("our bytes at %d are not published", p.off)
				}
			}
		})
	}
}
