package client2

import (
	"bytes"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// Atomic create (lease.go contract): the create of a file and its first
// content publish, written and closed under one lease, commit together or
// not at all. Other clients never keep an empty file under that name while
// the content the application was told is written is on the loss list.

type atomCase struct {
	size     int  // file bytes (> InlineMax: chunked publish)
	rename   bool // write tmp, close, rename into place
	byParent bool // conflict: B removes the file's parent dir (else: B creates a sibling)
}

func (tc atomCase) String() string {
	s := "inline"
	if tc.size > wire2.InlineMax {
		s = "chunked"
	}
	if tc.rename {
		s += "/rename"
	}
	if tc.byParent {
		return s + "/conflict=unlink-parent"
	}
	return s + "/conflict=create"
}

func atomData(n int) []byte {
	b := make([]byte, n)
	for i := range b {
		b[i] = byte('a' + i%23)
	}
	return b
}

func waitLong(t *testing.T, d time.Duration, cond func() bool) {
	t.Helper()
	for t0 := time.Now(); time.Since(t0) < d; time.Sleep(5 * time.Millisecond) {
		if cond() {
			return
		}
	}
	t.Fatal("timeout")
}

// readServer reads ino's content through c (a client without a lease there).
func readServer(t *testing.T, c *Client, ino uint64) []byte {
	f, errno := c.OpenIno(ino, false)
	if errno != 0 {
		t.Fatalf("open ino %d: %v", ino, errno)
	}
	defer f.Close()
	b, _, errno := f.ReadAll()
	if errno != 0 {
		t.Fatalf("read ino %d: %v", ino, errno)
	}
	return b
}

// checkAtomic: no file on the server (under dir) is one whose acknowledged
// ops were reported lost, and the file ino is either there with all of
// want, or gone with its create on the loss list, or was seen by another
// client (seen: ino → content, before it removed it) with all of want.
func checkAtomic(t *testing.T, a, b *Client, dir, ino uint64, want []byte, seen map[uint64][]byte) {
	t.Helper()
	lost := map[uint64]bool{}
	var desc []string
	for _, l := range a.Losses() {
		lost[l.Ino], lost[l.NewIno] = true, true
		desc = append(desc, fmt.Sprintf("%s:%s ino=%d new=%d", l.Op, l.Name, l.Ino, l.NewIno))
	}
	delete(lost, 0)
	present := false
	var walk func(d uint64, path string)
	walk = func(d uint64, path string) {
		ents, _, _, errno := b.readdirPlus(d)
		if errno != 0 {
			t.Fatalf("readdir %s: %v", path, errno)
		}
		for _, e := range ents {
			p := path + "/" + e.Name
			if e.Type == "d" {
				walk(e.Ino, p)
				continue
			}
			if lost[e.Ino] {
				got := readServer(t, b, e.Ino)
				t.Errorf("server keeps %s (ino %d, %d bytes) although acknowledged ops on it were reported lost: %v", p, e.Ino, len(got), desc)
			}
			if e.Ino == ino {
				present = true
				if got := readServer(t, b, ino); !bytes.Equal(got, want) {
					t.Errorf("server has %s with %d bytes, want the %d acknowledged", p, len(got), len(want))
				}
			}
		}
	}
	walk(dir, "")
	if got, ok := seen[ino]; ok {
		present = true
		if lost[ino] {
			t.Errorf("B saw the file (%d bytes) although its ops were reported lost: %v", len(got), desc)
		}
		if !bytes.Equal(got, want) {
			t.Errorf("B saw the file with %d bytes, want the %d acknowledged", len(got), len(want))
		}
	}
	if !present && !lost[ino] {
		t.Errorf("file ino %d neither on the server nor reported lost: %v", ino, desc)
	}
}

// A writes a file under its lease; the network to A is cut right after the
// first batch carrying the file's create commits; A keeps working; B makes a
// conflicting change once A's lease expired; the network heals.
func runAtomCase(t *testing.T, tc atomCase) {
	e := newHenv(t, 1500*time.Millisecond)
	a := e.client("a", "", true, 2*time.Second)
	b := e.client("b", "", false, 3*time.Second)
	d := leasedDir(t, a, "atom")
	fdir := d
	if tc.byParent {
		in, _, handled, errno := a.leasedNew(wire2.OMkdir, d, "sub", 0o755, 0, 0, true, "")
		if !handled || errno != 0 {
			t.Fatal(handled, errno)
		}
		fdir = in.Ino
	}
	lcreate(t, a, d, "keep", "k")
	if errno := a.flushFor(d); errno != 0 {
		t.Fatal(errno)
	}
	name := "f"
	if tc.rename {
		name = "f.tmp"
	}
	cut := make(chan struct{})
	var once sync.Once
	hook := func(ops []wire2.Req) {
		for _, op := range ops {
			if op.Op == wire2.OCreate && op.Parent == fdir && op.Name == name {
				once.Do(func() { e.cut(); close(cut) })
			}
		}
	}
	a.testAfterBatch.Store(&hook)

	// open(O_CREAT|O_WRONLY), a slow writer (well past the batch window), close
	in, _, handled, errno := a.leasedNew(wire2.OCreate, fdir, name, 0o644, 0, 0, true, "")
	if !handled || errno != 0 {
		t.Fatal(handled, errno)
	}
	fd, _ := a.file(in.Ino)
	fd.observe(in)
	fd.mu.Lock()
	fd.opens++
	fd.writers++
	fd.mu.Unlock()
	select {
	case <-cut:
	case <-time.After(300 * time.Millisecond):
	}
	data := atomData(tc.size)
	if _, err := fd.write(data, 0); err != nil {
		t.Fatal(err)
	}
	if errno := fd.publish(); errno != 0 { // close: acknowledged
		t.Fatalf("close: %v", errno)
	}
	fd.mu.Lock()
	fd.opens--
	fd.writers--
	fd.mu.Unlock()
	if tc.rename {
		if h, errno := a.leasedRename(fdir, name, fdir, "f", 0); !h || errno != 0 {
			t.Fatal(h, errno)
		}
	}
	select {
	case <-cut:
	case <-time.After(3 * time.Second):
		t.Fatal("the file's create never committed")
	}
	lcreate(t, a, d, "later", "l")      // acknowledged after the cut
	time.Sleep(2500 * time.Millisecond) // expired at metad
	seen := map[uint64][]byte{}
	if tc.byParent { // rm -r sub
		ents, _, _, errno := b.readdirPlus(fdir)
		if errno != 0 {
			t.Fatal(errno)
		}
		for _, e := range ents {
			seen[e.Ino] = readServer(t, b, e.Ino)
		}
		for _, n := range names(t, b, fdir) {
			if _, errno := b.call(wire2.Req{Op: wire2.OUnlink, Parent: fdir, Name: n}); errno != 0 {
				t.Fatalf("B unlink sub/%s: %v", n, errno)
			}
		}
		if _, errno := b.call(wire2.Req{Op: wire2.ORmdir, Parent: d, Name: "sub"}); errno != 0 {
			t.Fatalf("B rmdir sub: %v", errno)
		}
	} else {
		bino, _ := b.allocIno()
		if _, errno := b.call(wire2.Req{Op: wire2.OCreate, Parent: d, Name: "fromB", Mode: 0o644, NewIno: bino}); errno != 0 {
			t.Fatalf("B create: %v", errno)
		}
	}
	e.heal()
	waitLong(t, 10*time.Second, func() bool { return a.stats.leaseLosses.Load() == 1 })
	if len(a.Losses()) == 0 {
		t.Fatal("no loss reported")
	}
	checkAtomic(t, a, b, d, in.Ino, data, seen)
}

func TestAtomicCreateContent(t *testing.T) {
	for _, size := range []int{3, 100 << 10} {
		for _, rename := range []bool{false, true} {
			for _, byParent := range []bool{false, true} {
				tc := atomCase{size: size, rename: rename, byParent: byParent}
				t.Run(tc.String(), func(t *testing.T) {
					t.Parallel()
					runAtomCase(t, tc)
				})
			}
		}
	}
}

// A process that dies after close acknowledged a chunked file, before its
// chunks reached metad: on restart the publish cannot be replayed, and the
// create must not be replayed without it.
func TestAtomicCreateCrashChunksMissing(t *testing.T) {
	for _, rename := range []bool{false, true} {
		t.Run(fmt.Sprintf("rename=%v", rename), func(t *testing.T) {
			e := newHenv(t, 1500*time.Millisecond)
			cache := t.TempDir()
			a := e.client("a", cache, true, 2*time.Second)
			b := e.client("b", "", false, 3*time.Second)
			d := leasedDir(t, a, "crashchunks")
			lcreate(t, a, d, "keep", "k")
			if errno := a.flushFor(d); errno != 0 {
				t.Fatal(errno)
			}
			a.testNoUpload.Store(true) // chunk PUTs never reach metad; batches still can
			name := "big"
			if rename {
				name = "big.tmp"
			}
			in, _, handled, errno := a.leasedNew(wire2.OCreate, d, name, 0o644, 0, 0, true, "")
			if !handled || errno != 0 {
				t.Fatal(handled, errno)
			}
			fd, _ := a.file(in.Ino)
			fd.observe(in)
			time.Sleep(100 * time.Millisecond) // a slow writer
			data := atomData(100 << 10)
			if _, err := fd.write(data, 0); err != nil {
				t.Fatal(err)
			}
			if errno := fd.publish(); errno != 0 {
				t.Fatalf("close: %v", errno)
			}
			if rename {
				if h, errno := a.leasedRename(d, name, d, "big", 0); !h || errno != 0 {
					t.Fatal(h, errno)
				}
			}
			lcreate(t, a, d, "small", "s") // after the file: still replayable
			time.Sleep(50 * time.Millisecond)
			a.Close()
			a2 := e.client("a", cache, false, 2*time.Second)
			got := strings.Join(names(t, b, d), ",")
			checkAtomic(t, a2, b, d, in.Ino, data, nil)
			if got != "keep,small" {
				t.Fatalf("after replay: %s (losses %v)", got, a2.Losses())
			}
			var lost []string
			for _, l := range a2.Losses() {
				lost = append(lost, l.Op)
			}
			want := "create publish"
			if rename {
				want += " rename"
			}
			if strings.Join(lost, " ") != want {
				t.Fatalf("losses %v, want %s", lost, want)
			}
			if serverData(t, b, d, "small") != "s" {
				t.Fatal("small")
			}
		})
	}
}

// A file created in shared mode (no lease yet: the name is visible with no
// content), then a lease granted on its dir before the file is closed: the
// close must return only after the content committed, or another mount that
// opens the file after the close reads it empty until the batch commits.
func TestSharedCreateLeaseBeforeClose(t *testing.T) {
	a, b, _ := realPair(t, nil)
	d := sharedMkdir(t, a, 1, "d")
	ino, errno := a.LibCreate(d, "f", 0o644)
	if errno != 0 {
		t.Fatal(errno)
	}
	a.requestLease(d, "test")
	waitLease(t, a, d)
	if errno := a.LibWriteFile(ino, []byte("content"), false); errno != 0 {
		t.Fatal(errno)
	}
	r, errno := b.call(wire2.Req{Op: wire2.OGetattr, Ino: ino})
	if errno != 0 {
		t.Fatal(errno)
	}
	if r.Inode.Size != int64(len("content")) {
		t.Fatalf("after the close metad has size %d (ver %d): the content is still queued", r.Inode.Size, r.Inode.Ver)
	}
}
