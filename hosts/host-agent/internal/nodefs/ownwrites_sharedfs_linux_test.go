package nodefs

import (
	"bytes"
	"fmt"
	"math/rand"
	"path/filepath"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// A guest reads a file it wrote from its own pages while it holds the
// lease on the directory (cacheState.sole), and never when anybody else
// could have changed it. These run on the sharedfs rig.

const readOp = 15

// putFile writes data over p the way programs do and closes it.
func putFile(t *testing.T, p string, data []byte, flags, bs int) {
	t.Helper()
	fd, err := openFd(p, unix.O_WRONLY|unix.O_CREAT|flags, 0o644)
	for try := 0; err == unix.ENOENT && try < 50; try++ {
		// Another host just replaced the file: an open for writing may
		// answer ENOENT until this host has heard of it.
		time.Sleep(time.Millisecond)
		fd, err = openFd(p, unix.O_WRONLY|unix.O_CREAT|flags, 0o644)
	}
	if err != nil {
		t.Fatal(err)
	}
	for n := 0; n < len(data); n += bs {
		if err := writeAllFd(fd, data[n:min(n+bs, len(data))]); err != nil {
			t.Fatal(err)
		}
	}
	if err := unix.Close(fd); err != nil {
		t.Fatal(err)
	}
}

func wantFile(t *testing.T, who, p string, want []byte) {
	t.Helper()
	got, err := readFile(p)
	if err != nil || !bytes.Equal(got, want) {
		i := 0
		for i < min(len(got), len(want)) && got[i] == want[i] {
			i++
		}
		t.Fatalf("%s reads %d bytes of %s, want %d, first difference at %d (%v)", who, len(got), filepath.Base(p), len(want), i, err)
	}
}

func TestOwnWritesAreReadFromTheGuest(t *testing.T) {
	a := sharedfsRig(t)("a")
	hub := newTestHub()
	g, h := mountGuest(t, hub, Options{Root: a.mnt}), mountGuest(t, hub, Options{Root: a.mnt})
	d := leasedDir(t, g, "p")
	rel, _ := filepath.Rel(g.mnt, d)
	data := bytes.Repeat([]byte("0123456789abcdef"), 3<<20/16)
	f := filepath.Join(d, "big")
	for round := 0; round < 3; round++ { // made, written over, written over
		data[round*4096] = '!'
		putFile(t, f, data, unix.O_TRUNC, 4<<10)
		r0 := g.sess.Requests(readOp)
		wantFile(t, "the writer", f, data)
		// The kernel may read ahead once where the cached size was short.
		if n := g.sess.Requests(readOp) - r0; n > 1 {
			t.Errorf("round %d: reading its own file cost the writer %d READs", round, n)
		}
	}
	// Another guest changes it in place, at the same size.
	other := filepath.Join(h.mnt, rel, "big")
	for i := 0; i < 20; i++ {
		data[i*70_000] = byte('A' + i)
		fd, err := openFd(other, unix.O_WRONLY, 0)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := unix.Pwrite(fd, data[i*70_000:i*70_000+1], int64(i*70_000)); err != nil {
			t.Fatal(err)
		}
		unix.Close(fd)
		wantFile(t, "the first writer", f, data)
	}
}

// Three clients on two hosts take turns changing and reading the same few
// files, in every way that bypasses or keeps a guest's pages: after each
// close, the next open on the same host reads exactly what was written, and
// one on the other host does once the change has reached it (an open there
// may be a moment behind: the client's -cto stream), within settleIn. A
// guest that kept stale pages would go on reading them.
func TestOwnWritesTurnsOnTwoHosts(t *testing.T) {
	start := sharedfsRig(t)
	a, b := start("a"), start("b")
	hub := newTestHub()
	g, h := mountGuest(t, hub, Options{Root: a.mnt}), mountGuest(t, hub, Options{Root: a.mnt})
	d := leasedDir(t, g, "p")
	rel, _ := filepath.Rel(g.mnt, d)
	at := []struct{ name, dir string }{{"guest g", d}, {"guest h", filepath.Join(h.mnt, rel)}, {"host b", filepath.Join(b.mnt, rel)}}
	rnd := rand.New(rand.NewSource(modelSeed + 99))
	model := map[string][]byte{}
	changedOn := map[string]int{} // the host that changed a file last
	hostOf := []int{0, 0, 1}
	const settleIn = 2 * time.Second
	// sees waits until client i reads name's bytes.
	sees := func(what string, i int, name string) {
		p := filepath.Join(at[i].dir, name)
		if hostOf[i] == changedOn[name] {
			wantFile(t, what, p, model[name])
			return
		}
		for by := time.Now().Add(settleIn); ; time.Sleep(time.Millisecond) {
			if got, err := readFile(p); err == nil && bytes.Equal(got, model[name]) {
				return
			}
			if time.Now().After(by) {
				wantFile(t, what+", "+settleIn.String()+" later", p, model[name])
				return
			}
		}
	}
	turn := 0
	for op := 0; op < 1200; op++ {
		// Mostly the same client again, so leases form and are used.
		if rnd.Intn(6) == 0 {
			turn = rnd.Intn(3)
		}
		who := at[turn]
		name := fmt.Sprintf("f%d", rnd.Intn(3))
		p := filepath.Join(who.dir, name)
		cur, exists := model[name]
		piece := make([]byte, 1+rnd.Intn(30_000))
		rnd.Read(piece)
		what := rnd.Intn(8)
		if !exists {
			what = 0
		} else {
			sees(fmt.Sprintf("op %d: %s", op, who.name), turn, name)
		}
		switch what {
		case 0:
			putFile(t, p, piece, unix.O_TRUNC, 4<<10)
			cur = piece
		case 1:
			putFile(t, p, piece, unix.O_APPEND, 4<<10)
			cur = append(append([]byte(nil), cur...), piece...)
		case 2, 3: // in place, same size
			if len(cur) == 0 {
				continue
			}
			off := rnd.Intn(len(cur))
			piece = piece[:min(len(piece), len(cur)-off)]
			fd, err := openFd(p, unix.O_RDWR, 0)
			if err != nil {
				t.Fatal(err)
			}
			if n, err := unix.Pwrite(fd, piece, int64(off)); err != nil || n != len(piece) {
				t.Fatal(n, err)
			}
			unix.Close(fd)
			cur = append([]byte(nil), cur...)
			copy(cur[off:], piece)
		case 4:
			n := rnd.Intn(len(cur) + 100)
			if err := unix.Truncate(p, int64(n)); err != nil {
				t.Fatal(err)
			}
			if n <= len(cur) {
				cur = append([]byte(nil), cur[:n]...)
			} else {
				cur = append(append([]byte(nil), cur...), make([]byte, n-len(cur))...)
			}
		case 5: // replaced by a rename
			tmp := fmt.Sprintf("%s.tmp%d", p, op) // another host may not see a name go at once
			putFile(t, tmp, piece, unix.O_TRUNC, 4<<10)
			if err := unix.Rename(tmp, p); err != nil {
				t.Fatal(err)
			}
			cur = piece
		case 6: // through another name
			l := fmt.Sprintf("%s.link%d", p, op)
			if err := unix.Link(p, l); err != nil {
				t.Fatal(err)
			}
			putFile(t, l, piece, unix.O_TRUNC, 4<<10)
			if err := unix.Unlink(l); err != nil {
				t.Fatal(err)
			}
			cur = piece
		}
		model[name], changedOn[name] = cur, hostOf[turn]
		wantFile(t, fmt.Sprintf("op %d (%d by %s): the same client", op, what, who.name), p, cur)
		if rnd.Intn(4) == 0 {
			o := rnd.Intn(3)
			sees(fmt.Sprintf("op %d (%d by %s): %s", op, what, who.name, at[o].name), o, name)
		}
	}
	if g.sess.Leases().Grants+h.sess.Leases().Grants == 0 {
		t.Error("no lease was held")
	}
}
