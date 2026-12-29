package client2

import (
	"context"
	"net"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/hanwen/go-fuse/v2/fuse"
)

// A program that stops waiting for a lock (it was killed, or its time was up)
// is let go at once. The request it had with metad may still be granted: then
// the lock is given back, and a lock its owner takes later stays.
func TestAWaitForALockEndsWithItsProgram(t *testing.T) {
	a, b, _ := realPair(t, nil)
	ino, errno := a.LibCreateFile(1, "f", []byte("x"))
	if errno != 0 {
		t.Fatal(errno)
	}
	wr := &fuse.FileLock{End: 1<<63 - 1, Typ: fWrlck}
	un := &fuse.FileLock{End: 1<<63 - 1, Typ: fUnlck}
	if errno := a.setlk(bg, ino, 1, wr, 0, true); errno != 0 {
		t.Fatal(errno)
	}
	leave := func() {
		t.Helper()
		ctx, cancel := context.WithTimeout(bg, 300*time.Millisecond)
		defer cancel()
		t0 := time.Now()
		if errno := b.setlk(ctx, ino, 2, wr, 0, true); errno != syscall.EINTR {
			t.Fatalf("a wait that was given up: %v, want EINTR", errno)
		}
		if d := time.Since(t0); d > 2*time.Second {
			t.Fatalf("the program was let go after %v", d)
		}
		// until metad has answered, this mount serves no locks of the file
		// itself: they would go when the grant is given back
		d := b.dlk()
		d.mu.Lock()
		defer d.mu.Unlock()
		if d.metad[ino] == 0 {
			t.Fatal("the request is still out, and the file may be served here")
		}
	}

	leave()
	if errno := a.setlk(bg, ino, 1, un, 0, false); errno != 0 {
		t.Fatal(errno)
	}
	// nobody has the lock now, or only until the grant is given back
	for end := time.Now().Add(5 * time.Second); ; time.Sleep(20 * time.Millisecond) {
		if errno = b.setlk(bg, ino, 3, wr, 0, false); errno == 0 {
			break
		}
		if time.Now().After(end) {
			t.Fatalf("the lock nobody waits for any more is taken: %v", errno)
		}
	}
	if errno := b.setlk(bg, ino, 3, un, 0, false); errno != 0 {
		t.Fatal(errno)
	}

	if errno := a.setlk(bg, ino, 1, wr, 0, true); errno != 0 {
		t.Fatal(errno)
	}
	leave()
	go func() {
		time.Sleep(300 * time.Millisecond)
		a.setlk(bg, ino, 1, un, 0, false)
	}()
	if errno := b.setlk(bg, ino, 2, wr, 0, true); errno != 0 { // the same owner again
		t.Fatal(errno)
	}
	time.Sleep(time.Second)
	if errno := a.setlk(bg, ino, 1, wr, 0, false); errno != syscall.EAGAIN {
		t.Fatalf("a second lock beside the owner's new one: %v, want EAGAIN", errno)
	}
}

// deafLink carries a mount's connection to metad and can keep back what metad
// says, while metad still hears the mount.
type deafLink struct {
	net.Listener
	mu   sync.Mutex // held: nothing comes back
	dest string
}

func newDeafLink(t *testing.T, dest string) *deafLink {
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	d := &deafLink{Listener: l, dest: dest}
	t.Cleanup(func() { l.Close() })
	carry := func(to, from net.Conn, back bool) {
		defer to.Close()
		defer from.Close()
		b := make([]byte, 64<<10)
		for {
			n, err := from.Read(b)
			if back {
				d.mu.Lock()
			}
			_, werr := to.Write(b[:n])
			if back {
				d.mu.Unlock()
			}
			if err != nil || werr != nil {
				return
			}
		}
	}
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			s, err := net.Dial("tcp", dest)
			if err != nil {
				c.Close()
				continue
			}
			go carry(s, c, false)
			go carry(c, s, true)
		}
	}()
	return d
}

// The same when the mount never hears of the grant: metad gave the lock to a
// request whose program had left, and the answer was lost. Nobody would unlock
// it, and it would stay as long as the mount holds any other lock.
func TestAGrantNobodyHeardOfIsGivenBack(t *testing.T) {
	a, _, _ := realPair(t, nil)
	link := newDeafLink(t, a.cfg.Metad)
	b, err := New(Config{Metad: link.Addr().String(), HTTP: a.cfg.HTTP, Vol: a.cfg.Vol, Cache: t.TempDir(), ID: "c", Mountpoint: "/x", ReqTimeout: 2 * time.Second})
	if err != nil {
		t.Fatal(err)
	}
	if err := b.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(b.Close)
	var inos [2]uint64
	for i, name := range []string{"f", "g"} {
		ino, errno := a.LibCreateFile(1, name, []byte("x"))
		if errno != 0 {
			t.Fatal(errno)
		}
		inos[i] = ino
	}
	wr := &fuse.FileLock{End: 1<<63 - 1, Typ: fWrlck}
	un := &fuse.FileLock{End: 1<<63 - 1, Typ: fUnlck}
	if errno := a.setlk(bg, inos[0], 1, wr, 0, true); errno != 0 {
		t.Fatal(errno)
	}
	if errno := b.setlk(bg, inos[1], 9, wr, 0, true); errno != 0 { // kept: b goes on renewing its locks
		t.Fatal(errno)
	}
	ctx, cancel := context.WithTimeout(bg, 200*time.Millisecond)
	defer cancel()
	if errno := b.setlk(ctx, inos[0], 2, wr, 0, true); errno != syscall.EINTR {
		t.Fatalf("a wait that was given up: %v, want EINTR", errno)
	}
	link.mu.Lock()
	if errno := a.setlk(bg, inos[0], 1, un, 0, false); errno != 0 {
		link.mu.Unlock()
		t.Fatal(errno)
	}
	time.Sleep(300 * time.Millisecond)
	if errno := a.setlk(bg, inos[0], 3, wr, 0, false); errno != syscall.EAGAIN {
		link.mu.Unlock()
		t.Fatalf("metad did not grant the lock to the request that was still out: %v", errno)
	}
	time.Sleep(3 * time.Second) // past the request's deadline
	link.mu.Unlock()
	for end := time.Now().Add(15 * time.Second); ; time.Sleep(50 * time.Millisecond) {
		errno := a.setlk(bg, inos[0], 3, wr, 0, false)
		if errno == 0 {
			return
		}
		if time.Now().After(end) {
			t.Fatalf("the lock nobody holds is still taken: %v", errno)
		}
	}
}
